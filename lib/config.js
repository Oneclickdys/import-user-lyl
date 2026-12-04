'use strict';

const PATH = require('path');
const HTTP_LIB = require('./librosylibrosHttp');

const MAX_CONCURRENCY = 10;

/**
 * Parse APP_USERS ("user1:pass1,user2:pass2") into a user -> password map.
 * Passwords may contain ':' (only the first one splits).
 * @param {string} raw APP_USERS value
 * @return {Object<string, string>} credentials map
 */
function parseAppUsers(raw) {
  const users = {};
  String(raw || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .forEach((entry) => {
      const sep = entry.indexOf(':');
      if (sep <= 0 || sep === entry.length - 1) {
        return;
      }
      users[entry.slice(0, sep).trim()] = entry.slice(sep + 1);
    });
  return users;
}

function toInt(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Build the service configuration from environment variables.
 * @param {Object} [env] environment (defaults to process.env)
 * @return {Object} configuration
 */
function loadConfig(env) {
  const e = env || process.env;
  return {
    port: toInt(e.PORT, 3000),
    appUsers: parseAppUsers(e.APP_USERS),
    allowNoAuth: e.ALLOW_NO_AUTH === '1',
    baseUrl: e.BASE_URL || HTTP_LIB.DEFAULT_BASE_URL,
    adminToken: e.ADMIN_TOKEN || '',
    adminEmail: e.ADMIN_EMAIL || '',
    adminPassword: e.ADMIN_PASSWORD || '',
    schoolMapPath: e.SCHOOL_MAP_PATH || PATH.join(__dirname, '..', 'data', 'schoolMap.csv'),
    // Where each group code's school comes from: 'map' (CSV map) or 'i2c'
    // (GET /schools-groups). Editable from the admin page.
    schoolSource: String(e.SCHOOL_SOURCE || '').trim().toLowerCase() === 'i2c' ? 'i2c' : 'map',
    concurrency: Math.min(MAX_CONCURRENCY, Math.max(1, toInt(e.IMPORT_CONCURRENCY, 1))),
    httpTimeoutMs: Math.max(1, toInt(e.HTTP_TIMEOUT_SECONDS, 60)) * 1000,
    maxUploadBytes: Math.max(1, toInt(e.MAX_UPLOAD_MB, 5)) * 1024 * 1024,
    // Default for "force password change on first login" when the request
    // does not say. CHANGE_PASSWORD=0 flips the default to keep the CSV password.
    defaultChangePassword: e.CHANGE_PASSWORD === '0' ? 0 : 1,

    // --- Google login (admin page) ---
    googleClientId: e.GOOGLE_CLIENT_ID || '',
    googleClientSecret: e.GOOGLE_CLIENT_SECRET || '',
    // "@oneclick.es" is a natural way to write it: accept it as "oneclick.es".
    allowedDomains: parseList(e.ALLOWED_DOMAINS || 'oneclick.es').map((domain) => domain.replace(/^@+/, '')).filter(Boolean),
    sessionSecret: String(e.SESSION_SECRET || '').trim(),
    sessionTtlSeconds: Math.max(1, toInt(e.SESSION_TTL_HOURS, 12)) * 3600,
    // Public base URL used to build the Google callback URL. When unset, it
    // comes from each request (Host + X-Forwarded-Proto behind Railway), so
    // the *.up.railway.app domain and a custom domain both work as long as
    // both callback URLs are registered in Google Cloud.
    publicUrl: (e.PUBLIC_URL || '').trim().replace(/\/+$/, ''),

    // --- Persistence (Railway volume) ---
    // When set, settings, the school map and the job history are stored here
    // and survive restarts/redeploys. Without it they live in memory.
    dataDir: e.DATA_DIR || '',
    jobRetentionDays: Math.max(1, toInt(e.JOB_RETENTION_DAYS, 30))
  };
}

/**
 * Split a comma-separated list into trimmed, lower-case, non-empty values.
 * @param {string} raw list
 * @return {Array<string>} values
 */
function parseList(raw) {
  return String(raw || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * @param {Object} config configuration
 * @return {boolean} whether Google login is configured
 */
function googleEnabled(config) {
  return Boolean(config.googleClientId && config.googleClientSecret);
}

module.exports = {
  MAX_CONCURRENCY,
  parseAppUsers,
  parseList,
  googleEnabled,
  loadConfig
};
