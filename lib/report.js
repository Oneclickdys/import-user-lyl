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
 * Neutralize spreadsheet formulas. A cell that starts with = + - @ (or a tab /
 * carriage return) is executed as a formula by Excel; names and emails in the
 * report come straight from the uploaded CSV, so prefix those with an
 * apostrophe to make Excel show them as text.
 * @param {*} value field value
 * @return {string} value safe to open in a spreadsheet
 */
function neutralizeFormula(value) {
  const str = value === null || value === undefined ? '' : String(value);
  return /^[=+\-@\t\r]/.test(str) ? "'" + str : str;
}

/**
 * Serialize result records to CSV.
 * @param {Array<Object>} rows records to serialize
 * @param {Array<string>} columns column names (also the record keys)
 * @param {Object} [options] options
 * @param {boolean} [options.spreadsheetSafe] neutralize formula-looking cells
 *   (used for the reports downloaded from the web form; the CLI keeps the
 *   original script's output byte for byte)
 * @return {string} CSV content with header and trailing newline
 */
function toCsv(rows, columns, options) {
  const safe = Boolean(options && options.spreadsheetSafe);
  const lines = [columns.join(',')];
  (rows || []).forEach((row) => {
    lines.push(columns.map((column) => toCsvField(safe ? neutralizeFormula(row[column]) : row[column])).join(','));
  });
  return lines.join('\n') + '\n';
}

module.exports = {
  toCsvField,
  neutralizeFormula,
  toCsv
};
