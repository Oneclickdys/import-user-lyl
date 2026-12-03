'use strict';

const IMPORT_LIB = require('./librosylibrosImport');

/**
 * Load the data rows to process, from a single CSV string (CLI, original
 * behaviour) or from several uploaded files (admin page). With several files
 * the rows are concatenated in upload order, so the in-file dedupe by email
 * also applies across files, and every result is tagged with the file it
 * came from.
 * @param {Object} options options
 * @param {string} [options.csvString] a single CSV
 * @param {Array<{name: string, csvString: string}>} [options.sources] several CSVs
 * @return {{rows: Array<Array<string>>, tag: function(Array<string>, Object): Object}}
 *   rows plus a function that adds the source file to a result record
 */
function loadRows(options) {
  if (Array.isArray(options.sources)) {
    const fileOf = new WeakMap();
    const rows = [];
    options.sources.forEach((source) => {
      IMPORT_LIB.parseCsv(source.csvString).forEach((row) => {
        fileOf.set(row, source.name);
        rows.push(row);
      });
    });
    return { rows, tag: (row, result) => Object.assign({ file: fileOf.get(row) }, result) };
  }
  return { rows: IMPORT_LIB.parseCsv(options.csvString), tag: (row, result) => result };
}

module.exports = { loadRows };
