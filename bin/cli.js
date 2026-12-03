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

const IMPORT_LIB = require('../lib/librosylibrosImport');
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

/**
 * @param {'import'|'verify'} type command to run
 * @param {Array<string>} argv CLI args (without node and script)
 */
async function main(type, argv) {
  const live = type === 'import' && argv.includes('--live');
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  const config = loadConfig();
  const csvPath = positional[0];
  const schoolMapPath = positional[1] || config.schoolMapPath;

  if (!csvPath) {
    out(`Usage: (ADMIN_TOKEN=<jwt> | ADMIN_EMAIL=<email> ADMIN_PASSWORD=<pwd>) [BASE_URL=...] [CHANGE_PASSWORD=0] npm run ${type} -- <csvPath> [schoolMapCsvPath]${type === 'import' ? ' [--live]' : ''}`);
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
  const schoolMap = IMPORT_LIB.parseSchoolMap(decodeCsvBuffer(FS.readFileSync(PATH.resolve(schoolMapPath))));

  const modeLabel = type === 'verify' ? 'verification' : live ? 'LIVE' : 'DRY-RUN';
  out(`\n=== Libros y Libros ${type} (${modeLabel}) ===`);
  out(`Server: ${client.baseUrl}\nCSV: ${csvPath}\nSchool map: ${schoolMapPath} (${Object.keys(schoolMap).length} mappings)\n`);

  const onProgress = ({ processed, total }) => {
    if (processed > 0 && (processed % 100 === 0 || processed === total)) {
      out(`...processed ${processed}/${total} users`);
    }
  };
  const runOptions = { client, csvString, schoolMap, concurrency: config.concurrency, onProgress };

  let result;
  if (type === 'verify') {
    result = await require('../lib/verifyRunner').runVerify(runOptions);
    out(`\nReport written: ${writeCsv('verification_report', result.results, ['email', 'name', 'status', 'detail'])}`);
  } else {
    result = await require('../lib/importRunner').runImport(Object.assign({ live }, runOptions));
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
