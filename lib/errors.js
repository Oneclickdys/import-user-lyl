'use strict';

/**
 * Coerce a reason field to a readable string. i2c license errors return an
 * object (e.g. { error: 'REDEEM_02', message: 'Code expired' }) rather than a
 * string, which would otherwise stringify to "[object Object]". We keep both
 * the code and the human message so the report shows what actually failed.
 * @param {*} reason value pulled from the error response
 * @return {string} readable reason, or empty string if falsy
 */
function stringifyReason(reason) {
  if (!reason) {
    return '';
  }
  if (typeof reason === 'string') {
    return reason;
  }
  const code = reason.error || reason.errorKey;
  const message = reason.message;
  if (code && message) {
    return `${code}: ${message}`;
  }
  return code || message || JSON.stringify(reason);
}

/**
 * Extract a readable message from an axios error (or any error).
 * @param {*} err the caught error
 * @return {string} readable reason
 */
function extractError(err) {
  if (err && err.response && err.response.data) {
    const data = err.response.data;
    return stringifyReason(data.message || data.error || data.errorKey) || JSON.stringify(data);
  }
  return err && err.message ? err.message : String(err);
}

module.exports = {
  stringifyReason,
  extractError
};
