'use strict';

/*
 * Libros y Libros post-import verification (ported from i2c_v2
 * verify-librosylibros.js). Read-only, admin JWT.
 *
 * Per row it verifies:
 *   1. The user exists in its school (students/teachers list, exact
 *      email/username match).
 *   2. The user is linked to every group code from the CSV.
 *   3. The personal license from the CSV exists and is redeemed by the user.
 *
 * Rows the import would have skipped (duplicates, unknown role, invalid,
 * unmapped school) are reported with the same statuses so counts line up
 * with the import report.
 */

const IMPORT_LIB = require('./librosylibrosImport');
const VERIFY_LIB = require('./librosylibrosVerify');
const { extractError } = require('./errors');
const { mapWithConcurrency } = require('./pool');
const { loadRows } = require('./sources');
const { collectGroupCodes, resolveFromI2c, resolveRowSchool } = require('./schoolLookup');

const STATUS = {
  OK: 'ok',
  USER_MISSING: 'user-missing',
  MISMATCH: 'mismatch',
  SKIPPED_DUPLICATE: 'skipped-duplicate',
  SKIPPED_UNKNOWN_ROLE: 'skipped-unknown-role',
  SKIPPED_INVALID: 'skipped-invalid',
  SCHOOL_NOT_MAPPED: 'school-not-mapped',
  NOT_PROCESSED: 'not-processed',
  ERROR: 'error'
};

/**
 * Verify an import over an already-loaded CSV.
 * @param {Object} options run options
 * @param {Object} options.client HTTP client from librosylibrosHttp.createClient
 * @param {string} [options.csvString] raw users CSV content
 * @param {Array<{name: string, csvString: string}>} [options.sources] several CSVs instead of csvString
 * @param {number} [options.concurrency] rows processed in parallel (default 1)
 * @param {function(Object): void} [options.onProgress] progress callback ({processed, total})
 * @return {Promise<Object>} { mode, totalRows, results, counts, allOk }
 */
async function runVerify(options) {
  const { client } = options;
  const onProgress = options.onProgress || function noop() {};
  const isCancelled = options.isCancelled || (() => false);

  const { rows: rawRows, tag } = loadRows(options);
  const { unique, duplicates } = IMPORT_LIB.dedupeRows(rawRows);

  const results = [];
  duplicates.forEach((row) => {
    const email = (row[IMPORT_LIB.COLUMN.EMAIL] || '').trim();
    const name = (row[IMPORT_LIB.COLUMN.NAME] || '').trim();
    results.push(tag(row, { email, name, status: STATUS.SKIPPED_DUPLICATE, detail: 'duplicate-in-file' }));
  });

  // Caches shared across rows: group codes and license codes repeat.
  const caches = { groupGuidByCode: Object.create(null), licenseByCode: Object.create(null) };

  // School of every group code, asked to i2c once per code before any row is
  // processed. A failed lookup rejects here, so nothing is written.
  const lookup = await resolveFromI2c({
    client,
    codes: collectGroupCodes(unique),
    concurrency: options.concurrency || 1,
    isCancelled,
    onProgress: (progress) => onProgress(Object.assign({ phase: 'school-lookup' }, progress))
  });

  onProgress({ processed: 0, total: unique.length });

  const rowResults = await mapWithConcurrency(
    unique,
    options.concurrency || 1,
    async (row) => {
      if (isCancelled()) {
        return tag(row, {
          email: (row[IMPORT_LIB.COLUMN.EMAIL] || '').trim(),
          name: (row[IMPORT_LIB.COLUMN.NAME] || '').trim(),
          status: STATUS.NOT_PROCESSED,
          detail: 'job-cancelled'
        });
      }
      try {
        return tag(row, await verifyRow(client, row, lookup, caches));
      } catch (err) {
        const email = (row[IMPORT_LIB.COLUMN.EMAIL] || '').trim();
        const name = (row[IMPORT_LIB.COLUMN.NAME] || '').trim();
        return tag(row, { email, name, status: STATUS.ERROR, detail: extractError(err) });
      }
    },
    (processed) => onProgress({ processed, total: unique.length })
  );

  results.push(...rowResults);

  return {
    mode: 'verify',
    totalRows: rawRows.length,
    results,
    counts: IMPORT_LIB.summarize(results),
    cancelled: results.some((result) => result.status === STATUS.NOT_PROCESSED),
    allOk: results.every((result) => result.status === STATUS.OK || result.status.startsWith('skipped-')),
    schoolLookup: lookup.stats
  };
}

/**
 * Read through a cache of in-flight/finished lookups. Caching the promise (not
 * just the value) keeps rows running in parallel from repeating the same
 * lookup. Failures are not cached, so the next row retries, as in the original
 * sequential script.
 * @param {Object} cache cache object
 * @param {string} key cache key
 * @param {function(): Promise<*>} load loader
 * @return {Promise<*>} the cached value
 */
function cached(cache, key, load) {
  if (!(key in cache)) {
    cache[key] = load().catch((err) => {
      delete cache[key];
      throw err;
    });
  }
  return cache[key];
}

async function verifyRow(client, row, lookup, caches) {
  const validation = IMPORT_LIB.validateRow(row);
  const email = (row[IMPORT_LIB.COLUMN.EMAIL] || '').trim();
  const name = (row[IMPORT_LIB.COLUMN.NAME] || '').trim();

  if (!validation.valid) {
    if (validation.reason === 'unknown-role') {
      return { email, name, status: STATUS.SKIPPED_UNKNOWN_ROLE, detail: 'unknown-role' };
    }
    return { email, name, status: STATUS.SKIPPED_INVALID, detail: validation.reason };
  }

  const user = validation.user;

  const school = resolveRowSchool(lookup, user);
  if (!school.schoolGuid) {
    return { email: user.email, name: user.name, status: STATUS.SCHOOL_NOT_MAPPED, detail: school.detail };
  }
  const schoolGuid = school.schoolGuid;

  // Check 1: the user exists in the school (students or teachers list).
  const foundUser = await client.findSchoolUser(schoolGuid, user.roleGuid, user.email);
  if (!foundUser) {
    return { email: user.email, name: user.name, status: STATUS.USER_MISSING, detail: `user-not-found-in-school(${schoolGuid})` };
  }

  // Check 2: resolve each expected group code to its guid (cached) and fetch
  // the groups the user is actually linked to.
  const codeToGuid = {};
  for (let i = 0; i < user.groupCodes.length; i++) {
    const code = user.groupCodes[i];
    const cacheKey = schoolGuid + '|' + code;
    codeToGuid[code] = await cached(caches.groupGuidByCode, cacheKey, async () => {
      const group = await client.getGroupByCode(schoolGuid, code);
      return group ? group.guid : null;
    });
  }

  const actualGroups = await client.getUserGroups(schoolGuid, user.roleGuid, foundUser.guid);
  const actualGroupGuids = actualGroups.map((group) => group.group_guid);

  // Check 3: the personal license exists and is redeemed by this user.
  let license = null;
  if (user.licenseCode) {
    license = await cached(caches.licenseByCode, user.licenseCode, () => client.getLicenseByCode(user.licenseCode));
  }

  const evaluation = VERIFY_LIB.evaluateChecks({
    userFound: true,
    expectedGroupCodes: user.groupCodes,
    codeToGuid,
    actualGroupGuids,
    licenseCode: user.licenseCode,
    license,
    personGuid: foundUser.guid
  });

  if (evaluation.status === 'ok') {
    const okDetail = [`user(${foundUser.guid})`, `groups-linked(${user.groupCodes.join(',')})`];
    if (user.licenseCode) {
      okDetail.push(`license-redeemed(${user.licenseCode})`);
    }
    return { email: user.email, name: user.name, status: STATUS.OK, detail: okDetail.join('; ') };
  }

  return { email: user.email, name: user.name, status: STATUS.MISMATCH, detail: evaluation.issues.join('; ') };
}

module.exports = {
  STATUS,
  runVerify
};
