'use strict';

/**
 * Decode an uploaded CSV buffer into a string. Files saved by Excel on Windows
 * are often Windows-1252 rather than UTF-8; reading them as UTF-8 would turn
 * accents (and the "contraseña" header) into garbage. Try strict UTF-8 first
 * and fall back to Windows-1252. UTF-16 files (with BOM) are decoded too.
 * @param {Buffer|string} input uploaded file content
 * @return {string} decoded text
 */
function decodeCsvBuffer(input) {
  if (typeof input === 'string') {
    return input;
  }
  if (!input || input.length === 0) {
    return '';
  }
  // Excel's "Unicode text" export is UTF-16 with a BOM.
  if (input.length >= 2 && input[0] === 0xff && input[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(input);
  }
  if (input.length >= 2 && input[0] === 0xfe && input[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(input);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(input);
  } catch (err) {
    return new TextDecoder('windows-1252').decode(input);
  }
}

module.exports = { decodeCsvBuffer };
