'use strict';

const FS = require('fs');
const PATH = require('path');
const IMPORT_LIB = require('./librosylibrosImport');
const { MAX_CONCURRENCY } = require('./config');
const { toCsvField } = require('./report');

/*
 * Settings that service desk can change from the admin page. Environment
 * variables give the defaults; changes made in the page are stored in
 * DATA_DIR/settings.json (and the school map in DATA_DIR/schoolMap.csv) so
 * they survive restarts. Without DATA_DIR they are kept in memory only.
 *
 * Secrets and the i2c target (BASE_URL, admin credentials) are NOT editable
 * here on purpose: they stay in Railway's variables.
 */

const SCHOOL_SOURCES = ['map', 'i2c'];

const LIMITS = {
  concurrency: { min: 1, max: MAX_CONCURRENCY },
  httpTimeoutSeconds: { min: 5, max: 600 }
};

/**
 * Accept an integer inside the limits, given as a JSON number or as a string
 * of digits ("3"). Booleans, arrays, "0x5", "1e1", 2.5... are rejected rather
 * than coerced.
 * @param {*} value candidate
 * @param {{min: number, max: number}} limits bounds
 * @return {number|null} the integer, or null when invalid
 */
function clampInt(value, limits) {
  let n;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string' && /^\d{1,9}$/.test(value.trim())) {
    n = parseInt(value.trim(), 10);
  } else {
    return null;
  }
  if (!Number.isInteger(n) || n < limits.min || n > limits.max) {
    return null;
  }
  return n;
}

function readJson(path) {
  try {
    return JSON.parse(FS.readFileSync(path, 'utf8'));
  } catch (err) {
    return null;
  }
}

function writeFileAtomic(path, content) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  FS.writeFileSync(tmp, content, 'utf8');
  FS.renameSync(tmp, path);
}

/**
 * Keep only the valid entries of a stored overrides object.
 * @param {*} raw value read from settings.json
 * @return {Object} clean overrides
 */
function sanitizeOverrides(raw) {
  const clean = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return clean;
  }
  ['concurrency', 'httpTimeoutSeconds'].forEach((key) => {
    const v = Object.prototype.hasOwnProperty.call(raw, key) ? clampInt(raw[key], LIMITS[key]) : null;
    if (v !== null) {
      clean[key] = v;
    }
  });
  if (raw.defaultChangePassword === 0 || raw.defaultChangePassword === 1) {
    clean.defaultChangePassword = raw.defaultChangePassword;
  }
  if (SCHOOL_SOURCES.includes(raw.schoolSource)) {
    clean.schoolSource = raw.schoolSource;
  }
  return clean;
}

function storageError(err) {
  const e = new Error(`No se pudo guardar en disco (${err && err.code ? err.code : err && err.message}). No se ha cambiado nada; avisa a quien administra el servicio en Railway.`);
  e.status = 500;
  return e;
}

/**
 * @param {Object} options options
 * @param {Object} options.config service configuration (env defaults)
 * @return {Object} settings store
 */
function createSettingsStore(options) {
  const { config } = options;
  const dataDir = config.dataDir || '';
  const settingsPath = dataDir ? PATH.join(dataDir, 'settings.json') : '';
  const schoolMapPath = dataDir ? PATH.join(dataDir, 'schoolMap.csv') : '';

  if (dataDir) {
    FS.mkdirSync(dataDir, { recursive: true });
  }

  const defaults = {
    concurrency: config.concurrency,
    defaultChangePassword: config.defaultChangePassword,
    httpTimeoutSeconds: Math.round(config.httpTimeoutMs / 1000),
    schoolSource: SCHOOL_SOURCES.includes(config.schoolSource) ? config.schoolSource : 'map'
  };

  // Persisted overrides + metadata. The file is re-validated: a hand-edited
  // or damaged settings.json must not put out-of-range values into jobs.
  const stored = (settingsPath && readJson(settingsPath)) || {};
  let overrides = sanitizeOverrides(stored.overrides);
  let meta = { updatedAt: stored.updatedAt || null, updatedBy: stored.updatedBy || null, schoolMap: stored.schoolMap || null };

  // School map: a custom one (uploaded from the page) wins over the bundled file.
  let customSchoolMap = null;
  if (schoolMapPath && FS.existsSync(schoolMapPath)) {
    customSchoolMap = FS.readFileSync(schoolMapPath, 'utf8');
  }

  /**
   * Write the given state to disk. Called BEFORE the in-memory state changes,
   * so a failed write (volume full or read-only) leaves memory and disk equal.
   * @param {Object} nextOverrides overrides to store
   * @param {Object} nextMeta metadata to store
   */
  function persist(nextOverrides, nextMeta) {
    if (!settingsPath) {
      return;
    }
    try {
      writeFileAtomic(settingsPath, JSON.stringify({ overrides: nextOverrides, updatedAt: nextMeta.updatedAt, updatedBy: nextMeta.updatedBy, schoolMap: nextMeta.schoolMap }, null, 2));
    } catch (err) {
      throw storageError(err);
    }
  }

  function commit(nextOverrides, nextMeta) {
    persist(nextOverrides, nextMeta);
    overrides = nextOverrides;
    meta = nextMeta;
  }

  function get() {
    const effective = Object.assign({}, defaults);
    Object.keys(defaults).forEach((key) => {
      if (overrides[key] !== undefined && overrides[key] !== null) {
        effective[key] = overrides[key];
      }
    });
    return effective;
  }

  /**
   * Validate and apply a partial update.
   * @param {Object} patch fields to change
   * @param {string} user who changes them
   * @return {{ok: boolean, errors?: Array<string>, settings?: Object}} result
   */
  function update(patch, user) {
    const errors = [];
    const next = Object.assign({}, overrides);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length === 0) {
      return { ok: false, errors: ['indica al menos un campo: concurrency, httpTimeoutSeconds, defaultChangePassword o schoolSource'] };
    }
    const input = patch;

    if (input.concurrency !== undefined) {
      const v = clampInt(input.concurrency, LIMITS.concurrency);
      if (v === null) {
        errors.push(`concurrency debe ser un entero entre ${LIMITS.concurrency.min} y ${LIMITS.concurrency.max}`);
      } else {
        next.concurrency = v;
      }
    }
    if (input.httpTimeoutSeconds !== undefined) {
      const v = clampInt(input.httpTimeoutSeconds, LIMITS.httpTimeoutSeconds);
      if (v === null) {
        errors.push(`httpTimeoutSeconds debe ser un entero entre ${LIMITS.httpTimeoutSeconds.min} y ${LIMITS.httpTimeoutSeconds.max}`);
      } else {
        next.httpTimeoutSeconds = v;
      }
    }
    if (input.defaultChangePassword !== undefined) {
      if (input.defaultChangePassword !== 0 && input.defaultChangePassword !== 1) {
        errors.push('defaultChangePassword debe ser 0 o 1');
      } else {
        next.defaultChangePassword = input.defaultChangePassword;
      }
    }
    if (input.schoolSource !== undefined) {
      if (!SCHOOL_SOURCES.includes(input.schoolSource)) {
        errors.push(`schoolSource debe ser ${SCHOOL_SOURCES.join(' o ')}`);
      } else {
        next.schoolSource = input.schoolSource;
      }
    }
    const unknown = Object.keys(input).filter((key) => !Object.prototype.hasOwnProperty.call(defaults, key));
    if (unknown.length > 0) {
      errors.push(`campos no editables: ${unknown.join(', ')}`);
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }

    commit(next, Object.assign({}, meta, { updatedAt: new Date().toISOString(), updatedBy: user || null }));
    return { ok: true, settings: get() };
  }

  /** Drop every override made from the page (back to env defaults). */
  function reset(user) {
    commit({}, Object.assign({}, meta, { updatedAt: new Date().toISOString(), updatedBy: user || null }));
    return get();
  }

  function bundledSchoolMapString() {
    return FS.readFileSync(config.schoolMapPath, 'utf8');
  }

  /** @return {string} CSV content of the school map in use */
  function getSchoolMapString() {
    return customSchoolMap !== null ? customSchoolMap : bundledSchoolMapString();
  }

  /**
   * Replace the school map, or merge new codes into the one in use.
   * @param {string} csvString uploaded map (code,school_guid)
   * @param {'replace'|'merge'} mode replace everything, or add/overwrite codes
   * @param {string} user who uploads it
   * @return {Object} { count, added, changed } of the resulting map
   */
  function setSchoolMap(csvString, mode, user) {
    const incoming = IMPORT_LIB.parseSchoolMap(csvString);
    if (Object.keys(incoming).length === 0) {
      throw new Error('El mapa de colegios está vacío (columnas esperadas: code,school_guid).');
    }
    let current;
    try {
      current = IMPORT_LIB.parseSchoolMap(getSchoolMapString());
    } catch (err) {
      // A damaged stored map must not block replacing it.
      if (mode === 'merge') {
        throw new Error(`El mapa en uso no se puede leer (${err.message}). Súbelo con "Reemplazar el mapa entero" o vuelve al mapa incluido.`);
      }
      current = {};
    }
    const result = mode === 'merge' ? Object.assign({}, current, incoming) : incoming;
    let added = 0;
    let changed = 0;
    Object.keys(incoming).forEach((code) => {
      if (!Object.prototype.hasOwnProperty.call(current, code)) {
        added++;
      } else if (current[code] !== incoming[code]) {
        changed++;
      }
    });
    // Codes or guids with commas/quotes must be quoted, or the stored map
    // would not parse back (and every later job would fail).
    const lines = ['code,school_guid'].concat(Object.keys(result).map((code) => `${toCsvField(code)},${toCsvField(result[code])}`));
    const nextMap = lines.join('\n') + '\n';
    if (schoolMapPath) {
      try {
        writeFileAtomic(schoolMapPath, nextMap);
      } catch (err) {
        throw storageError(err);
      }
    }
    try {
      commit(overrides, Object.assign({}, meta, { schoolMap: { updatedAt: new Date().toISOString(), updatedBy: user || null, mode } }));
    } catch (err) {
      // settings.json could not be written: put the previous map file back so
      // memory, disk and the "nothing changed" message agree.
      restoreSchoolMapFile(customSchoolMap);
      throw err;
    }
    customSchoolMap = nextMap;
    return { count: Object.keys(result).length, added, changed, removed: mode === 'merge' ? 0 : Object.keys(current).filter((c) => !Object.prototype.hasOwnProperty.call(incoming, c)).length };
  }

  /** Go back to the school map bundled with the code. */
  function resetSchoolMap(user) {
    if (schoolMapPath && FS.existsSync(schoolMapPath)) {
      try {
        FS.unlinkSync(schoolMapPath);
      } catch (err) {
        throw storageError(err);
      }
    }
    try {
      commit(overrides, Object.assign({}, meta, { schoolMap: { updatedAt: new Date().toISOString(), updatedBy: user || null, mode: 'reset' } }));
    } catch (err) {
      restoreSchoolMapFile(customSchoolMap);
      throw err;
    }
    customSchoolMap = null;
  }

  /**
   * Best-effort rollback of the map file after a failed metadata write.
   * @param {string|null} previous map content in use before the change
   */
  function restoreSchoolMapFile(previous) {
    if (!schoolMapPath) {
      return;
    }
    try {
      if (previous === null) {
        if (FS.existsSync(schoolMapPath)) {
          FS.unlinkSync(schoolMapPath);
        }
      } else {
        writeFileAtomic(schoolMapPath, previous);
      }
    } catch (err) {
      // Nothing more we can do; memory still holds the previous map.
    }
  }

  function info() {
    let count = 0;
    try {
      count = Object.keys(IMPORT_LIB.parseSchoolMap(getSchoolMapString())).length;
    } catch (err) {
      count = 0;
    }
    return {
      settings: get(),
      defaults,
      limits: LIMITS,
      persistent: Boolean(dataDir),
      updatedAt: meta.updatedAt,
      updatedBy: meta.updatedBy,
      schoolMap: Object.assign({ source: customSchoolMap !== null ? 'custom' : 'bundled', count }, meta.schoolMap || {})
    };
  }

  return { get, update, reset, getSchoolMapString, setSchoolMap, resetSchoolMap, info };
}

module.exports = { createSettingsStore, LIMITS, SCHOOL_SOURCES };
