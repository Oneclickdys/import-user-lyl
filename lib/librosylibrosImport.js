'use strict';

const CSV_PARSE = require('csv-parse/sync');
const HELPER_USERS = require('./roles');

const EXPECTED_FIELDS = 7;
const COLUMN = {
  EMAIL: 0,
  NAME: 1,
  LASTNAME: 2,
  ROLE: 3,
  GROUP_CODE: 4,
  LICENSE_CODE: 5,
  PASSWORD: 6
};

/**
 * Guess the field delimiter from the header line. Excel with a Spanish locale
 * exports "CSV" separated by semicolons, and its "Unicode text" export is
 * tab-separated, so service desk files may come any of these ways. Comma wins
 * on a tie to keep the original behaviour.
 * @param {string} csvString raw CSV content
 * @return {string} ',', ';' or a tab
 */
function detectDelimiter(csvString) {
  // First non-empty line: leading blank lines are skipped by the parser, so
  // they must not decide the delimiter.
  const firstLine =
    String(csvString || '')
      .split(/\r\n|\n|\r/)
      .find((line) => line.trim() !== '') || '';
  const commas = (firstLine.match(/,/g) || []).length;
  const semicolons = (firstLine.match(/;/g) || []).length;
  const tabs = (firstLine.match(/\t/g) || []).length;
  if (tabs > commas && tabs > semicolons) {
    return '\t';
  }
  return semicolons > commas ? ';' : ',';
}

/**
 * Count how many extra trailing columns the header has beyond the expected
 * ones, provided they are all empty. Spreadsheets that export trailing empty
 * columns ("a,b,c,d,e,f,g,,") do it on the header row too.
 * @param {Array<string>} header the parsed header row
 * @return {number} number of trailing empty extra columns
 */
function countTrailingEmptyHeaderCells(header) {
  if (!Array.isArray(header) || header.length <= EXPECTED_FIELDS) {
    return 0;
  }
  const extra = header.slice(EXPECTED_FIELDS);
  return extra.every((cell) => String(cell).trim() === '') ? extra.length : 0;
}

/**
 * Drop up to `max` empty cells past the expected column count. Only as many
 * as the header itself has: a data row with more cells than the header is
 * malformed (e.g. an unquoted multi-group cell "G1,G2" that shifts every
 * column after it) and must keep failing the field-count check.
 * @param {Array<string>} row a parsed CSV row
 * @param {number} max maximum number of trailing cells to drop
 * @return {Array<string>} the row without the allowed trailing empty cells
 */
function trimTrailingEmptyCells(row, max) {
  const trimmed = row.slice();
  let dropped = 0;
  while (dropped < max && trimmed.length > EXPECTED_FIELDS && String(trimmed[trimmed.length - 1]).trim() === '') {
    trimmed.pop();
    dropped++;
  }
  return trimmed;
}

/**
 * Parse a raw CSV string into an array of row arrays (header dropped).
 * @param {string} csvString raw CSV content
 * @param {Object} [options] parse options
 * @param {string} [options.delimiter] field delimiter; auto-detected when omitted
 * @return {Array<Array<string>>} data rows without the header
 */
function parseCsv(csvString, options) {
  const delimiter = (options && options.delimiter) || detectDelimiter(csvString);
  const records = CSV_PARSE.parse(csvString, {
    delimiter,
    relax_column_count: true,
    skip_empty_lines: true,
    bom: true
  });

  if (!Array.isArray(records) || records.length === 0) {
    return [];
  }

  // Drop the header row (labels are messy; we parse by position).
  // Rows where every cell is empty (";;;;;;" left by Excel) carry no user:
  // drop them instead of reporting them as invalid.
  const maxTrim = countTrailingEmptyHeaderCells(records[0]);
  return records
    .slice(1)
    .filter((row) => row.some((cell) => String(cell).trim() !== ''))
    .map((row) => trimTrailingEmptyCells(row, maxTrim));
}

/**
 * Map a role label coming from the CSV to its internal role guid.
 * @param {string} roleString role label, e.g. "Estudiante", "Profesor" or "Docente"
 * @return {string|null} 'R01' for students, 'R02' for teachers, null otherwise
 */
function mapRole(roleString) {
  if (typeof roleString !== 'string') {
    return null;
  }

  const normalized = roleString.trim().toLowerCase();
  switch (normalized) {
    case 'estudiante':
      return HELPER_USERS.getStudentGuid();
    case 'profesor':
    case 'docente':
      return HELPER_USERS.getTeacherGuid();
    default:
      return null;
  }
}

/**
 * Split a raw "grupo ID" cell into a list of trimmed, non-empty group codes.
 * The cell may hold a single code or a comma-separated list. Order is
 * preserved and duplicates are removed. Pure / in-memory only.
 * @param {string} raw the raw group-code cell value
 * @return {Array<string>} the parsed group codes
 */
function parseGroupCodes(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return [];
  }
  const seen = new Set();
  const codes = [];
  raw.split(',').forEach((part) => {
    const code = part.trim();
    if (code !== '' && !seen.has(code)) {
      seen.add(code);
      codes.push(code);
    }
  });
  return codes;
}

/**
 * Validate a single raw CSV row and, when valid, build a user payload.
 * @param {Array<string>} rowArray a single CSV data row
 * @return {Object} validation result with valid flag and optional reason/user
 */
function validateRow(rowArray) {
  if (!Array.isArray(rowArray) || rowArray.length !== EXPECTED_FIELDS) {
    return { valid: false, reason: 'invalid-field-count' };
  }

  const email = (rowArray[COLUMN.EMAIL] || '').trim();
  if (email === '') {
    return { valid: false, reason: 'empty-email' };
  }

  const roleGuid = mapRole(rowArray[COLUMN.ROLE]);
  if (!roleGuid) {
    return { valid: false, reason: 'unknown-role' };
  }

  // "grupo ID" may be a comma-separated list of group codes: the user is
  // linked to each one. Keep the raw string (the batch endpoint splits on
  // commas itself) and a parsed list for school resolution / reporting.
  const groupCode = (rowArray[COLUMN.GROUP_CODE] || '').trim();
  const groupCodes = parseGroupCodes(groupCode);

  const user = {
    email,
    name: (rowArray[COLUMN.NAME] || '').trim(),
    lastname: (rowArray[COLUMN.LASTNAME] || '').trim(),
    roleGuid,
    groupCode,
    groupCodes,
    licenseCode: (rowArray[COLUMN.LICENSE_CODE] || '').trim(),
    password: rowArray[COLUMN.PASSWORD] || ''
  };

  return { valid: true, user };
}

/**
 * Split rows into first-occurrence unique rows and later duplicates by email.
 * Comparison is case-insensitive on the trimmed email. Pure / in-memory only.
 * @param {Array<Array<string>>} rows raw CSV data rows
 * @return {Object} split result with unique and duplicates row arrays
 */
function dedupeRows(rows) {
  const seen = new Set();
  const unique = [];
  const duplicates = [];

  rows.forEach((row) => {
    const email = (row && row[COLUMN.EMAIL] ? String(row[COLUMN.EMAIL]) : '').trim().toLowerCase();

    if (email === '') {
      // Let validation reject empty-email rows; keep them in the unique stream.
      unique.push(row);
      return;
    }

    if (seen.has(email)) {
      duplicates.push(row);
      return;
    }

    seen.add(email);
    unique.push(row);
  });

  return { unique, duplicates };
}

/**
 * Parse a group-code -> school-guid mapping CSV into a lookup object.
 * Expected columns by position: groupCode, schoolGuid (header dropped).
 * Comparison on the group code is exact (trimmed). Pure / in-memory only.
 * @param {string} csvString raw CSV content of the mapping file
 * @return {Object<string, string>} map of trimmed group code to school guid
 */
function parseSchoolMap(csvString) {
  const records = CSV_PARSE.parse(csvString, {
    delimiter: detectDelimiter(csvString),
    relax_column_count: true,
    skip_empty_lines: true,
    bom: true
  });

  if (!Array.isArray(records) || records.length === 0) {
    return {};
  }

  const map = {};
  // Drop the header row.
  records.slice(1).forEach((row) => {
    if (!Array.isArray(row) || row.length < 2) {
      return;
    }
    const code = (row[0] || '').trim();
    const schoolGuid = (row[1] || '').trim();
    if (code !== '' && schoolGuid !== '') {
      map[code] = schoolGuid;
    }
  });

  return map;
}

/**
 * Resolve the school guid for a user from its (possibly multiple) group codes.
 * Returns the school of the first group code found in the map.
 * @param {Object<string, string>} schoolMap group-code -> school-guid map
 * @param {Array<string>} groupCodes the user's parsed group codes
 * @return {string|undefined} the resolved school guid, or undefined if none map
 */
function resolveSchoolGuid(schoolMap, groupCodes) {
  const codes = Array.isArray(groupCodes) ? groupCodes : [];
  for (let i = 0; i < codes.length; i++) {
    // Own properties only: a code like "constructor" must not hit Object.prototype.
    if (Object.prototype.hasOwnProperty.call(schoolMap, codes[i]) && schoolMap[codes[i]]) {
      return schoolMap[codes[i]];
    }
  }
  return undefined;
}

/**
 * Count result records grouped by their status field.
 * @param {Array<{status: string}>} results per-row result records
 * @return {Object<string, number>} counts keyed by status
 */
function summarize(results) {
  const counts = {};
  (results || []).forEach((result) => {
    const status = result && result.status ? result.status : 'unknown';
    counts[status] = (counts[status] || 0) + 1;
  });
  return counts;
}

module.exports = {
  EXPECTED_FIELDS,
  COLUMN,
  detectDelimiter,
  parseCsv,
  mapRole,
  parseGroupCodes,
  validateRow,
  dedupeRows,
  parseSchoolMap,
  resolveSchoolGuid,
  summarize
};
