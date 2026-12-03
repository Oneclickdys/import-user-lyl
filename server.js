'use strict';

require('dotenv').config();

const FS = require('fs');
const PATH = require('path');
const AXIOS = require('axios');
const { loadConfig, googleEnabled } = require('./lib/config');
const { createApp } = require('./lib/app');
const { createGoogleAuth } = require('./lib/googleAuth');

const config = loadConfig();

function fatal(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}

const hasGoogle = googleEnabled(config);
const hasBasic = Object.keys(config.appUsers).length > 0;

if (!hasGoogle && !hasBasic && !config.allowNoAuth) {
  fatal('No hay ningún acceso configurado. Configura el login de Google (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, SESSION_SECRET) y/o APP_USERS ("usuario:contraseña,..."). Usa ALLOW_NO_AUTH=1 solo en local.');
}
if ((config.googleClientId && !config.googleClientSecret) || (!config.googleClientId && config.googleClientSecret)) {
  fatal('Para el login de Google hacen falta GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET.');
}
if (hasGoogle && config.sessionSecret.length < 32) {
  fatal('SESSION_SECRET es obligatorio con el login de Google y debe tener al menos 32 caracteres (p. ej. `openssl rand -hex 32`).');
}
if (hasGoogle && config.allowedDomains.length === 0) {
  fatal('ALLOWED_DOMAINS está vacío: nadie podría entrar con Google.');
}
const badDomains = config.allowedDomains.filter((domain) => !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain));
if (hasGoogle && badDomains.length > 0) {
  fatal(`ALLOWED_DOMAINS tiene dominios no válidos (${badDomains.join(', ')}). Escribe solo el dominio, por ejemplo "oneclick.es" (sin comodines).`);
}
if (hasGoogle && !config.publicUrl) {
  process.stderr.write('Info: sin PUBLIC_URL, la URL de vuelta de Google se deduce de cada petición (registra en Google Cloud la de cada dominio que uséis).\n');
}
if (!config.adminToken && !(config.adminEmail && config.adminPassword)) {
  process.stderr.write('Aviso: falta ADMIN_TOKEN o ADMIN_EMAIL/ADMIN_PASSWORD; las ejecuciones fallarán hasta configurarlos.\n');
}
if (config.dataDir) {
  // A volume that is missing or read-only must not leave the service in a
  // crash loop: run in memory and say so (the page shows the same warning).
  try {
    FS.mkdirSync(PATH.join(config.dataDir, 'jobs'), { recursive: true });
    const probe = PATH.join(config.dataDir, `.write-test-${process.pid}`);
    FS.writeFileSync(probe, 'ok');
    FS.unlinkSync(probe);
  } catch (err) {
    process.stderr.write(`AVISO: no se puede escribir en DATA_DIR (${config.dataDir}): ${err.message}. Se sigue SIN guardar en disco: la configuración y el historial se perderán al reiniciar. Revisa el volumen en Railway.\n`);
    config.dataDir = '';
  }
} else {
  process.stderr.write('Aviso: sin DATA_DIR, la configuración y el historial se guardan solo en memoria y se pierden al reiniciar.\n');
}

// Timeouts are set per job from the admin settings (see lib/app.js).
const axios = AXIOS.create();
const google = hasGoogle ? createGoogleAuth({ clientId: config.googleClientId, clientSecret: config.googleClientSecret }) : null;
const app = createApp({ config, axios, google });

app.listen(config.port, () => {
  const access = [hasGoogle ? `Google (${config.allowedDomains.join(', ')})` : null, hasBasic ? 'APP_USERS' : null, config.allowNoAuth ? 'SIN AUTH' : null].filter(Boolean).join(' + ');
  process.stdout.write(`Importador Libros y Libros escuchando en :${config.port} (i2c: ${config.baseUrl}, acceso: ${access})\n`);
});
