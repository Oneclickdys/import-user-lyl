'use strict';

const HTTP_LIB = require('./librosylibrosHttp');

/**
 * Resolve the i2c admin JWT: prefer a fixed ADMIN_TOKEN, else log in with
 * ADMIN_EMAIL/ADMIN_PASSWORD via POST /login. Called once per job so a long
 * lived service never runs on an expired token.
 * @param {Object} options options
 * @param {Object} options.axios axios-compatible instance
 * @param {Object} options.config service configuration (see config.js)
 * @return {Promise<string>} admin JWT
 */
async function resolveAdminToken(options) {
  const { axios, config } = options;
  if (config.adminToken) {
    return config.adminToken;
  }
  if (!config.adminEmail || !config.adminPassword) {
    throw new Error('Falta configurar ADMIN_TOKEN, o ADMIN_EMAIL y ADMIN_PASSWORD, para conectar con i2c.');
  }
  const loginClient = HTTP_LIB.createClient({ axios, baseUrl: config.baseUrl });
  return loginClient.login(config.adminEmail, config.adminPassword);
}

module.exports = { resolveAdminToken };
