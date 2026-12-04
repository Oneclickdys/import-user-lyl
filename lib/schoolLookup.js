'use strict';

/*
 * School of each group code, asked to i2c (GET /schools-groups).
 *
 * Before processing the rows, the runners ask i2c for every distinct group
 * code of the CSV, in batches (GET /schools-groups?code=A,B,C, 100 codes per
 * request). i2c is the source of truth for groups, so a code it
 * does not know (or that is in several schools) leaves its rows unimported,
 * with the reason in the report. If i2c cannot be asked, nothing is written.
 */

const IMPORT_LIB = require('./librosylibrosImport');
const { comparableCode } = require('./librosylibrosHttp');
const { extractError } = require('./errors');
const { mapWithConcurrency } = require('./pool');

// Group codes in i2c are short alphanumeric strings ("24FvM8"). Anything else
// is not sent to i2c at all: it cannot be a real code, and /schools-groups
// builds its SQL by interpolating `search`.
const CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Codes asked to i2c per request (GET /schools-groups?code=A,B,C accepts up
// to MAX_BATCH_SIZE, else 400; 100 keeps the URL short).
const BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 200;
// And at most this many characters of codes per request, so long codes do not
// make a URL that a proxy could refuse.
const BATCH_MAX_CHARS = 2000;

const NOTE = {
  INVALID: 'invalid-group-code',
  NOT_FOUND: 'group-code-not-found-in-i2c',
  TOO_MANY: 'too-many-results-in-i2c',
  NO_SCHOOL: 'group-without-school-in-i2c',
  AMBIGUOUS: 'group-code-in-several-schools'
};

function isValidGroupCode(code) {
  return typeof code === 'string' && CODE_PATTERN.test(code);
}

/**
 * Unique group codes of the valid rows, in order of appearance. Rows the
 * runners skip anyway (invalid, unknown role) are left out so they do not
 * cost a request.
 * @param {Array<Array<string>>} rows parsed CSV rows
 * @return {Array<string>} group codes
 */
function collectGroupCodes(rows) {
  const seen = new Set();
  const codes = [];
  rows.forEach((row) => {
    const validation = IMPORT_LIB.validateRow(row);
    if (!validation.valid) {
      return;
    }
    validation.user.groupCodes.forEach((code) => {
      if (!seen.has(code)) {
        seen.add(code);
        codes.push(code);
      }
    });
  });
  return codes;
}

/**
 * Error that stops the job: i2c could not be asked, so no row is processed
 * with half the schools.
 */
function lookupError(codes, err) {
  const status = err && err.response ? err.response.status : null;
  let hint = '';
  if (status === 404 || status === 500) {
    hint = ' Si se repite, puede que el i2c al que apunta el servicio aún no tenga el arreglo de GET /schools-groups (i2c_v2 PR 964).';
  } else if (status === 401) {
    hint = ' i2c no acepta el token admin: revisa ADMIN_TOKEN o las credenciales del admin.';
  } else if (status === 403) {
    hint = ' El usuario admin de i2c no tiene permiso para GET /schools-groups (tiene que ser admin editorial).';
  }
  const which = codes.length === 1 ? `del grupo ${codes[0]}` : `de los grupos ${codes.slice(0, 3).join(', ')}${codes.length > 3 ? ` y ${codes.length - 3} más` : ''}`;
  const e = new Error(`No se pudo consultar en i2c el colegio ${which} (GET /schools-groups): ${extractError(err)}.${hint} No se ha procesado ninguna fila.`);
  e.lookupFailed = true;
  return e;
}

/**
 * Ask i2c which school each group code belongs to.
 * @param {Object} options options
 * @param {Object} options.client HTTP client (findSchoolGroupsByCodes)
 * @param {Array<string>} options.codes group codes to resolve
 * @param {number} [options.concurrency] requests in parallel (default 1)
 * @param {number} [options.batchSize] codes per request (default 100, at most 200)
 * @param {function(): boolean} [options.isCancelled] stop asking once true
 * @param {function(Object): void} [options.onProgress] ({ processed, total })
 * @return {Promise<Object>} { schoolMap, notes, stats }; notes maps an
 *   unresolved code to its reason. Rejects on the first failed lookup.
 */
async function resolveFromI2c(options) {
  const { client, codes } = options;
  const isCancelled = options.isCancelled || (() => false);
  const onProgress = options.onProgress || function noop() {};
  const batchSize = Math.min(options.batchSize || BATCH_SIZE, MAX_BATCH_SIZE);
  const schoolMap = Object.create(null);
  const notes = Object.create(null);
  const stats = { codes: codes.length, requests: 0, found: 0, notFound: 0, noSchool: 0, ambiguous: 0, invalid: 0, tooMany: 0, cancelled: false };
  let failed = null;
  // Progress counts only the codes actually resolved, not the ones skipped
  // after a failure or a cancel.
  let done = 0;
  const handled = (n) => {
    done += n;
    onProgress({ processed: done, total: codes.length });
  };

  const valid = [];
  codes.forEach((code) => {
    if (isValidGroupCode(code)) {
      valid.push(code);
    } else {
      notes[code] = NOTE.INVALID;
      stats.invalid++;
    }
  });
  done = stats.invalid;

  const batches = [];
  let current = [];
  let chars = 0;
  valid.forEach((code) => {
    if (current.length > 0 && (current.length >= batchSize || chars + code.length + 1 > BATCH_MAX_CHARS)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(code);
    chars += code.length + 1;
  });
  if (current.length > 0) {
    batches.push(current);
  }

  // Show the lookup phase from the start, not only once the first answer arrives.
  onProgress({ processed: done, total: codes.length });

  await mapWithConcurrency(batches, options.concurrency || 1, async (batch) => {
    if (failed || isCancelled()) {
      stats.cancelled = stats.cancelled || (!failed && isCancelled());
      return;
    }
    let groups;
    try {
      stats.requests++;
      groups = await client.findSchoolGroupsByCodes(batch);
    } catch (err) {
      if (err && err.tooManyResults) {
        batch.forEach((code) => {
          notes[code] = NOTE.TOO_MANY;
        });
        stats.tooMany += batch.length;
        handled(batch.length);
        return;
      }
      failed = failed || lookupError(batch, err);
      return;
    }
    const byCode = new Map();
    groups.forEach((g) => {
      const key = comparableCode(g && g.code);
      if (!byCode.has(key)) {
        byCode.set(key, []);
      }
      byCode.get(key).push(g);
    });
    batch.forEach((code) => resolveCode(code, byCode.get(comparableCode(code)) || []));
    handled(batch.length);
  });

  function resolveCode(code, groups) {
    // A group without school in the answer is ignored; if every match is
    // like that, the code is reported as such (not as "not found").
    const withSchool = groups.filter((g) => g && typeof g.school_guid === 'string' && g.school_guid.trim() !== '');
    const schools = Array.from(new Set(withSchool.map((g) => g.school_guid.trim())));
    if (schools.length === 0 && groups.length > 0) {
      notes[code] = NOTE.NO_SCHOOL;
      stats.noSchool++;
    } else if (schools.length === 0) {
      notes[code] = NOTE.NOT_FOUND;
      stats.notFound++;
    } else if (schools.length > 1) {
      notes[code] = `${NOTE.AMBIGUOUS}(${schools.join('|')})`;
      stats.ambiguous++;
    } else {
      schoolMap[code] = schools[0];
      stats.found++;
    }
  }

  if (failed) {
    throw failed;
  }
  // Null-prototype objects on purpose: a code such as "__proto__" must stay a
  // normal key (readers use hasOwnProperty).
  return { schoolMap, notes, stats };
}

/**
 * Why a row has no school: the per-code notes of its group codes, or the
 * generic reason (e.g. the lookup was cancelled before reaching them).
 * @param {Object} user validated user (groupCode, groupCodes)
 * @param {Object<string, string>} notes notes from resolveFromI2c
 * @return {string} detail for the report
 */
function notMappedDetail(user, notes) {
  const reasons = user.groupCodes.filter((code) => Object.prototype.hasOwnProperty.call(notes, code)).map((code) => `${code}: ${notes[code]}`);
  if (reasons.length > 0) {
    return `no-school-for-group(${reasons.join('; ')})`;
  }
  if (user.groupCodes.length === 0) {
    return 'no-school-for-group(empty-group-code)';
  }
  return `no-school-for-group(${user.groupCode})`;
}

/**
 * School of a validated row. Every group code of the row must resolve, and
 * to the same school: postBatch links groups by code without checking the
 * school, so a code from another school would link the user to it.
 * @param {{schoolMap: Object<string, string>, notes: Object<string, string>}} lookup result of resolveFromI2c
 * @param {Object} user validated user (groupCode, groupCodes)
 * @return {{schoolGuid?: string, detail?: string}} the school, or why there is none
 */
function resolveRowSchool(lookup, user) {
  const { schoolMap, notes } = lookup;
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  if (user.groupCodes.length === 0 || user.groupCodes.some((code) => has(notes, code) || !has(schoolMap, code))) {
    return { detail: notMappedDetail(user, notes) };
  }
  const schools = Array.from(new Set(user.groupCodes.map((code) => schoolMap[code])));
  if (schools.length > 1) {
    return { detail: `groups-in-several-schools(${user.groupCodes.map((code) => `${code}: ${schoolMap[code]}`).join('; ')})` };
  }
  return { schoolGuid: schools[0] };
}

module.exports = {
  BATCH_SIZE,
  NOTE,
  isValidGroupCode,
  collectGroupCodes,
  resolveFromI2c,
  resolveRowSchool,
  notMappedDetail
};
