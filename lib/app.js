'use strict';

const PATH = require('path');
const EXPRESS = require('express');
const MULTER = require('multer');
const COOKIE_PARSER = require('cookie-parser');

const IMPORT_LIB = require('./librosylibrosImport');
const HTTP_LIB = require('./librosylibrosHttp');
const { decodeCsvBuffer } = require('./csvInput');
const { resolveAdminToken } = require('./adminAuth');
const { runImport } = require('./importRunner');
const { runVerify } = require('./verifyRunner');
const SCHOOL_LOOKUP = require('./schoolLookup');
const { createJobStore } = require('./jobs');
const { toCsv } = require('./report');
const { extractError } = require('./errors');
const { createAuth, checkBasic } = require('./auth');
const { createSettingsStore } = require('./settings');

const MAX_FILES = 20;

const REPORT_COLUMNS = ['email', 'name', 'status', 'detail'];
const DUPLICATE_COLUMNS = ['email', 'name', 'detail'];

/**
 * HTTP Basic auth only (kept for callers that build their own app).
 * @param {Object<string, string>} users user -> password
 * @param {boolean} allowNoAuth skip auth entirely (local development only)
 * @return {function} express middleware
 */
function basicAuth(users, allowNoAuth) {
  return function basicAuthMiddleware(req, res, next) {
    const user = allowNoAuth ? 'anonymous' : checkBasic(req.headers.authorization, users);
    if (user) {
      req.appUser = user;
      return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="Importador Libros y Libros", charset="UTF-8"');
    return res.status(401).json({ error: 'No autorizado' });
  };
}

/**
 * Baseline hardening for every response, plus a CSRF guard for anything that
 * is not a GET/HEAD. The session cookie is SameSite=Lax, but browsers also
 * keep sending cached Basic credentials on cross-site requests, and a sibling
 * sub-domain counts as "same site" for the cookie. So:
 *  - Sec-Fetch-Site (modern browsers) must be same-origin or none;
 *  - Origin, when the browser sends it, must be this service.
 * curl and scripts send neither header and are unaffected.
 * @param {Object} [config] service configuration (publicUrl)
 * @return {function} express middleware
 */
function securityHeaders(config) {
  let publicHost = '';
  try {
    publicHost = config && config.publicUrl ? new URL(config.publicUrl).host.toLowerCase() : '';
  } catch (err) {
    publicHost = '';
  }

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined) {
      return true;
    }
    let host;
    try {
      host = new URL(String(origin)).host.toLowerCase();
    } catch (err) {
      return false; // "null" (sandboxed page, data: URL) or garbage
    }
    const own = [String(req.headers.host || '').toLowerCase(), String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase(), publicHost].filter(Boolean);
    return own.includes(host);
  }

  return function securityHeadersMiddleware(req, res, next) {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    if (req.path.startsWith('/api/')) {
      res.set('Cache-Control', 'no-store');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (site === 'cross-site' || site === 'same-site' || !sameOrigin(req)) {
        return res.status(403).json({ error: 'Petición rechazada: viene de otro sitio web.' });
      }
    }
    return next();
  };
}

function isZip(buffer) {
  return buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b;
}

function isTruthy(value) {
  // A field sent twice arrives as an array: the last value wins.
  if (Array.isArray(value)) {
    return isTruthy(value[value.length - 1]);
  }
  return ['1', 'true', 'on', 'yes', 'si', 'sí'].includes(String(value || '').trim().toLowerCase());
}

function timestamp(iso) {
  return String(iso || new Date().toISOString()).replace(/[:.]/g, '-');
}

/**
 * Public view of a job.
 * @param {Object} job job record
 * @param {boolean} withResults include the per-row results
 * @return {Object} JSON-safe job
 */
function jobView(job, withResults) {
  const result = job.result || {};
  const view = {
    id: job.id,
    type: job.type,
    mode: job.mode,
    status: job.status,
    fileName: job.fileName,
    files: job.files || null,
    user: job.user,
    changePassword: job.changePassword,
    interrupted: Boolean(job.interrupted),
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    progress: job.progress,
    error: job.error,
    totalRows: result.totalRows,
    counts: result.counts || null,
    schoolSource: job.settings && job.settings.schoolSource ? job.settings.schoolSource : null,
    schoolLookup: result.schoolLookup || null,
    cancelRequested: Boolean(job.cancelRequested),
    cancelledBy: job.cancelledBy || null,
    links: {
      self: `/api/jobs/${job.id}`,
      report: job.status === 'done' ? `/api/jobs/${job.id}/report.csv` : null,
      duplicates: job.status === 'done' && result.skippedDuplicates && result.skippedDuplicates.length > 0 ? `/api/jobs/${job.id}/duplicates.csv` : null
    }
  };
  if (job.type === 'verify' && job.status === 'done') {
    view.allOk = result.allOk;
  }
  if (withResults && job.status === 'done') {
    view.results = result.results;
  }
  return view;
}

/**
 * Wrap an axios-like instance so every call uses the given timeout (the
 * timeout is a setting that can change between jobs).
 * @param {Object} axios axios-compatible instance
 * @param {number} timeoutMs timeout in ms
 * @return {Object} axios-like object with post/get
 */
function withTimeout(axios, timeoutMs) {
  return {
    post: (url, body, cfg) => axios.post(url, body, Object.assign({}, cfg, { timeout: timeoutMs })),
    get: (url, cfg) => axios.get(url, Object.assign({}, cfg, { timeout: timeoutMs }))
  };
}

function badInput(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/**
 * Decode and validate one uploaded CSV of users.
 * @param {Object} file multer file
 * @param {string} label how to name it in errors
 * @return {{name: string, csvString: string, rows: number}} parsed file
 */
function readUsersFile(file, label) {
  if (isZip(file.buffer)) {
    throw badInput(`${label} parece un Excel (.xlsx). Guárdalo como CSV y vuelve a subirlo.`);
  }
  const csvString = decodeCsvBuffer(file.buffer);
  let rows;
  try {
    rows = IMPORT_LIB.parseCsv(csvString);
  } catch (err) {
    // Malformed CSV (e.g. an unclosed quote) is the user's file, not a server error.
    throw badInput(`${label} no se puede leer: ${err && err.message ? err.message : String(err)}`);
  }
  if (rows.length === 0) {
    throw badInput(`${label} no tiene filas de datos (la primera fila se toma como cabecera).`);
  }
  return { name: file.originalname, csvString, rows: rows.length };
}

/**
 * Decode and parse an uploaded school map.
 * @param {Object} file multer file
 * @return {{csvString: string, map: Object<string, string>}} parsed map
 */
function readSchoolMapFile(file) {
  if (isZip(file.buffer)) {
    throw badInput('El mapa de colegios parece un Excel (.xlsx). Guárdalo como CSV y vuelve a subirlo.');
  }
  const csvString = decodeCsvBuffer(file.buffer);
  let map;
  try {
    map = IMPORT_LIB.parseSchoolMap(csvString);
  } catch (err) {
    throw badInput(`El mapa de colegios no se puede leer: ${err && err.message ? err.message : String(err)}`);
  }
  if (Object.keys(map).length === 0) {
    throw badInput('El mapa de colegios está vacío (columnas esperadas: code,school_guid).');
  }
  return { csvString, map };
}

/**
 * Build the express app.
 * @param {Object} options options
 * @param {Object} options.config service configuration (see config.js)
 * @param {Object} options.axios axios-compatible instance used to call i2c
 * @param {Object} [options.google] Google OAuth adapter (see googleAuth.js)
 * @param {Object} [options.jobStore] job store (defaults to one built from config)
 * @param {Object} [options.settings] settings store (defaults to one built from config)
 * @param {function(string): void} [options.log] logger
 * @return {Object} express app
 */
function createApp(options) {
  const { config, axios } = options;
  const log = options.log || ((line) => process.stdout.write(line + '\n'));
  const jobStore = options.jobStore || createJobStore({ dataDir: config.dataDir, retentionDays: config.jobRetentionDays, log });
  const settings = options.settings || createSettingsStore({ config });
  const auth = createAuth({ config, google: options.google, log });

  const app = EXPRESS();
  app.disable('x-powered-by');
  // Railway terminates TLS in front of the app: trust its X-Forwarded-* so
  // req.secure / req.protocol are right (secure cookies, Google redirect URI).
  app.set('trust proxy', 1);

  const upload = MULTER({
    storage: MULTER.memoryStorage(),
    // Browsers send the file name as UTF-8; multer's default (latin1) turns
    // "año.csv" into "aÃ±o.csv".
    defParamCharset: 'utf8',
    limits: { fileSize: config.maxUploadBytes, files: MAX_FILES + 1 }
  }).fields([
    { name: 'file', maxCount: MAX_FILES },
    { name: 'schoolMap', maxCount: 1 }
  ]);

  function handleUpload(req, res, next) {
    upload(req, res, (err) => {
      if (err) {
        let message = `Error al subir el archivo: ${err.message}`;
        if (err.code === 'LIMIT_FILE_SIZE') {
          message = `El archivo supera el máximo de ${Math.round(config.maxUploadBytes / 1024 / 1024)} MB`;
        } else if (err.code === 'LIMIT_UNEXPECTED_FILE' && err.field !== 'file' && err.field !== 'schoolMap') {
          message = `Campo de archivo no reconocido ("${err.field}"). Usa "file" para los CSV de usuarios y "schoolMap" para el mapa.`;
        } else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
          message = `Como máximo ${MAX_FILES} CSV de usuarios y un mapa de colegios por ejecución.`;
        }
        return res.status(400).json({ error: message });
      }
      return next();
    });
  }

  // Healthcheck stays public so Railway can probe it.
  app.get('/health', (req, res) => res.json({ ok: true }));

  app.use(securityHeaders(config));
  app.use(COOKIE_PARSER());
  auth.mountRoutes(app);
  app.use(auth.requireAuth);
  app.use(EXPRESS.json({ limit: '100kb' }));

  app.get('/', (req, res) => res.sendFile(PATH.join(__dirname, '..', 'public', 'index.html')));

  app.get('/api/me', (req, res) => {
    res.json({ user: req.appUser, name: req.auth ? req.auth.name : '', method: req.auth ? req.auth.method : null, google: auth.useGoogle });
  });

  // Kept for scripts written against the first version of the API.
  app.get('/api/config', (req, res) => {
    const current = settings.get();
    res.json({
      baseUrl: config.baseUrl,
      concurrency: current.concurrency,
      defaultChangePassword: current.defaultChangePassword,
      maxUploadMb: Math.round(config.maxUploadBytes / 1024 / 1024),
      user: req.appUser
    });
  });

  // ---------- Settings (admin page) ----------

  function settingsView() {
    return Object.assign(settings.info(), {
      readonly: {
        baseUrl: config.baseUrl,
        adminConfigured: Boolean(config.adminToken || (config.adminEmail && config.adminPassword)),
        adminAuth: config.adminToken ? 'token' : config.adminEmail ? `login (${config.adminEmail})` : 'sin configurar',
        google: auth.useGoogle,
        allowedDomains: config.allowedDomains,
        maxUploadMb: Math.round(config.maxUploadBytes / 1024 / 1024),
        maxFiles: MAX_FILES,
        jobsPersistent: Boolean(jobStore.persistent),
        jobRetentionDays: config.jobRetentionDays
      }
    });
  }

  app.get('/api/settings', (req, res) => res.json(settingsView()));

  function storageFailure(res, err) {
    log(`[settings] error al guardar: ${err && err.message ? err.message : err}`);
    return res.status((err && err.status) || 500).json({ error: err && err.status ? err.message : 'No se pudo guardar la configuración.' });
  }

  app.put('/api/settings', (req, res) => {
    if (jobStore.running()) {
      return res.status(409).json({ error: 'Hay una ejecución en curso. Cambia la configuración cuando termine.' });
    }
    let result;
    try {
      result = settings.update(req.body, req.appUser);
    } catch (err) {
      return storageFailure(res, err);
    }
    if (!result.ok) {
      return res.status(400).json({ error: result.errors.join('; ') });
    }
    log(`[settings] ${req.appUser} cambió ${JSON.stringify(req.body)}`);
    return res.json(settingsView());
  });

  app.post('/api/settings/reset', (req, res) => {
    if (jobStore.running()) {
      return res.status(409).json({ error: 'Hay una ejecución en curso. Cambia la configuración cuando termine.' });
    }
    try {
      settings.reset(req.appUser);
    } catch (err) {
      return storageFailure(res, err);
    }
    log(`[settings] ${req.appUser} restauró los valores por defecto`);
    return res.json(settingsView());
  });

  app.get('/api/settings/school-map.csv', (req, res) => {
    sendCsv(res, 'schoolMap.csv', settings.getSchoolMapString(), false);
  });

  app.post('/api/settings/school-map', handleUpload, (req, res) => {
    if (jobStore.running()) {
      return res.status(409).json({ error: 'Hay una ejecución en curso. Cambia el mapa cuando termine.' });
    }
    const file = req.files && req.files.schoolMap ? req.files.schoolMap[0] : null;
    if (!file) {
      return res.status(400).json({ error: 'Falta el CSV del mapa de colegios (campo "schoolMap").' });
    }
    const rawMode = (req.body || {}).mode;
    if (rawMode !== undefined && rawMode !== '' && rawMode !== 'merge' && rawMode !== 'replace') {
      return res.status(400).json({ error: 'mode debe ser "merge" o "replace".' });
    }
    const mode = rawMode === 'replace' ? 'replace' : 'merge';
    try {
      const parsed = readSchoolMapFile(file);
      const summary = settings.setSchoolMap(parsed.csvString, mode, req.appUser);
      log(`[settings] ${req.appUser} actualizó el mapa de colegios (${mode}): ${JSON.stringify(summary)}`);
      return res.json(Object.assign({ summary }, settingsView()));
    } catch (err) {
      if (!err.status || err.status >= 500) {
        log(`[settings] error al guardar el mapa de colegios: ${err.message}`);
      }
      return res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post('/api/settings/school-map/reset', (req, res) => {
    if (jobStore.running()) {
      return res.status(409).json({ error: 'Hay una ejecución en curso. Cambia el mapa cuando termine.' });
    }
    try {
      settings.resetSchoolMap(req.appUser);
    } catch (err) {
      return storageFailure(res, err);
    }
    log(`[settings] ${req.appUser} volvió al mapa de colegios incluido`);
    return res.json(settingsView());
  });

  // ---------- Jobs ----------

  /**
   * Read the uploaded files of a request.
   * @param {Object} req request
   * @param {string} schoolSourceSetting 'map' or 'i2c' (from settings)
   * @return {Object} { files, schoolMap, fileName, rowCount, customSchoolMap, schoolSource }
   */
  function readInputs(req, schoolSourceSetting) {
    const uploaded = req.files && req.files.file ? req.files.file : [];
    if (uploaded.length === 0) {
      throw badInput('Falta el CSV de usuarios (campo "file").');
    }
    const files = uploaded.map((file) => readUsersFile(file, uploaded.length > 1 ? `El archivo "${file.originalname}"` : 'El CSV de usuarios'));
    // Two uploads with the same name would be indistinguishable in the report.
    const seenNames = {};
    files.forEach((f) => {
      seenNames[f.name] = (seenNames[f.name] || 0) + 1;
      if (seenNames[f.name] > 1) {
        f.name = `${f.name} (${seenNames[f.name]})`;
      }
    });

    // School of each group code: a map uploaded with this job wins; otherwise
    // the source chosen in Configuración (CSV map, or i2c looked up later).
    const schoolMapFile = req.files.schoolMap ? req.files.schoolMap[0] : null;
    let schoolMap = null;
    let schoolSource;
    if (schoolMapFile) {
      schoolMap = readSchoolMapFile(schoolMapFile).map;
      schoolSource = 'upload';
    } else if (schoolSourceSetting === 'i2c') {
      schoolSource = 'i2c';
    } else {
      schoolSource = 'map';
      try {
        schoolMap = IMPORT_LIB.parseSchoolMap(settings.getSchoolMapString());
      } catch (err) {
        const e = new Error(`No se pudo leer el mapa de colegios configurado: ${err.message}`);
        e.status = 500;
        throw e;
      }
      if (Object.keys(schoolMap).length === 0) {
        const e = new Error('El mapa de colegios configurado está vacío.');
        e.status = 500;
        throw e;
      }
    }

    return {
      files,
      schoolMap,
      fileName: files.map((f) => f.name).join(', '),
      rowCount: files.reduce((sum, f) => sum + f.rows, 0),
      customSchoolMap: Boolean(schoolMapFile),
      schoolSource
    };
  }

  async function startJob(req, res, type) {
    const busy = jobStore.running();
    if (busy) {
      return res.status(409).json({ error: 'Ya hay una ejecución en curso. Espera a que termine.', job: jobView(busy, false) });
    }

    const current = settings.get();
    let inputs;
    try {
      inputs = readInputs(req, current.schoolSource);
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message });
    }

    const live = type === 'import' && isTruthy((req.body || {}).live);
    const body = req.body || {};
    const rawChangePassword = Array.isArray(body.changePassword) ? body.changePassword[body.changePassword.length - 1] : body.changePassword;
    const changePassword = rawChangePassword === undefined || rawChangePassword === '' ? current.defaultChangePassword : isTruthy(rawChangePassword) ? 1 : 0;
    const mode = type === 'verify' ? 'verify' : live ? 'live' : 'dry-run';
    const files = inputs.files.map((f) => ({ name: f.name, rows: f.rows }));

    const job = jobStore.start(
      {
        type,
        mode,
        fileName: inputs.fileName,
        files,
        user: req.appUser,
        changePassword: type === 'import' ? changePassword : undefined,
        settings: { concurrency: current.concurrency, httpTimeoutSeconds: current.httpTimeoutSeconds, customSchoolMap: inputs.customSchoolMap, schoolSource: inputs.schoolSource }
      },
      async (onProgress, isCancelled) => {
        const http = withTimeout(axios, current.httpTimeoutSeconds * 1000);
        let adminToken;
        try {
          adminToken = await resolveAdminToken({ axios: http, config });
        } catch (err) {
          // Same wording idea as the original script ("Admin auth failed: ..."):
          // show i2c's reason instead of a bare "Request failed with status code 401".
          if (err && (err.response || err.isAxiosError || err.code)) {
            throw new Error(`No se pudo iniciar sesión en i2c como admin (${config.baseUrl}): ${extractError(err)}`);
          }
          throw err;
        }
        const client = HTTP_LIB.createClient({ axios: http, baseUrl: config.baseUrl, adminToken, changePassword });
        const runOptions = { client, schoolMap: inputs.schoolMap, concurrency: current.concurrency, onProgress, isCancelled };
        // One file keeps the original single-CSV behaviour; several files are
        // processed as one batch and each result says which file it came from.
        if (inputs.files.length === 1) {
          runOptions.csvString = inputs.files[0].csvString;
        } else {
          runOptions.sources = inputs.files.map((f) => ({ name: f.name, csvString: f.csvString }));
        }
        let schoolLookup = null;
        if (inputs.schoolSource === 'i2c') {
          // Ask i2c once per distinct group code before touching any row; a
          // failed lookup fails the job (nothing is written with a partial map).
          const codes = SCHOOL_LOOKUP.collectGroupCodes(runOptions);
          const lookup = await SCHOOL_LOOKUP.resolveFromI2c({
            client,
            codes,
            concurrency: current.concurrency,
            isCancelled,
            onProgress: (progress) => onProgress(Object.assign({ phase: 'school-lookup' }, progress))
          });
          runOptions.schoolMap = lookup.schoolMap;
          runOptions.schoolNotes = lookup.notes;
          schoolLookup = Object.assign({ source: 'i2c' }, lookup.stats);
        }
        const result = await (type === 'verify' ? runVerify(runOptions) : runImport(Object.assign({ live }, runOptions)));
        if (schoolLookup) {
          result.schoolLookup = schoolLookup;
        }
        return result;
      }
    );

    log(`[job ${job.id}] start type=${type} mode=${mode} user=${req.appUser} files=${JSON.stringify(files)} schoolSource=${inputs.schoolSource} concurrency=${current.concurrency}`);
    job.promise.then((finished) => {
      log(`[job ${finished.id}] ${finished.status} ${finished.error ? 'error="' + finished.error + '" ' : ''}counts=${JSON.stringify(finished.result ? finished.result.counts : null)}`);
    });

    if (isTruthy(req.query.wait)) {
      await job.promise;
      return res.status(job.status === 'done' ? 200 : 502).json(jobView(job, true));
    }
    return res.status(202).json(jobView(job, false));
  }

  app.post('/api/import', handleUpload, (req, res, next) => startJob(req, res, 'import').catch(next));
  app.post('/api/verify', handleUpload, (req, res, next) => startJob(req, res, 'verify').catch(next));

  app.get('/api/jobs', (req, res) => res.json(jobStore.list().map((job) => jobView(job, false))));

  function findJob(req, res) {
    const job = jobStore.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: jobStore.persistent ? 'Ejecución no encontrada.' : 'Ejecución no encontrada (sin volumen de datos, las ejecuciones se pierden al reiniciar el servicio).' });
      return null;
    }
    return job;
  }

  app.post('/api/jobs/:id/cancel', (req, res) => {
    const job = findJob(req, res);
    if (!job) {
      return;
    }
    if (!jobStore.cancel(job.id, req.appUser)) {
      res.status(409).json({ error: 'La ejecución ya ha terminado.', job: jobView(job, false) });
      return;
    }
    log(`[job ${job.id}] cancel requested by ${req.appUser}`);
    res.status(202).json(jobView(job, false));
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = findJob(req, res);
    if (job) {
      res.json(jobView(job, true));
    }
  });

  function sendCsv(res, fileName, content, bom) {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${fileName}"`);
    // BOM so Excel opens accents correctly.
    res.send((bom === false ? '' : '﻿') + content);
  }

  function columnsFor(job, base) {
    const hasFile = job.result && Array.isArray(job.result.results) && job.result.results.some((r) => r.file);
    return hasFile ? ['file'].concat(base) : base;
  }

  app.get('/api/jobs/:id/report.csv', (req, res) => {
    const job = findJob(req, res);
    if (!job) {
      return;
    }
    if (job.status !== 'done') {
      res.status(409).json({ error: 'La ejecución todavía no ha terminado.' });
      return;
    }
    const prefix = job.type === 'verify' ? 'verification_report' : 'migration_report';
    sendCsv(res, `${prefix}_${job.mode}_${timestamp(job.finishedAt)}.csv`, toCsv(job.result.results, columnsFor(job, REPORT_COLUMNS), { spreadsheetSafe: true }));
  });

  app.get('/api/jobs/:id/duplicates.csv', (req, res) => {
    const job = findJob(req, res);
    if (!job) {
      return;
    }
    if (job.status !== 'done' || !job.result.skippedDuplicates || job.result.skippedDuplicates.length === 0) {
      res.status(404).json({ error: 'Esta ejecución no tiene duplicados.' });
      return;
    }
    sendCsv(res, `skipped_duplicates_${timestamp(job.finishedAt)}.csv`, toCsv(job.result.skippedDuplicates, columnsFor(job, DUPLICATE_COLUMNS), { spreadsheetSafe: true }));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'JSON no válido' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'La petición es demasiado grande.' });
    }
    log(`[error] ${err && err.stack ? err.stack : err}`);
    return res.status(500).json({ error: 'Error interno' });
  });

  return app;
}

module.exports = {
  createApp,
  withTimeout,
  basicAuth,
  jobView
};
