'use strict';

/*
 * Libros y Libros user import (ported from i2c_v2 import-librosylibros.js).
 *
 * Orchestrates the import entirely over HTTP against the remote i2c server.
 * No direct DB access. First it asks i2c the school of every group code
 * (GET /schools-groups, see schoolLookup.js). Then, per row, it:
 *   1. Takes the school of the row's group code(s).
 *   2. Creates the user (+ login) and links it to its group(s) by code via
 *      POST /front/school-admin/{schoolGuid}/users (admin JWT).
 *   3. Redeems the personal license for the created user via
 *      POST /users/{guid}/redeem (admin JWT redeems on behalf of the user).
 *
 * Dry-run unless `live` is true. Each row is processed independently: errors
 * are caught per row, recorded, and the run continues.
 *
 * This module does no I/O of its own (no files, no stdout): it takes the CSV
 * content and returns the results, so it can be driven by the HTTP service and
 * by the CLI alike.
 */

const IMPORT_LIB = require('./librosylibrosImport');
const { extractError } = require('./errors');
const { mapWithConcurrency } = require('./pool');
const { loadRows } = require('./sources');
const { collectGroupCodes, resolveFromI2c, resolveRowSchool } = require('./schoolLookup');

const DEFAULT_PASSWORD = 'Inicio.01';

const STATUS = {
  CREATED: 'created',
  DRY_RUN: 'dry-run',
  SKIPPED_DUPLICATE: 'skipped-duplicate',
  SKIPPED_UNKNOWN_ROLE: 'skipped-unknown-role',
  SKIPPED_INVALID: 'skipped-invalid',
  SCHOOL_NOT_MAPPED: 'school-not-mapped',
  CREATE_FAILED: 'create-failed',
  // No answer from i2c (timeout / network): the user may or may not exist.
  CREATE_UNKNOWN: 'create-unknown',
  NOT_PROCESSED: 'not-processed',
  REDEEM_FAILED: 'redeem-failed',
  ERROR: 'error'
};

// Statuses that mean the row did what was asked (or was intentionally skipped).
const OK_STATUSES = [STATUS.CREATED, STATUS.DRY_RUN, STATUS.SKIPPED_DUPLICATE];

/**
 * Run the import over an already-loaded CSV.
 * @param {Object} options run options
 * @param {Object} options.client HTTP client from librosylibrosHttp.createClient
 * @param {string} [options.csvString] raw users CSV content
 * @param {Array<{name: string, csvString: string}>} [options.sources] several CSVs instead of
 *   csvString; results then carry the source `file`
 * @param {boolean} [options.live] actually write (default: dry-run)
 * @param {number} [options.concurrency] rows processed in parallel (default 1)
 * @param {function(Object): void} [options.onProgress] progress callback ({processed, total})
 * @param {function(): boolean} [options.isCancelled] checked before each row; once true, the
 *   remaining rows are reported as not-processed without calling i2c
 * @return {Promise<Object>} { mode, totalRows, results, skippedDuplicates, counts, cancelled }
 */
async function runImport(options) {
  const { client } = options;
  const live = options.live === true;
  const mode = live ? 'live' : 'dry-run';
  const onProgress = options.onProgress || function noop() {};
  const isCancelled = options.isCancelled || (() => false);

  const { rows: rawRows, tag } = loadRows(options);
  const { unique, duplicates } = IMPORT_LIB.dedupeRows(rawRows);

  const results = [];
  const skippedDuplicates = [];

  // Record in-file duplicates up front so the report reflects every input row.
  duplicates.forEach((row) => {
    const email = (row[IMPORT_LIB.COLUMN.EMAIL] || '').trim();
    const name = (row[IMPORT_LIB.COLUMN.NAME] || '').trim();
    results.push(tag(row, { email, name, status: STATUS.SKIPPED_DUPLICATE, detail: 'duplicate-in-file' }));
    skippedDuplicates.push(tag(row, { email, name, detail: 'duplicate-in-file' }));
  });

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
        return tag(row, notProcessed(row));
      }
      try {
        return tag(row, await processRow(client, row, lookup, live));
      } catch (err) {
        const email = (row[IMPORT_LIB.COLUMN.EMAIL] || '').trim();
        const name = (row[IMPORT_LIB.COLUMN.NAME] || '').trim();
        return tag(row, { email, name, status: STATUS.ERROR, detail: err && err.message ? err.message : String(err) });
      }
    },
    (processed) => onProgress({ processed, total: unique.length })
  );

  results.push(...rowResults);

  return {
    mode,
    totalRows: rawRows.length,
    results,
    skippedDuplicates,
    counts: IMPORT_LIB.summarize(results),
    cancelled: results.some((result) => result.status === STATUS.NOT_PROCESSED),
    schoolLookup: lookup.stats
  };
}

function notProcessed(row) {
  return {
    email: (row[IMPORT_LIB.COLUMN.EMAIL] || '').trim(),
    name: (row[IMPORT_LIB.COLUMN.NAME] || '').trim(),
    status: STATUS.NOT_PROCESSED,
    detail: 'job-cancelled'
  };
}

/**
 * True when the request got no answer from i2c (timeout, connection error):
 * the server may still have applied it.
 * @param {*} err the caught error
 * @return {boolean} whether the outcome is unknown
 */
function isNoResponse(err) {
  return Boolean(err && !err.userError && !err.response && (err.request || err.code));
}

async function processRow(client, row, lookup, live) {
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
  if (!user.password) {
    user.password = DEFAULT_PASSWORD;
  }

  // A user may belong to several groups (comma-separated "grupo ID"): every
  // code must be known to i2c and in the same school.
  const school = resolveRowSchool(lookup, user);
  if (!school.schoolGuid) {
    return { email: user.email, name: user.name, status: STATUS.SCHOOL_NOT_MAPPED, detail: school.detail };
  }
  const schoolGuid = school.schoolGuid;

  if (!live) {
    return {
      email: user.email,
      name: user.name,
      status: STATUS.DRY_RUN,
      detail: `would-create+link-groups(${user.groupCode}) in school(${schoolGuid}); would-redeem(${user.licenseCode})`
    };
  }

  return liveRow(client, user, schoolGuid);
}

async function liveRow(client, user, schoolGuid) {
  const details = [];

  // Step 1: create the user and link it to its groups (by code) via postBatch.
  // The batch endpoint splits the comma-separated `group` string itself, so we
  // pass user.groupCode through unchanged and it links to every group.
  let userGuid;
  try {
    const created = await client.postBatch(schoolGuid, user);
    userGuid = created ? created.guid : null;
    details.push(`created+linked-groups(${user.groupCode})`);
  } catch (createErr) {
    if (isNoResponse(createErr)) {
      return {
        email: user.email,
        name: user.name,
        status: STATUS.CREATE_UNKNOWN,
        detail: `create-no-response(${extractError(createErr)}): the user may have been created; re-run this CSV and verify`
      };
    }
    const reason = createErr && createErr.userError ? createErr.userError : extractError(createErr);
    return { email: user.email, name: user.name, status: STATUS.CREATE_FAILED, detail: `create-failed(${reason})` };
  }

  // Step 2: redeem the license for the created user via the admin endpoint
  // (POST /users/{guid}/redeem redeems on behalf of the user), so no
  // per-student login is needed.
  let status = STATUS.CREATED;
  try {
    if (!userGuid) {
      throw new Error('postBatch returned no user guid');
    }
    await client.redeem(userGuid, user.licenseCode);
    details.push(`redeemed(${user.licenseCode})`);
  } catch (redeemErr) {
    status = STATUS.REDEEM_FAILED;
    const noResponse = isNoResponse(redeemErr) ? 'no-response, may have been redeemed; verify; ' : '';
    details.push(`redeem-failed(code=${user.licenseCode}; ${noResponse}${extractError(redeemErr)})`);
  }

  return { email: user.email, name: user.name, status, detail: details.join('; ') };
}

module.exports = {
  DEFAULT_PASSWORD,
  STATUS,
  OK_STATUSES,
  isNoResponse,
  runImport
};
