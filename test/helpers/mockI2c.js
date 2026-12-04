'use strict';

/*
 * In-process fake of the i2c endpoints the importer talks to. It keeps users,
 * group links and redeemed licenses in memory, and records every request so
 * tests can assert the exact calls. Never points at a real server.
 *
 * Emails/codes with magic substrings trigger failures:
 *   createerr -> per-user error in a 200 response      http500 -> HTTP 500
 *   noguid    -> created without guid                  slow    -> answers after `slowMs`
 *   license EXPIRED -> 400 with an { error, message } object
 *
 * state.down and state.tokenExpired are `true` (every request) or a function
 * (req) => boolean, e.g. to keep the school lookup working while the row
 * calls fail: down -> HTTP 500, tokenExpired -> 401 "expired JWT".
 *
 * GET /schools-groups (school lookup) answers from state.schoolGroups, an
 * array of { guid, school_guid, school_name, name, code }. state.schoolsGroupsMode:
 *   'fixed'   (default) exact `code` filter, one code or several separated by
 *             commas (max 200, else 400), like i2c_v2 with PR 964; codes compare
 *             exactly (school_groups.code is utf8_bin)
 *   'legacy'  ignores `code` (every group); `search` matches names (LIKE) or the exact code
 *   'broken'  500, like the current controller without schoolGuid
 *   'missing' 404, route not deployed
 */

const EXPRESS = require('express');

function createMockI2c(options) {
  const slowMs = (options && options.slowMs) || 500;
  const app = EXPRESS();
  app.use(EXPRESS.json());

  const state = { users: {}, groups: {}, licenses: {}, loginFails: false, down: false, tokenExpired: false, schoolGroups: [], schoolsGroupsMode: 'fixed' };
  const applies = (flag, req) => (typeof flag === 'function' ? Boolean(flag(req)) : Boolean(flag));
  const calls = [];
  const guidOf = (email) => 'u-' + Buffer.from(String(email).toLowerCase()).toString('hex').slice(0, 16);

  app.use((req, res, next) => {
    calls.push({ method: req.method, url: req.originalUrl, authorization: req.headers.authorization, body: req.method === 'POST' ? req.body : undefined });
    if (applies(state.down, req)) {
      return res.status(500).send('Internal Server Error');
    }
    return next();
  });

  app.post('/login', (req, res) => {
    if (state.loginFails || req.body.password !== 'good') {
      return res.status(401).json({ error: 'LOGIN_01', message: 'Invalid credentials' });
    }
    return res.json({ data: { token: 'JWT-ADMIN' } });
  });

  app.use((req, res, next) => (req.headers.authorization === 'JWT-ADMIN' && !applies(state.tokenExpired, req) ? next() : res.status(401).json({ message: 'expired JWT' })));

  app.post('/front/school-admin/:school/users', async (req, res) => {
    const user = req.body.users[0];
    const email = String(user.email);
    if (email.includes('slow')) {
      await new Promise((resolve) => setTimeout(resolve, slowMs));
    }
    if (email.includes('createerr')) {
      return res.json({ data: [{ email, error: 'USERNAME_EXIST' }] });
    }
    if (email.includes('http500')) {
      return res.status(500).json({ message: 'boom' });
    }
    if (email.includes('noguid')) {
      return res.json({ data: [{}] });
    }
    const groups = String(user.group || '')
      .split(',')
      .map((code) => code.trim())
      .filter(Boolean);
    groups.forEach((code) => {
      state.groups[req.params.school + '|' + code] = true;
    });
    state.users[req.params.school + '|' + email.toLowerCase()] = {
      guid: guidOf(email),
      email,
      username: user.username,
      school: req.params.school,
      resource: user.role === 'teacher' ? 'teachers' : 'students',
      groups,
      password: user.password,
      changePassword: user.change_password
    };
    return res.json({ data: [{ guid: guidOf(email), email }] });
  });

  app.post('/users/:guid/redeem', (req, res) => {
    const code = req.body.code;
    if (code === 'EXPIRED') {
      return res.status(400).json({ error: { error: 'REDEEM_02', message: 'Code expired' } });
    }
    state.licenses[code] = state.licenses[code] || { code, users: [] };
    state.licenses[code].users.push({ person_guid: req.params.guid });
    return res.json({ data: {} });
  });

  app.get('/front/school-admin/:school/:resource(students|teachers)', (req, res) => {
    const search = String(req.query.search || '').toLowerCase();
    const list = Object.values(state.users)
      .filter((user) => user.school === req.params.school && user.resource === req.params.resource && user.email.toLowerCase().includes(search))
      .map((user) => ({ guid: user.guid, email: user.email, username: user.username }));
    res.json({ data: { [req.params.resource]: list } });
  });

  app.get('/front/school-admin/:school/groups', (req, res) => {
    const prefix = req.params.school + '|';
    const list = Object.keys(state.groups)
      .filter((key) => key.startsWith(prefix) && key.slice(prefix.length).includes(String(req.query.search || '')))
      .map((key) => ({ guid: 'g-' + key.slice(prefix.length), code: key.slice(prefix.length) }));
    res.json({ data: { schoolGroups: list } });
  });

  app.get('/front/school-admin/:school/:resource(students|teachers)/:guid/groups', (req, res) => {
    const user = Object.values(state.users).find((candidate) => candidate.guid === req.params.guid && candidate.school === req.params.school);
    res.json({ data: user ? user.groups.map((code) => ({ group_guid: 'g-' + code, group_name: code })) : [] });
  });

  app.get('/schools-groups', (req, res) => {
    if (!req.headers.authorization) {
      return res.status(401).json({ error: 'UNAUTHORIZED' });
    }
    if (state.schoolsGroupsMode === 'broken') {
      return res.status(500).json({ error: "Cannot read properties of undefined (reading 'value')" });
    }
    if (state.schoolsGroupsMode === 'missing') {
      return res.status(404).send('Cannot GET /schools-groups');
    }
    const codes = String(req.query.code || '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    const search = String(req.query.search || '');
    let list = state.schoolGroups;
    if (state.schoolsGroupsMode === 'fixed' && codes.length > 200) {
      return res.status(400).json({ error: 'Too many codes, max 200 per request' });
    }
    if (state.schoolsGroupsMode === 'fixed' && codes.length > 0) {
      list = list.filter((g) => codes.includes(String(g.code)));
    } else if (search) {
      list = list.filter((g) => g.name.toLowerCase().includes(search.toLowerCase()) || g.guid === search || g.code === search.trim());
    }
    const offset = parseInt(req.query.offset, 10) || 0;
    const pageSize = parseInt(req.query.pageSize, 10) || 0;
    const page = pageSize > 0 ? list.slice(offset, offset + pageSize) : list.slice(offset);
    res.json({ data: { length: list.length, left: list.length - offset - page.length, pageSize, offset, schoolGroups: page } });
  });

  app.get('/licenses/personals', (req, res) => {
    const license = state.licenses[req.query.code];
    res.json({ data: { personalLicenses: license ? [license] : [] } });
  });

  let server;
  return {
    state,
    calls,
    guidOf,
    /** @return {Promise<string>} base url */
    start() {
      return new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
      });
    },
    stop() {
      return new Promise((resolve) => {
        if (server.closeAllConnections) {
          server.closeAllConnections();
        }
        server.close(resolve);
      });
    }
  };
}

module.exports = { createMockI2c };
