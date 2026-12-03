'use strict';

const CRYPTO = require('crypto');

/*
 * Stateless signed cookies: base64url(JSON payload) + "." + HMAC-SHA256.
 * Every payload carries its own expiry, so a stolen or old cookie stops
 * working without any server-side store (sessions survive restarts and work
 * with any number of replicas as long as SESSION_SECRET is the same).
 */

function hmac(secret, data) {
  return CRYPTO.createHmac('sha256', secret).update(data).digest('base64url');
}

/**
 * Sign a payload with an expiry.
 * @param {Object} payload data to store
 * @param {string} secret signing secret
 * @param {number} ttlSeconds lifetime in seconds
 * @param {number} [now] current time in ms (tests)
 * @return {string} signed token
 */
function sign(payload, secret, ttlSeconds, now) {
  const body = Object.assign({}, payload, { exp: Math.floor((now || Date.now()) / 1000) + ttlSeconds });
  const data = Buffer.from(JSON.stringify(body)).toString('base64url');
  return data + '.' + hmac(secret, data);
}

/**
 * Verify a signed token and return its payload, or null when the signature is
 * wrong, the token is malformed or it has expired.
 * @param {string} token signed token
 * @param {string} secret signing secret
 * @param {number} [now] current time in ms (tests)
 * @return {Object|null} payload
 */
function verify(token, secret, now) {
  if (typeof token !== 'string' || !secret) {
    return null;
  }
  const dot = token.lastIndexOf('.');
  if (dot <= 0) {
    return null;
  }
  const data = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(hmac(secret, data));
  if (given.length !== expected.length || !CRYPTO.timingSafeEqual(given, expected)) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch (err) {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number' || payload.exp * 1000 <= (now || Date.now())) {
    return null;
  }
  return payload;
}

module.exports = { sign, verify };
