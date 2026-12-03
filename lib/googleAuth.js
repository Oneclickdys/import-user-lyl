'use strict';

const { OAuth2Client } = require('google-auth-library');

/**
 * Real Google OAuth adapter (OpenID Connect, authorization code flow).
 * The app only talks to it through authUrl() and exchangeCode(), so tests can
 * swap in a fake without reaching Google.
 * @param {Object} options options
 * @param {string} options.clientId OAuth client id
 * @param {string} options.clientSecret OAuth client secret
 * @return {Object} adapter
 */
function createGoogleAuth(options) {
  const { clientId, clientSecret } = options;

  function client(redirectUri) {
    return new OAuth2Client({ clientId, clientSecret, redirectUri });
  }

  return {
    /**
     * @param {Object} params params
     * @param {string} params.redirectUri callback URL registered in Google Cloud
     * @param {string} params.state anti-CSRF state
     * @param {string} [params.hd] domain hint shown by Google's account chooser
     * @return {string} URL to send the browser to
     */
    authUrl({ redirectUri, state, hd }) {
      const params = {
        access_type: 'online',
        scope: ['openid', 'email', 'profile'],
        prompt: 'select_account',
        state
      };
      // Only send the hint for a single domain (an empty hd= is noise).
      if (hd) {
        params.hd = hd;
      }
      return client(redirectUri).generateAuthUrl(params);
    },

    /**
     * Exchange the authorization code and verify the ID token (signature,
     * audience, issuer and expiry are checked by google-auth-library).
     * @param {Object} params params
     * @param {string} params.code authorization code from the callback
     * @param {string} params.redirectUri same redirect URI used in authUrl
     * @return {Promise<Object>} { email, emailVerified, hd, name }
     */
    async exchangeCode({ code, redirectUri }) {
      const oauth = client(redirectUri);
      const { tokens } = await oauth.getToken(code);
      if (!tokens || !tokens.id_token) {
        throw new Error('Google no devolvió id_token');
      }
      const ticket = await oauth.verifyIdToken({ idToken: tokens.id_token, audience: clientId });
      const payload = ticket.getPayload() || {};
      return {
        email: payload.email || '',
        emailVerified: payload.email_verified === true,
        hd: payload.hd || '',
        name: payload.name || ''
      };
    }
  };
}

/**
 * Decide whether a Google profile may enter: the email must be verified and
 * belong to one of the allowed domains, and the account must be a Google
 * Workspace account of that same domain (the `hd` claim). A personal Google
 * account registered with a company address has no `hd` and is refused.
 * @param {Object} profile { email, emailVerified, hd }
 * @param {Array<string>} allowedDomains lower-case domains
 * @return {{ok: boolean, reason?: string}} decision
 */
function isAllowedProfile(profile, allowedDomains) {
  const rawEmail = profile && typeof profile.email === 'string' ? profile.email : '';
  const email = rawEmail.trim().toLowerCase();
  const at = email.lastIndexOf('@');
  // Exactly one "@": "a@evil.com@oneclick.es" must not count as oneclick.es.
  const domain = at > 0 && email.indexOf('@') === at ? email.slice(at + 1) : '';
  const hd = String((profile && typeof profile.hd === 'string' && profile.hd) || '').trim().toLowerCase();
  // Strictly `true`: a truthy string such as "false" is not a verified email.
  if (!email || profile.emailVerified !== true) {
    return { ok: false, reason: 'email-not-verified' };
  }
  if (!domain || !allowedDomains.includes(domain)) {
    return { ok: false, reason: 'domain-not-allowed' };
  }
  // Workspace account of an allowed organisation. For a secondary domain of
  // the same Workspace, Google reports the primary domain in `hd`, so both
  // only need to be allowed (with a single domain they must be equal).
  if (!hd || !allowedDomains.includes(hd)) {
    return { ok: false, reason: 'not-workspace-account' };
  }
  return { ok: true };
}

module.exports = {
  createGoogleAuth,
  isAllowedProfile
};
