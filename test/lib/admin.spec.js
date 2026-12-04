const FS = require('fs');
const OS = require('os');
const PATH = require('path');
const request = require('supertest');
const { createApp } = require('../../lib/app');
const { loadConfig } = require('../../lib/config');
const SESSION = require('../../lib/session');
const { isAllowedProfile } = require('../../lib/googleAuth');
const { SESSION_COOKIE, STATE_COOKIE } = require('../../lib/auth');

const SECRET = 'x'.repeat(40);
const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';

function fakeGoogle(profile) {
  const calls = [];
  return {
    calls,
    authUrl({ redirectUri, state, hd }) {
      calls.push(['authUrl', redirectUri, state, hd]);
      return `https://accounts.google.test/auth?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}&hd=${hd}`;
    },
    async exchangeCode({ code, redirectUri }) {
      calls.push(['exchange', code, redirectUri]);
      if (code === 'boom') {
        throw new Error('invalid_grant');
      }
      return typeof profile === 'function' ? profile(code) : profile;
    }
  };
}

function stubAxios() {
  const calls = [];
  return {
    calls,
    async post(url, body, cfg) {
      calls.push(['post', url, body, cfg]);
      if (url.includes('/front/school-admin/')) {
        return { data: { data: [{ guid: 'g-' + body.users[0].email }] } };
      }
      return { data: { data: {} } };
    },
    async get(url, cfg) {
      calls.push(['get', url, cfg]);
      return { data: { data: null } };
    }
  };
}

function tmpDir() {
  return FS.mkdtempSync(PATH.join(OS.tmpdir(), 'lyl-admin-'));
}

function setup(env, opts) {
  const config = loadConfig(
    Object.assign(
      { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret', SESSION_SECRET: SECRET, PUBLIC_URL: 'https://lyl-import.test', ADMIN_TOKEN: 'jwt', BASE_URL: 'https://i2c.test' },
      env
    )
  );
  const google = fakeGoogle((opts && opts.profile) || { email: 'ana@oneclick.es', emailVerified: true, hd: 'oneclick.es', name: 'Ana' });
  const axios = stubAxios();
  const logs = [];
  const app = createApp({ config, axios, google, log: (l) => logs.push(l) });
  return { app, google, axios, config, logs };
}

function cookieHeader(res, name) {
  const all = res.headers['set-cookie'] || [];
  const found = all.find((c) => c.startsWith(name + '='));
  return found ? found.split(';')[0] : null;
}

async function login(app) {
  const start = await request(app).get('/auth/google').expect(302);
  const state = new URL(start.headers.location).searchParams.get('state');
  const stateCookie = cookieHeader(start, STATE_COOKIE);
  const cb = await request(app).get(`/auth/google/callback?state=${state}&code=ok`).set('Cookie', stateCookie);
  return { cb, session: cookieHeader(cb, SESSION_COOKIE) };
}

describe('session tokens', () => {
  it('signs, verifies and expires', () => {
    const t = SESSION.sign({ a: 1 }, SECRET, 60, 1000000);
    expect(SESSION.verify(t, SECRET, 1000000)).toMatchObject({ a: 1 });
    expect(SESSION.verify(t, SECRET, 1000000 + 61000)).toBeNull();
    expect(SESSION.verify(t, 'y'.repeat(40), 1000000)).toBeNull();
    expect(SESSION.verify(t.slice(0, -2) + 'aa', SECRET, 1000000)).toBeNull();
    expect(SESSION.verify('garbage', SECRET)).toBeNull();
    expect(SESSION.verify(undefined, SECRET)).toBeNull();
  });
});

describe('isAllowedProfile', () => {
  const D = ['oneclick.es'];
  it('accepts verified Workspace accounts of the domain only', () => {
    expect(isAllowedProfile({ email: 'Ana@OneClick.es', emailVerified: true, hd: 'oneclick.es' }, D)).toEqual({ ok: true });
    expect(isAllowedProfile({ email: 'ana@gmail.com', emailVerified: true, hd: '' }, D).reason).toBe('domain-not-allowed');
    expect(isAllowedProfile({ email: 'ana@oneclick.es', emailVerified: true, hd: '' }, D).reason).toBe('not-workspace-account');
    expect(isAllowedProfile({ email: 'ana@oneclick.es', emailVerified: false, hd: 'oneclick.es' }, D).reason).toBe('email-not-verified');
    expect(isAllowedProfile({ email: 'ana@evil-oneclick.es', emailVerified: true, hd: 'evil-oneclick.es' }, D).reason).toBe('domain-not-allowed');
    expect(isAllowedProfile({ email: 'ana@sub.oneclick.es', emailVerified: true, hd: 'sub.oneclick.es' }, D).reason).toBe('domain-not-allowed');
  });
});

describe('Google login', () => {
  it('sends browsers to /login and API calls get 401 without a Basic prompt', async () => {
    const { app } = setup();
    const page = await request(app).get('/').set('Accept', 'text/html').expect(302);
    expect(page.headers.location).toBe('/login');
    const api = await request(app).get('/api/jobs').expect(401);
    expect(api.headers['www-authenticate']).toBeUndefined();
    expect(api.body.login).toBe('/login');
    await request(app).get('/login').expect(200).expect('Content-Type', /html/);
    await request(app).get('/health').expect(200);
  });

  it('runs the OAuth round trip and opens a session', async () => {
    const { app, google, logs } = setup();
    const start = await request(app).get('/auth/google').expect(302);
    expect(start.headers.location).toMatch(/^https:\/\/accounts\.google\.test\/auth/);
    expect(google.calls[0][1]).toBe('https://lyl-import.test/auth/google/callback');
    expect(google.calls[0][3]).toBe('oneclick.es');
    const stateCookie = cookieHeader(start, STATE_COOKIE);
    expect(start.headers['set-cookie'].join(';')).toMatch(/HttpOnly/);
    expect(start.headers['set-cookie'].join(';')).toMatch(/SameSite=Lax/);

    const { cb, session } = await login(app);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/');
    expect(session).toBeTruthy();
    expect(stateCookie).toBeTruthy();
    expect(logs.some((l) => l.includes('[auth] login ana@oneclick.es'))).toBe(true);

    const me = await request(app).get('/api/me').set('Cookie', session).expect(200);
    expect(me.body).toMatchObject({ user: 'ana@oneclick.es', name: 'Ana', method: 'google', google: true });
    await request(app).get('/').set('Cookie', session).set('Accept', 'text/html').expect(200);
    // Already logged in: /login goes home.
    await request(app).get('/login').set('Cookie', session).expect(302);
  });

  it('marks cookies Secure behind Railway\'s HTTPS proxy', async () => {
    const { app } = setup();
    const res = await request(app).get('/auth/google').set('X-Forwarded-Proto', 'https').expect(302);
    expect(res.headers['set-cookie'].join(';')).toMatch(/Secure/);
  });

  it('rejects other domains, personal accounts and bad state', async () => {
    for (const [profile, reason] of [
      [{ email: 'x@gmail.com', emailVerified: true, hd: '' }, 'domain-not-allowed'],
      [{ email: 'x@oneclick.es', emailVerified: true, hd: '' }, 'not-workspace-account'],
      [{ email: 'x@oneclick.es', emailVerified: false, hd: 'oneclick.es' }, 'email-not-verified']
    ]) {
      const { app } = setup({}, { profile });
      const { cb, session } = await login(app);
      expect(cb.headers.location).toBe(`/login?error=${reason}`);
      expect(session).toBeNull();
    }

    const { app } = setup();
    const start = await request(app).get('/auth/google');
    const stateCookie = cookieHeader(start, STATE_COOKIE);
    // Wrong state, missing cookie, Google error, failing code exchange.
    expect((await request(app).get('/auth/google/callback?state=nope&code=ok').set('Cookie', stateCookie)).headers.location).toBe('/login?error=state');
    expect((await request(app).get('/auth/google/callback?state=x&code=ok')).headers.location).toBe('/login?error=state');
    expect((await request(app).get('/auth/google/callback?error=access_denied')).headers.location).toBe('/login?error=cancelled');
    const state = new URL(start.headers.location).searchParams.get('state');
    expect((await request(app).get(`/auth/google/callback?state=${state}&code=boom`).set('Cookie', stateCookie)).headers.location).toBe('/login?error=google');
  });

  it('does not accept forged, expired or other-domain sessions', async () => {
    const { app } = setup();
    const forged = SESSION.sign({ kind: 'session', email: 'ana@oneclick.es' }, 'z'.repeat(40), 3600);
    await request(app).get('/api/me').set('Cookie', `${SESSION_COOKIE}=${forged}`).expect(401);
    const expired = SESSION.sign({ kind: 'session', email: 'ana@oneclick.es' }, SECRET, 1, Date.now() - 5000);
    await request(app).get('/api/me').set('Cookie', `${SESSION_COOKIE}=${expired}`).expect(401);
    const other = SESSION.sign({ kind: 'session', email: 'ana@gmail.com' }, SECRET, 3600);
    await request(app).get('/api/me').set('Cookie', `${SESSION_COOKIE}=${other}`).expect(401);
    // A state token cannot be used as a session.
    const state = SESSION.sign({ kind: 'state', state: 'abc', email: 'ana@oneclick.es' }, SECRET, 3600);
    await request(app).get('/api/me').set('Cookie', `${SESSION_COOKIE}=${state}`).expect(401);
  });

  it('logs out', async () => {
    const { app } = setup();
    const { session } = await login(app);
    const out = await request(app).post('/logout').set('Cookie', session).set('Accept', 'application/json').expect(200);
    expect(out.body).toEqual({ ok: true, login: '/login' });
    expect(out.headers['set-cookie'].join(';')).toMatch(new RegExp(`${SESSION_COOKIE}=;`));
  });

  it('keeps APP_USERS Basic auth working for scripts next to Google', async () => {
    const { app } = setup({ APP_USERS: 'sd:secret' });
    const me = await request(app).get('/api/me').auth('sd', 'secret').expect(200);
    expect(me.body).toMatchObject({ user: 'sd', method: 'basic' });
    await request(app).get('/api/me').auth('sd', 'nope').expect(401);
  });

  it('records the Google user on the jobs it launches', async () => {
    const { app } = setup();
    const { session } = await login(app);
    const res = await request(app)
      .post('/api/import?wait=1')
      .set('Cookie', session)
      .attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,L1,pw\n'), 'u.csv')
      .expect(200);
    expect(res.body.user).toBe('ana@oneclick.es');
  });
});

describe('multiple CSV files', () => {
  it('processes several files as one batch, tags rows and dedupes across files', async () => {
    const { app } = setup({ APP_USERS: 'sd:secret' });
    const res = await request(app)
      .post('/api/import?wait=1')
      .auth('sd', 'secret')
      .field('live', '1')
      .attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,L1,pw\n'), 'colegio-a.csv')
      .attach('file', Buffer.from(HEADER + '\nb@x.com,B,C,Estudiante,24FvM8,L2,pw\nA@x.com,Dup,C,Estudiante,24FvM8,L3,pw\n'), 'colegio-b.csv')
      .expect(200);
    expect(res.body.fileName).toBe('colegio-a.csv, colegio-b.csv');
    expect(res.body.files).toEqual([{ name: 'colegio-a.csv', rows: 1 }, { name: 'colegio-b.csv', rows: 2 }]);
    expect(res.body.counts).toEqual({ created: 2, 'skipped-duplicate': 1 });
    const byEmail = Object.fromEntries(res.body.results.map((r) => [r.email, r]));
    expect(byEmail['a@x.com'].file).toBe('colegio-a.csv');
    expect(byEmail['b@x.com'].file).toBe('colegio-b.csv');
    expect(byEmail['A@x.com']).toMatchObject({ file: 'colegio-b.csv', status: 'skipped-duplicate' });

    const report = await request(app).get(res.body.links.report).auth('sd', 'secret').expect(200);
    expect(report.text).toContain('file,email,name,status,detail');
    expect(report.text).toContain('colegio-a.csv,a@x.com,A,created,');
    const dups = await request(app).get(res.body.links.duplicates).auth('sd', 'secret').expect(200);
    expect(dups.text).toContain('file,email,name,detail');
  });

  it('keeps the single-file report format of the original', async () => {
    const { app } = setup({ APP_USERS: 'sd:secret' });
    const res = await request(app).post('/api/import?wait=1').auth('sd', 'secret').attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,L1,pw\n'), 'u.csv').expect(200);
    expect(res.body.results[0].file).toBeUndefined();
    const report = await request(app).get(res.body.links.report).auth('sd', 'secret').expect(200);
    expect(report.text.replace(/^﻿/, '').split('\n')[0]).toBe('email,name,status,detail');
  });

  it('names the bad file in errors and starts nothing', async () => {
    const { app } = setup({ APP_USERS: 'sd:secret' });
    const res = await request(app)
      .post('/api/import')
      .auth('sd', 'secret')
      .attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,L1,pw\n'), 'bien.csv')
      .attach('file', Buffer.from(HEADER + '\n'), 'vacio.csv')
      .expect(400);
    expect(res.body.error).toMatch(/"vacio.csv" no tiene filas/);
    expect((await request(app).get('/api/jobs').auth('sd', 'secret')).body).toEqual([]);
  });
});

describe('settings', () => {
  it('reads, validates, updates and resets settings and applies them to jobs', async () => {
    const { app, axios } = setup({ APP_USERS: 'sd:secret', IMPORT_CONCURRENCY: '2' });
    const s = await request(app).get('/api/settings').auth('sd', 'secret').expect(200);
    expect(s.body.settings).toEqual({ concurrency: 2, defaultChangePassword: 1, httpTimeoutSeconds: 60, schoolSource: 'map' });
    expect(s.body.persistent).toBe(false);
    expect(s.body.readonly).toMatchObject({ baseUrl: 'https://i2c.test', google: true, allowedDomains: ['oneclick.es'], adminConfigured: true });
    expect(JSON.stringify(s.body)).not.toContain('jwt');
    expect(JSON.stringify(s.body)).not.toContain('csecret');

    const bad = await request(app).put('/api/settings').auth('sd', 'secret').send({ concurrency: 50, baseUrl: 'https://evil' }).expect(400);
    expect(bad.body.error).toMatch(/concurrency/);
    expect(bad.body.error).toMatch(/baseUrl/);
    await request(app).put('/api/settings').auth('sd', 'secret').set('Content-Type', 'application/json').send('{bad').expect(400);

    const ok = await request(app).put('/api/settings').auth('sd', 'secret').send({ concurrency: 4, httpTimeoutSeconds: 30, defaultChangePassword: 0 }).expect(200);
    expect(ok.body.settings).toEqual({ concurrency: 4, defaultChangePassword: 0, httpTimeoutSeconds: 30, schoolSource: 'map' });
    expect(ok.body.updatedBy).toBe('sd');

    const job = await request(app).post('/api/import?wait=1').auth('sd', 'secret').field('live', '1').attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,L1,pw\n'), 'u.csv').expect(200);
    expect(job.body.changePassword).toBe(0);
    const batch = axios.calls.find((c) => c[1].includes('/front/school-admin/'));
    expect(batch[2].users[0].change_password).toBe(0);
    expect(batch[3].timeout).toBe(30000);

    const reset = await request(app).post('/api/settings/reset').auth('sd', 'secret').expect(200);
    expect(reset.body.settings).toEqual({ concurrency: 2, defaultChangePassword: 1, httpTimeoutSeconds: 60, schoolSource: 'map' });
  });

  it('merges, replaces, downloads and resets the school map', async () => {
    const { app } = setup({ APP_USERS: 'sd:secret' });
    const before = (await request(app).get('/api/settings').auth('sd', 'secret')).body.schoolMap;
    expect(before.source).toBe('bundled');
    expect(before.count).toBeGreaterThan(2000);

    const merged = await request(app)
      .post('/api/settings/school-map')
      .auth('sd', 'secret')
      .field('mode', 'merge')
      .attach('schoolMap', Buffer.from('code;school_guid\nNEW001;school-new\n24FvM8;changed-guid\n'), 'm.csv')
      .expect(200);
    expect(merged.body.summary).toMatchObject({ added: 1, changed: 1, count: before.count + 1 });
    expect(merged.body.schoolMap).toMatchObject({ source: 'custom', updatedBy: 'sd', mode: 'merge' });

    // The new code is used by the next job.
    const job = await request(app).post('/api/import?wait=1').auth('sd', 'secret').attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,NEW001,L1,pw\n'), 'u.csv').expect(200);
    expect(job.body.results[0].detail).toContain('school(school-new)');

    const csv = await request(app).get('/api/settings/school-map.csv').auth('sd', 'secret').expect(200);
    expect(csv.text).toContain('NEW001,school-new');
    expect(csv.text).toContain('24FvM8,changed-guid');

    const replaced = await request(app).post('/api/settings/school-map').auth('sd', 'secret').field('mode', 'replace').attach('schoolMap', Buffer.from('code,school_guid\nONLY,s1\n'), 'm.csv').expect(200);
    expect(replaced.body.summary).toMatchObject({ count: 1, added: 1, removed: before.count + 1 });

    await request(app).post('/api/settings/school-map').auth('sd', 'secret').attach('schoolMap', Buffer.from('code\nx\n'), 'm.csv').expect(400);
    await request(app).post('/api/settings/school-map').auth('sd', 'secret').expect(400);

    const reset = await request(app).post('/api/settings/school-map/reset').auth('sd', 'secret').expect(200);
    expect(reset.body.schoolMap).toMatchObject({ source: 'bundled', count: before.count });
  });

  it('refuses setting changes while a job runs', async () => {
    const config = loadConfig({ APP_USERS: 'sd:secret', ADMIN_TOKEN: 't' });
    let release;
    const gate = new Promise((r) => (release = r));
    const app = createApp({ config, axios: { post: async () => { await gate; return { data: { data: [{ guid: 'g' }] } }; } }, log: () => {} });
    await request(app).post('/api/import').auth('sd', 'secret').field('live', '1').attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,L1,pw\n'), 'u.csv').expect(202);
    await request(app).put('/api/settings').auth('sd', 'secret').send({ concurrency: 3 }).expect(409);
    await request(app).post('/api/settings/school-map').auth('sd', 'secret').attach('schoolMap', Buffer.from('code,school_guid\nA,b\n'), 'm.csv').expect(409);
    release();
  });
});

describe('persistence (DATA_DIR)', () => {
  it('keeps settings, school map and job history across restarts and marks cut-off jobs', async () => {
    const dir = tmpDir();
    const first = setup({ APP_USERS: 'sd:secret', DATA_DIR: dir });
    await request(first.app).put('/api/settings').auth('sd', 'secret').send({ concurrency: 3 }).expect(200);
    await request(first.app).post('/api/settings/school-map').auth('sd', 'secret').field('mode', 'merge').attach('schoolMap', Buffer.from('code,school_guid\nNEW001,s-new\n'), 'm.csv').expect(200);
    const done = await request(first.app).post('/api/import?wait=1').auth('sd', 'secret').attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,NEW001,L1,pw\n'), 'u.csv').expect(200);

    // Simulate a job cut off by a restart.
    const cutId = '00000000-0000-4000-8000-000000000001';
    FS.writeFileSync(PATH.join(dir, 'jobs', `${cutId}.json`), JSON.stringify({ id: cutId, type: 'import', mode: 'live', status: 'running', createdAt: new Date().toISOString(), user: 'sd', fileName: 'x.csv' }));
    // And one older than the retention period.
    const oldId = '00000000-0000-4000-8000-000000000002';
    FS.writeFileSync(PATH.join(dir, 'jobs', `${oldId}.json`), JSON.stringify({ id: oldId, status: 'done', createdAt: '2020-01-01T00:00:00.000Z' }));

    const second = setup({ APP_USERS: 'sd:secret', DATA_DIR: dir });
    const s = (await request(second.app).get('/api/settings').auth('sd', 'secret')).body;
    expect(s.persistent).toBe(true);
    expect(s.settings.concurrency).toBe(3);
    expect(s.schoolMap.source).toBe('custom');

    const jobs = (await request(second.app).get('/api/jobs').auth('sd', 'secret')).body;
    expect(jobs.map((j) => j.id).sort()).toEqual([cutId, done.body.id].sort());
    const cut = jobs.find((j) => j.id === cutId);
    expect(cut).toMatchObject({ status: 'failed', interrupted: true });
    expect(cut.error).toMatch(/Interrumpida/);
    expect(FS.existsSync(PATH.join(dir, 'jobs', `${oldId}.json`))).toBe(false);

    const report = await request(second.app).get(`/api/jobs/${done.body.id}/report.csv`).auth('sd', 'secret').expect(200);
    expect(report.text).toContain('a@x.com,A,dry-run,');
  });
});

describe('review follow-ups', () => {
  it('accepts a secondary allowed domain whose hd is the primary one', () => {
    const D = ['oneclick.es', 'oneclick.com'];
    expect(isAllowedProfile({ email: 'a@oneclick.com', emailVerified: true, hd: 'oneclick.es' }, D)).toEqual({ ok: true });
    expect(isAllowedProfile({ email: 'a@oneclick.com', emailVerified: true, hd: 'other.es' }, D).reason).toBe('not-workspace-account');
  });

  it('builds the Google callback from the request host when PUBLIC_URL is unset', async () => {
    const { app, google } = setup({ PUBLIC_URL: '', RAILWAY_PUBLIC_DOMAIN: 'foo.up.railway.app' });
    await request(app).get('/auth/google').set('Host', 'importador.oneclick.es').set('X-Forwarded-Proto', 'https').expect(302);
    expect(google.calls[0][1]).toBe('https://importador.oneclick.es/auth/google/callback');
  });

  it('omits the hd hint with several domains', () => {
    const { createGoogleAuth } = require('../../lib/googleAuth');
    const g = createGoogleAuth({ clientId: 'cid', clientSecret: 's' });
    expect(g.authUrl({ redirectUri: 'https://x/cb', state: 's' })).not.toMatch(/[?&]hd=/);
    expect(g.authUrl({ redirectUri: 'https://x/cb', state: 's', hd: 'oneclick.es' })).toMatch(/hd=oneclick\.es/);
  });

  it('suffixes repeated file names', async () => {
    const { app } = setup({ APP_USERS: 'sd:secret' });
    const res = await request(app)
      .post('/api/import?wait=1')
      .auth('sd', 'secret')
      .attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,L1,pw\n'), 'a.csv')
      .attach('file', Buffer.from(HEADER + '\nb@x.com,A,B,Estudiante,24FvM8,L1,pw\n'), 'a.csv')
      .expect(200);
    expect(res.body.fileName).toBe('a.csv, a.csv (2)');
    expect(res.body.results.map((r) => r.file)).toEqual(['a.csv', 'a.csv (2)']);
  });

  it('rolls the school map back when settings.json cannot be written', async () => {
    const dir = tmpDir();
    const { app } = setup({ APP_USERS: 'sd:secret', DATA_DIR: dir });
    const before = (await request(app).get('/api/settings').auth('sd', 'secret')).body.schoolMap.count;
    // Make settings.json a directory so writing it fails.
    FS.mkdirSync(PATH.join(dir, 'settings.json'));
    const res = await request(app).post('/api/settings/school-map').auth('sd', 'secret').field('mode', 'replace').attach('schoolMap', Buffer.from('code,school_guid\nONLY,s1\n'), 'm.csv');
    expect(res.status).toBe(500);
    const after = (await request(app).get('/api/settings').auth('sd', 'secret')).body.schoolMap;
    expect(after).toMatchObject({ source: 'bundled', count: before });
    expect(FS.existsSync(PATH.join(dir, 'schoolMap.csv'))).toBe(false);
  });
});
