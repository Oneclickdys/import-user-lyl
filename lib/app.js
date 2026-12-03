'use strict';

const CRYPTO = require('crypto');
const FS = require('fs');
const PATH = require('path');
const EXPRESS = require('express');
const MULTER = require('multer');

const IMPORT_LIB = require('./librosylibrosImport');
const HTTP_LIB = require('./librosylibrosHttp');
const { decodeCsvBuffer } = require('./csvInput');
const { resolveAdminToken } = require('./adminAuth');
const { runImport } = require('./importRunner');
const { runVerify } = require('./verifyRunner');
const { createJobStore } = require('./jobs');
const { toCsv } = require('./report');

const REPORT_COLUMNS = ['email', 'name', 'status', 'detail'];
const DUPLICATE_COLUMNS = ['email', 'name', 'detail'];

function safeEqual(a, b) {
  const ha = CRYPTO.createHash('sha256').update(String(a)).digest();
  const hb = CRYPTO.createHash('sha256').update(String(b)).digest();
  return CRYPTO.timingSafeEqual(ha, hb);
}

/**
 * HTTP Basic auth against the APP_USERS map. Sets req.appUser.
 * @param {Object<string, string>} users user -> password
 * @param {boolean} allowNoAuth skip auth entirely (local development only)
 * @return {function} express middleware
 */
function basicAuth(users, allowNoAuth) {
  return function basicAuthMiddleware(req, res, next) {
    if (allowNoAuth) {
      req.appUser = 'anonymous';
      return next();
    }
    const header = req.headers.authorization || '';
    const [scheme, encoded] = header.split(' ');
    if (scheme === 'Basic' && encoded) {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      const user = sep >= 0 ? decoded.slice(0, sep) : '';
      const password = sep >= 0 ? decoded.slice(sep + 1) : '';
      if (Object.prototype.hasOwnProperty.call(users, user) && safeEqual(users[user], password)) {
        req.appUser = user;
        return next();
      }
    }
    res.set('WWW-Authenticate', 'Basic realm="Importador Libros y Libros", charset="UTF-8"');
    return res.status(401).json({ error: 'No autorizado' });
  };
}

function isTruthy(value) {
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
    user: job.user,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    progress: job.progress,
    error: job.error,
    totalRows: result.totalRows,
    counts: result.counts || null,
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
 * Build the express app.
 * @param {Object} options options
 * @param {Object} options.config service configuration (see config.js)
 * @param {Object} options.axios axios-compatible instance used to call i2c
 * @param {Object} [options.jobStore] job store (defaults to an in-memory one)
 * @param {function(string): void} [options.log] logger
 * @return {Object} express app
 */
function createApp(options) {
  const { config, axios } = options;
  const jobStore = options.jobStore || createJobStore();
  const log = options.log || ((line) => process.stdout.write(line + '\n'));

  const app = EXPRESS();
  app.disable('x-powered-by');

  const upload = MULTER({
    storage: MULTER.memoryStorage(),
    limits: { fileSize: config.maxUploadBytes, files: 2 }
  }).fields([
    { name: 'file', maxCount: 1 },
    { name: 'schoolMap', maxCount: 1 }
  ]);

  function handleUpload(req, res, next) {
    upload(req, res, (err) => {
      if (err) {
        const message = err.code === 'LIMIT_FILE_SIZE' ? `El archivo supera el máximo de ${Math.round(config.maxUploadBytes / 1024 / 1024)} MB` : `Error al subir el archivo: ${err.message}`;
        return res.status(400).json({ error: message });
      }
      return next();
    });
  }

  // Healthcheck stays public so Railway can probe it.
  app.get('/health', (req, res) => res.json({ ok: true }));

  app.use(basicAuth(config.appUsers, config.allowNoAuth));

  app.get('/', (req, res) => res.sendFile(PATH.join(__dirname, '..', 'public', 'index.html')));

  app.get('/api/config', (req, res) => {
    res.json({
      baseUrl: config.baseUrl,
      concurrency: config.concurrency,
      defaultChangePassword: config.defaultChangePassword,
      maxUploadMb: Math.round(config.maxUploadBytes / 1024 / 1024),
      user: req.appUser
    });
  });

  /**
   * Read the uploaded files of a request, or answer 400.
   * @return {Object|null} { csvString, schoolMap, fileName } or null when answered
   */
  function readInputs(req, res) {
    const file = req.files && req.files.file ? req.files.file[0] : null;
    if (!file) {
      res.status(400).json({ error: 'Falta el CSV de usuarios (campo "file").' });
      return null;
    }
    if (file.buffer.length >= 2 && file.buffer[0] === 0x50 && file.buffer[1] === 0x4b) {
      res.status(400).json({ error: 'El archivo parece un Excel (.xlsx). Guárdalo como CSV y vuelve a subirlo.' });
      return null;
    }
    const csvString = decodeCsvBuffer(file.buffer);
    const rows = IMPORT_LIB.parseCsv(csvString);
    if (rows.length === 0) {
      res.status(400).json({ error: 'El CSV no tiene filas de datos (la primera fila se toma como cabecera).' });
      return null;
    }

    let schoolMapString;
    const schoolMapFile = req.files.schoolMap ? req.files.schoolMap[0] : null;
    if (schoolMapFile) {
      schoolMapString = decodeCsvBuffer(schoolMapFile.buffer);
    } else {
      try {
        schoolMapString = FS.readFileSync(config.schoolMapPath, 'utf8');
      } catch (err) {
        res.status(500).json({ error: `No se pudo leer el mapa de colegios (${config.schoolMapPath}).` });
        return null;
      }
    }
    const schoolMap = IMPORT_LIB.parseSchoolMap(schoolMapString);
    if (Object.keys(schoolMap).length === 0) {
      res.status(400).json({ error: 'El mapa de colegios está vacío (columnas esperadas: code,school_guid).' });
      return null;
    }

    return { csvString, schoolMap, fileName: file.originalname, rowCount: rows.length, customSchoolMap: Boolean(schoolMapFile) };
  }

  async function startJob(req, res, type) {
    const busy = jobStore.running();
    if (busy) {
      return res.status(409).json({ error: 'Ya hay una ejecución en curso. Espera a que termine.', job: jobView(busy, false) });
    }

    const inputs = readInputs(req, res);
    if (!inputs) {
      return undefined;
    }

    const live = type === 'import' && isTruthy(req.body.live);
    const changePassword = req.body.changePassword === undefined || req.body.changePassword === '' ? config.defaultChangePassword : isTruthy(req.body.changePassword) ? 1 : 0;
    const mode = type === 'verify' ? 'verify' : live ? 'live' : 'dry-run';

    const job = jobStore.start({ type, mode, fileName: inputs.fileName, user: req.appUser, changePassword: type === 'import' ? changePassword : undefined }, async (onProgress) => {
      const adminToken = await resolveAdminToken({ axios, config });
      const client = HTTP_LIB.createClient({ axios, baseUrl: config.baseUrl, adminToken, changePassword });
      const runOptions = { client, csvString: inputs.csvString, schoolMap: inputs.schoolMap, concurrency: config.concurrency, onProgress };
      return type === 'verify' ? runVerify(runOptions) : runImport(Object.assign({ live }, runOptions));
    });

    log(`[job ${job.id}] start type=${type} mode=${mode} user=${req.appUser} file="${inputs.fileName}" rows=${inputs.rowCount} customSchoolMap=${inputs.customSchoolMap}`);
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
      res.status(404).json({ error: 'Ejecución no encontrada (las ejecuciones se pierden al reiniciar el servicio).' });
      return null;
    }
    return job;
  }

  app.get('/api/jobs/:id', (req, res) => {
    const job = findJob(req, res);
    if (job) {
      res.json(jobView(job, true));
    }
  });

  function sendCsv(res, fileName, content) {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${fileName}"`);
    // BOM so Excel opens accents correctly.
    res.send('﻿' + content);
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
    sendCsv(res, `${prefix}_${job.mode}_${timestamp(job.finishedAt)}.csv`, toCsv(job.result.results, REPORT_COLUMNS));
  });

  app.get('/api/jobs/:id/duplicates.csv', (req, res) => {
    const job = findJob(req, res);
    if (!job) {
      return;
    }
    if (job.status !== 'done' || !job.result.skippedDuplicates) {
      res.status(404).json({ error: 'Esta ejecución no tiene duplicados.' });
      return;
    }
    sendCsv(res, `skipped_duplicates_${timestamp(job.finishedAt)}.csv`, toCsv(job.result.skippedDuplicates, DUPLICATE_COLUMNS));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    log(`[error] ${err && err.stack ? err.stack : err}`);
    res.status(500).json({ error: 'Error interno' });
  });

  return app;
}

module.exports = {
  createApp,
  basicAuth,
  jobView
};
