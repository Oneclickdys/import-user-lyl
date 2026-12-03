'use strict';

/**
 * Escape a single CSV field.
 * @param {*} value field value
 * @return {string} escaped field
 */
function toCsvField(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(str)) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

/**
 * Serialize result records to CSV.
 * @param {Array<Object>} rows records to serialize
 * @param {Array<string>} columns column names (also the record keys)
 * @return {string} CSV content with header and trailing newline
 */
function toCsv(rows, columns) {
  const lines = [columns.join(',')];
  (rows || []).forEach((row) => {
    lines.push(columns.map((column) => toCsvField(row[column])).join(','));
  });
  return lines.join('\n') + '\n';
}

module.exports = {
  toCsvField,
  toCsv
};
