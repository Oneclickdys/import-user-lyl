'use strict';

const CRYPTO = require('crypto');
const PATH = require('path');
const SESSION = require('./session');
const { isAllowedProfile } = require('./googleAuth');
const { googleEnabled } = require('./config');

const SESSION_COOKIE = 'lyl_session';
const STATE_COOKIE = 'lyl_oauth_state';
const STATE_TTL_SECONDS = 600;

function safeEqual(a, b) {
  const ha = CRYPTO.createHash('sha256').update(String(a)).digest();
  const hb = CRYPTO.createHash('sha256').update(String(b)).digest();
  return CRYPTO.timingSafeEqual(ha, hb);
}

/**
 * Check HTTP Basic credentials against the APP_USERS map.
 * @param {string} header Authorization header
 * @param {Object<string, string>} users user -> password
 * @return {string|null} the user name, or null
 */
function checkBasic(header, users) {
  const [scheme, encoded] = String(header || '').split(' ');
  if (scheme !== 'Basic' || !encoded) {
    return null;
  }
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  const user = sep >= 0 ? decoded.slice(0, sep) : '';
  const password = sep >= 0 ? decoded.slice(sep + 1) : '';
  if (Object.prototype.hasOwnProperty.call(users, user) && safeEqual(users[user], password)) {
    return user;
  }
  return null;
}

function wantsHtml(req) {
  return req.method === 'GET' && !req.path.startsWith('/api/') && /text\/html/.test(String(req.headers.accept || ''));
}

/**
 * Authentication for the whole app.
 *
 * - Web (admin page): Google sign-in restricted to ALLOWED_DOMAINS, kept in a
 *   signed, HttpOnly session cookie.
 * - API / scripts (curl): HTTP Basic with APP_USERS, which keeps working
 *   alongside Google. Either can be left unconfigured.
 *
 * @param {Object} options options
 * @param {Object} options.config service configuration
 * @param {Object} [options.google] Google adapter ({ authUrl, exchangeCode })
 * @param {function(string): void} options.log logger
 * @return {Object} { requireAuth, mountRoutes }
 */
function createAuth(options) {
  const { config, google, log } = options;
  const useGoogle = googleEnabled(config) && Boolean(google);

  function cookieOptions(req, maxAgeSeconds) {
    return { httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge: maxAgeSeconds * 1000 };
  }

  function redirectUri(req) {
    const base = config.publicUrl || `${req.protocol}://${req.get('host')}`;
    return `${base}/auth/google/callback`;
  }

  function sessionUser(req) {
    if (!useGoogle) {
      return null;
    }
    const payload = SESSION.verify(req.cookies && req.cookies[SESSION_COOKIE], config.sessionSecret);
    if (!payload || payload.kind !== 'session' || typeof payload.email !== 'string' || !payload.email) {
      return null;
    }
    // Re-check the domain on every request: removing a domain from
    // ALLOWED_DOMAINS locks those sessions out immediately.
    const domain = payload.email.slice(payload.email.lastIndexOf('@') + 1);
    if (!config.allowedDomains.includes(domain)) {
      return null;
    }
    return { user: payload.email, name: payload.name || '', method: 'google' };
  }

  function identify(req) {
    if (config.allowNoAuth) {
      return { user: 'anonymous', name: '', method: 'none' };
    }
    const fromSession = sessionUser(req);
    if (fromSession) {
      return fromSession;
    }
    const basicUser = checkBasic(req.headers.authorization, config.appUsers);
    if (basicUser) {
      return { user: basicUser, name: '', method: 'basic' };
    }
    return null;
  }

  function requireAuth(req, res, next) {
    const who = identify(req);
    if (who) {
      req.appUser = who.user;
      req.auth = who;
      return next();
    }
    if (useGoogle && wantsHtml(req)) {
      return res.redirect(302, '/login');
    }
    // Only offer the browser's Basic dialog when Google is not the way in.
    if (!useGoogle) {
      res.set('WWW-Authenticate', 'Basic realm="Importador Libros y Libros", charset="UTF-8"');
    }
    return res.status(401).json({ error: 'No autorizado', login: useGoogle ? '/login' : null });
  }

  /**
   * Public routes: login page, Google round trip and logout.
   * @param {Object} app express app
   */
  function mountRoutes(app) {
    app.get('/login', (req, res) => {
      if (!useGoogle) {
        return res.redirect(302, '/');
      }
      if (sessionUser(req)) {
        return res.redirect(302, '/');
      }
      return res.sendFile(PATH.join(__dirname, '..', 'public', 'login.html'));
    });

    app.get('/api/auth-info', (req, res) => {
      res.json({ google: useGoogle, allowedDomains: config.allowedDomains });
    });

    app.get('/auth/google', (req, res) => {
      if (!useGoogle) {
        return res.redirect(302, '/');
      }
      const state = CRYPTO.randomBytes(24).toString('base64url');
      res.cookie(STATE_COOKIE, SESSION.sign({ kind: 'state', state }, config.sessionSecret, STATE_TTL_SECONDS), cookieOptions(req, STATE_TTL_SECONDS));
      const hd = config.allowedDomains.length === 1 ? config.allowedDomains[0] : undefined;
      return res.redirect(302, google.authUrl({ redirectUri: redirectUri(req), state, hd }));
    });

    app.get('/auth/google/callback', async (req, res) => {
      if (!useGoogle) {
        return res.redirect(302, '/');
      }
      const fail = (code) => {
        res.clearCookie(STATE_COOKIE, { path: '/' });
        return res.redirect(302, `/login?error=${encodeURIComponent(code)}`);
      };
      if (req.query.error) {
        return fail('cancelled');
      }
      const saved = SESSION.verify(req.cookies && req.cookies[STATE_COOKIE], config.sessionSecret);
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!saved || saved.kind !== 'state' || !state || !safeEqual(saved.state, state)) {
        return fail('state');
      }
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      if (!code) {
        return fail('state');
      }
      let profile;
      try {
        profile = await google.exchangeCode({ code, redirectUri: redirectUri(req) });
      } catch (err) {
        // Truncated: google-auth-library may quote the whole ID token (with
        // the user's email and name) in its error messages.
        log(`[auth] fallo al validar con Google: ${String(err && err.message ? err.message : err).slice(0, 120)}`);
        return fail('google');
      }
      // Anything unexpected in the profile must end in a refused login, never
      // in an unhandled rejection (which would take the whole service down).
      try {
        const decision = isAllowedProfile(profile, config.allowedDomains);
        if (!decision.ok) {
          log(`[auth] acceso denegado a ${profile && typeof profile.email === 'string' ? profile.email : '?'} (${decision.reason})`);
          return fail(decision.reason);
        }
        const email = profile.email.trim().toLowerCase();
        const name = typeof profile.name === 'string' ? profile.name.slice(0, 200) : '';
        res.clearCookie(STATE_COOKIE, { path: '/' });
        res.cookie(SESSION_COOKIE, SESSION.sign({ kind: 'session', email, name }, config.sessionSecret, config.sessionTtlSeconds), cookieOptions(req, config.sessionTtlSeconds));
        log(`[auth] login ${email}`);
        return res.redirect(302, '/');
      } catch (err) {
        log(`[auth] error inesperado en el login: ${err && err.message ? err.message : err}`);
        return fail('google');
      }
    });

    app.post('/logout', (req, res) => {
      res.clearCookie(SESSION_COOKIE, { path: '/' });
      if (/application\/json/.test(String(req.headers.accept || ''))) {
        return res.json({ ok: true, login: useGoogle ? '/login' : null });
      }
      return res.redirect(303, useGoogle ? '/login' : '/');
    });
  }

  return { requireAuth, mountRoutes, useGoogle };
}

module.exports = {
  SESSION_COOKIE,
  STATE_COOKIE,
  checkBasic,
  createAuth
};
