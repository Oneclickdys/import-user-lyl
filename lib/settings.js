'use strict';

const FS = require('fs');
const PATH = require('path');
const IMPORT_LIB = require('./librosylibrosImport');
const { MAX_CONCURRENCY } = require('./config');

/*
 * Settings that service desk can change from the admin page. Environment
 * variables give the defaults; changes made in the page are stored in
 * DATA_DIR/settings.json (and the school map in DATA_DIR/schoolMap.csv) so
 * they survive restarts. Without DATA_DIR they are kept in memory only.
 *
 * Secrets and the i2c target (BASE_URL, admin credentials) are NOT editable
 * here on purpose: they stay in Railway's variables.
 */

const LIMITS = {
  concurrency: { min: 1, max: MAX_CONCURRENCY },
  httpTimeoutSeconds: { min: 5, max: 600 }
};

function clampInt(value, limits) {
  const n = Number(value);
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
    httpTimeoutSeconds: Math.round(config.httpTimeoutMs / 1000)
  };

  // Persisted overrides + metadata.
  const stored = (settingsPath && readJson(settingsPath)) || {};
  let overrides = stored.overrides && typeof stored.overrides === 'object' ? stored.overrides : {};
  let meta = { updatedAt: stored.updatedAt || null, updatedBy: stored.updatedBy || null, schoolMap: stored.schoolMap || null };

  // School map: a custom one (uploaded from the page) wins over the bundled file.
  let customSchoolMap = null;
  if (schoolMapPath && FS.existsSync(schoolMapPath)) {
    customSchoolMap = FS.readFileSync(schoolMapPath, 'utf8');
  }

  function persist() {
    if (!settingsPath) {
      return;
    }
    writeFileAtomic(settingsPath, JSON.stringify({ overrides, updatedAt: meta.updatedAt, updatedBy: meta.updatedBy, schoolMap: meta.schoolMap }, null, 2));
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
    const input = patch && typeof patch === 'object' ? patch : {};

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
    const unknown = Object.keys(input).filter((key) => !Object.prototype.hasOwnProperty.call(defaults, key));
    if (unknown.length > 0) {
      errors.push(`campos no editables: ${unknown.join(', ')}`);
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }

    overrides = next;
    meta = Object.assign({}, meta, { updatedAt: new Date().toISOString(), updatedBy: user || null });
    persist();
    return { ok: true, settings: get() };
  }

  /** Drop every override made from the page (back to env defaults). */
  function reset(user) {
    overrides = {};
    meta = Object.assign({}, meta, { updatedAt: new Date().toISOString(), updatedBy: user || null });
    persist();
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
    const current = IMPORT_LIB.parseSchoolMap(getSchoolMapString());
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
    const lines = ['code,school_guid'].concat(Object.keys(result).map((code) => `${code},${result[code]}`));
    customSchoolMap = lines.join('\n') + '\n';
    if (schoolMapPath) {
      writeFileAtomic(schoolMapPath, customSchoolMap);
    }
    meta = Object.assign({}, meta, { schoolMap: { updatedAt: new Date().toISOString(), updatedBy: user || null, mode } });
    persist();
    return { count: Object.keys(result).length, added, changed, removed: mode === 'merge' ? 0 : Object.keys(current).filter((c) => !Object.prototype.hasOwnProperty.call(incoming, c)).length };
  }

  /** Go back to the school map bundled with the code. */
  function resetSchoolMap(user) {
    customSchoolMap = null;
    if (schoolMapPath && FS.existsSync(schoolMapPath)) {
      FS.unlinkSync(schoolMapPath);
    }
    meta = Object.assign({}, meta, { schoolMap: { updatedAt: new Date().toISOString(), updatedBy: user || null, mode: 'reset' } });
    persist();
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

module.exports = { createSettingsStore, LIMITS };
