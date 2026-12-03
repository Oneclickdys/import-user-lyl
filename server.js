'use strict';

require('dotenv').config();

const AXIOS = require('axios');
const { loadConfig } = require('./lib/config');
const { createApp } = require('./lib/app');

const config = loadConfig();

if (Object.keys(config.appUsers).length === 0 && !config.allowNoAuth) {
  process.stderr.write('APP_USERS no está configurado (formato "usuario:contraseña,usuario2:contraseña2"). Me niego a arrancar sin protección. Usa ALLOW_NO_AUTH=1 solo en local.\n');
  process.exit(1);
}
if (!config.adminToken && !(config.adminEmail && config.adminPassword)) {
  process.stderr.write('Aviso: falta ADMIN_TOKEN o ADMIN_EMAIL/ADMIN_PASSWORD; las ejecuciones fallarán hasta configurarlos.\n');
}

// Timeout so a hung i2c request cannot block a job forever.
const axios = AXIOS.create({ timeout: config.httpTimeoutMs });
const app = createApp({ config, axios });

app.listen(config.port, () => {
  process.stdout.write(`Importador Libros y Libros escuchando en :${config.port} (i2c: ${config.baseUrl}, concurrencia: ${config.concurrency})\n`);
});
