'use strict';

/*
 * Where each group code's school comes from.
 *
 * - 'map': the CSV map (code,school_guid) configured in the admin page or
 *   bundled with the code. Same behaviour as the original script.
 * - 'i2c': ask i2c itself (GET /schools-groups) for every group code in the
 *   CSV, once per job, before processing the rows. i2c is the source of truth
 *   for groups, so a code it does not know is reported as not mapped (the
 *   import would not be able to link it anyway).
 *
 * The result of the i2c lookup is turned into the same { code: schoolGuid }
 * object the runners already use, plus a note per unresolved code so the
 * report says why ("not in i2c", "in several schools"...).
 */

const IMPORT_LIB = require('./librosylibrosImport');
const { extractError } = require('./errors');
const { mapWithConcurrency } = require('./pool');
const { loadRows } = require('./sources');

const SOURCES = ['map', 'i2c'];

// Group codes in i2c are short alphanumeric strings ("24FvM8"). Anything else
// is not sent to i2c at all: it cannot be a real code, and /schools-groups
// builds its SQL by interpolating `search`.
const CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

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
 * Unique group codes of the valid rows of the input CSV(s), in order of
 * appearance. Rows the runners would skip anyway (invalid, unknown role) are
 * left out so they do not cost a request.
 * @param {Object} input { csvString } or { sources }
 * @return {Array<string>} group codes
 */
function collectGroupCodes(input) {
  const { rows } = loadRows(input);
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
 * with a half-built map.
 */
function lookupError(code, err) {
  const status = err && err.response ? err.response.status : null;
  let hint = '';
  if (status === 404 || status === 500) {
    hint = ' Si se repite, puede que el i2c al que apunta el servicio aún no tenga el arreglo de GET /schools-groups; mientras tanto, cambia en Configuración la fuente del colegio a "Mapa CSV".';
  } else if (status === 401) {
    hint = ' i2c no acepta el token admin: revisa ADMIN_TOKEN o las credenciales del admin.';
  } else if (status === 403) {
    hint = ' El usuario admin de i2c no tiene permiso para GET /schools-groups (tiene que ser admin editorial).';
  }
  const e = new Error(`No se pudo consultar en i2c el colegio del grupo ${code} (GET /schools-groups): ${extractError(err)}.${hint} No se ha procesado ninguna fila.`);
  e.lookupFailed = true;
  return e;
}

/**
 * Ask i2c which school each group code belongs to.
 * @param {Object} options options
 * @param {Object} options.client HTTP client (findSchoolGroupsByCode)
 * @param {Array<string>} options.codes group codes to resolve
 * @param {number} [options.concurrency] lookups in parallel (default 1)
 * @param {function(): boolean} [options.isCancelled] stop asking once true
 * @param {function(Object): void} [options.onProgress] ({ processed, total })
 * @return {Promise<Object>} { schoolMap, notes, stats }; notes maps an
 *   unresolved code to its reason. Rejects on the first failed lookup.
 */
async function resolveFromI2c(options) {
  const { client, codes } = options;
  const isCancelled = options.isCancelled || (() => false);
  const onProgress = options.onProgress || function noop() {};
  const schoolMap = Object.create(null);
  const notes = Object.create(null);
  const stats = { codes: codes.length, found: 0, notFound: 0, ambiguous: 0, invalid: 0, tooMany: 0, cancelled: false };
  let failed = null;

  await mapWithConcurrency(
    codes,
    options.concurrency || 1,
    async (code) => {
      if (failed || isCancelled()) {
        stats.cancelled = stats.cancelled || (!failed && isCancelled());
        return;
      }
      if (!isValidGroupCode(code)) {
        notes[code] = NOTE.INVALID;
        stats.invalid++;
        return;
      }
      let groups;
      try {
        groups = await client.findSchoolGroupsByCode(code);
      } catch (err) {
        if (err && err.tooManyResults) {
          notes[code] = NOTE.TOO_MANY;
          stats.tooMany++;
          return;
        }
        failed = failed || lookupError(code, err);
        return;
      }
      // A group without school in the answer is ignored; if every match is
      // like that, the code is reported as such (not as "not found").
      const withSchool = groups.filter((g) => g && typeof g.school_guid === 'string' && g.school_guid.trim() !== '');
      const schools = Array.from(new Set(withSchool.map((g) => g.school_guid.trim())));
      if (schools.length === 0 && groups.length > 0) {
        notes[code] = NOTE.NO_SCHOOL;
        stats.notFound++;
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
    },
    (processed) => onProgress({ processed, total: codes.length })
  );

  if (failed) {
    throw failed;
  }
  // Null-prototype objects on purpose: a code such as "__proto__" must stay a
  // normal key (readers use hasOwnProperty).
  return { schoolMap, notes, stats };
}

/**
 * Why a row has no school: the per-code notes of its group codes, or the
 * generic reason when the map simply does not have them.
 * @param {Object} user validated user (groupCode, groupCodes)
 * @param {Object<string, string>} [notes] notes from resolveFromI2c
 * @return {string} detail for the report
 */
function notMappedDetail(user, notes) {
  const reasons = notes ? user.groupCodes.filter((code) => Object.prototype.hasOwnProperty.call(notes, code)).map((code) => `${code}: ${notes[code]}`) : [];
  if (reasons.length > 0) {
    return `no-school-for-group(${reasons.join('; ')})`;
  }
  return `no-school-for-group(${user.groupCode})`;
}

/**
 * School of a validated row.
 *
 * With the CSV map (no notes) the first mapped code wins, as in the original
 * script. With the i2c lookup it is stricter, because i2c tells us where every
 * code is: if any code of the row is unresolved, or its codes are in different
 * schools, the row is not imported (postBatch links groups by code without
 * checking the school, so it could link the user to another school's group).
 * @param {Object<string, string>} schoolMap code -> school guid
 * @param {Object<string, string>|null} notes notes from resolveFromI2c, or null for the CSV map
 * @param {Object} user validated user (groupCode, groupCodes)
 * @return {{schoolGuid?: string, detail?: string}} the school, or why there is none
 */
function resolveRowSchool(schoolMap, notes, user) {
  if (!notes) {
    const schoolGuid = IMPORT_LIB.resolveSchoolGuid(schoolMap, user.groupCodes);
    return schoolGuid ? { schoolGuid } : { detail: notMappedDetail(user, null) };
  }
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  if (user.groupCodes.some((code) => has(notes, code) || !has(schoolMap, code))) {
    return { detail: notMappedDetail(user, notes) };
  }
  const schools = Array.from(new Set(user.groupCodes.map((code) => schoolMap[code])));
  if (schools.length > 1) {
    return { detail: `groups-in-several-schools(${user.groupCodes.map((code) => `${code}: ${schoolMap[code]}`).join('; ')})` };
  }
  return { schoolGuid: schools[0] };
}

module.exports = {
  SOURCES,
  NOTE,
  isValidGroupCode,
  collectGroupCodes,
  resolveFromI2c,
  resolveRowSchool,
  notMappedDetail
};
