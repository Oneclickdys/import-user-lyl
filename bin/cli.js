'use strict';

/*
 * Shared CLI driver for the import and verify commands (same usage as the
 * original i2c_v2 scripts). Reads files from disk, writes report CSVs to the
 * current directory and prints a summary.
 */

require('dotenv').config();

const FS = require('fs');
const PATH = require('path');
const AXIOS = require('axios');

const HTTP_LIB = require('../lib/librosylibrosHttp');
const { loadConfig } = require('../lib/config');
const { decodeCsvBuffer } = require('../lib/csvInput');
const { resolveAdminToken } = require('../lib/adminAuth');
const { extractError } = require('../lib/errors');
const { toCsv } = require('../lib/report');

function out(line) {
  process.stdout.write(line + '\n');
}

function writeCsv(prefix, rows, columns) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = PATH.resolve(`${prefix}_${timestamp}.csv`);
  FS.writeFileSync(path, toCsv(rows, columns), 'utf8');
  return path;
}

function run(type, live, runOptions) {
  if (type === 'verify') {
    return require('../lib/verifyRunner').runVerify(runOptions);
  }
  return require('../lib/importRunner').runImport(Object.assign({ live }, runOptions));
}

/**
 * @param {'import'|'verify'} type command to run
 * @param {Array<string>} argv CLI args (without node and script)
 */
async function main(type, argv) {
  const live = type === 'import' && argv.includes('--live');
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  const config = loadConfig();
  const csvPath = positional[0];

  if (positional.length > 1) {
    out(`The school map argument (${positional.slice(1).join(' ')}) is no longer used: the school of each group is asked to i2c (GET /schools-groups). Run it again with only the users CSV.`);
    process.exit(1);
  }

  if (!csvPath) {
    out(`Usage: (ADMIN_TOKEN=<jwt> | ADMIN_EMAIL=<email> ADMIN_PASSWORD=<pwd>) [BASE_URL=...] [CHANGE_PASSWORD=0] npm run ${type} -- <csvPath>${type === 'import' ? ' [--live]' : ''}`);
    process.exit(1);
  }

  const axios = AXIOS.create({ timeout: config.httpTimeoutMs });
  let adminToken;
  try {
    adminToken = await resolveAdminToken({ axios, config });
  } catch (err) {
    out(`\nAdmin auth failed: ${extractError(err)}`);
    process.exit(1);
  }

  const client = HTTP_LIB.createClient({ axios, baseUrl: config.baseUrl, adminToken, changePassword: config.defaultChangePassword });
  const csvString = decodeCsvBuffer(FS.readFileSync(PATH.resolve(csvPath)));

  const modeLabel = type === 'verify' ? 'verification' : live ? 'LIVE' : 'DRY-RUN';
  out(`\n=== Libros y Libros ${type} (${modeLabel}) ===`);
  out(`Server: ${client.baseUrl}\nCSV: ${csvPath}\nSchools: asked to i2c (GET /schools-groups)\n`);

  const onProgress = ({ processed, total, phase }) => {
    if (processed > 0 && (processed % 100 === 0 || processed === total)) {
      out(phase === 'school-lookup' ? `...looked up ${processed}/${total} group codes in i2c` : `...processed ${processed}/${total} users`);
    }
  };
  const runOptions = { client, csvString, concurrency: config.concurrency, onProgress };

  let result;
  try {
    result = await run(type, live, runOptions);
  } catch (err) {
    out(`\n${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
  if (result.schoolLookup) {
    const lk = result.schoolLookup;
    out(`\nGroup codes in i2c: ${lk.found} found of ${lk.codes} (not found ${lk.notFound}, in several schools ${lk.ambiguous}, invalid ${lk.invalid}, too many results ${lk.tooMany})`);
  }
  if (type === 'verify') {
    out(`\nReport written: ${writeCsv('verification_report', result.results, ['email', 'name', 'status', 'detail'])}`);
  } else {
    out(`\nReport written: ${writeCsv('migration_report', result.results, ['email', 'name', 'status', 'detail'])}`);
    if (result.skippedDuplicates.length > 0) {
      out(`Skipped duplicates written: ${writeCsv('skipped_duplicates', result.skippedDuplicates, ['email', 'name', 'detail'])}`);
    }
  }

  out(`\n=== Summary (${modeLabel}) ===`);
  out(`total rows processed: ${result.results.length}`);
  Object.keys(result.counts)
    .sort()
    .forEach((status) => out(`${status}: ${result.counts[status]}`));
  out('');

  process.exit(type === 'verify' && !result.allOk ? 1 : 0);
}

module.exports = {
  main(type) {
    main(type, process.argv.slice(2)).catch((err) => {
      out(`\nFatal error: ${err && err.message ? err.message : String(err)}`);
      process.exit(1);
    });
  }
};
