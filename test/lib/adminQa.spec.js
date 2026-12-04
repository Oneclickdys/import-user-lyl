'use strict';

/*
 * Regression tests for the bugs found in the QA pass of the admin page
 * (login hardening, CSRF, settings validation, school map storage, job
 * history files, startup checks). No real Google or i2c is ever contacted.
 */

const FS = require('fs');
const OS = require('os');
const PATH = require('path');
const { spawnSync } = require('child_process');
const request = require('supertest');
const { createApp } = require('../../lib/app');
const { loadConfig } = require('../../lib/config');
const { createSettingsStore } = require('../../lib/settings');
const { createJobStore } = require('../../lib/jobs');
const { isAllowedProfile } = require('../../lib/googleAuth');
const { SESSION_COOKIE, STATE_COOKIE } = require('../../lib/auth');

const SECRET = 'x'.repeat(40);
const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';
const AUTH = ['sd', 'secret'];

function tmpDir() {
  return FS.mkdtempSync(PATH.join(OS.tmpdir(), 'lyl-qa-'));
}

function stubAxios(delayMs) {
  const calls = [];
  const wait = () => (delayMs ? new Promise((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve());
  return {
    calls,
    async post(url, body, cfg) {
      calls.push(['post', url, body, cfg]);
      await wait();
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

function setup(env, opts) {
  const config = loadConfig(Object.assign({ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret', SESSION_SECRET: SECRET, PUBLIC_URL: 'https://lyl-import.test', ADMIN_TOKEN: 'jwt', BASE_URL: 'https://i2c.test', APP_USERS: 'sd:secret' }, env));
  const profiles = (opts && opts.profiles) || {};
  const google = {
    authUrl: ({ state }) => `https://accounts.google.test/auth?state=${state}`,
    exchangeCode: async ({ code }) => profiles[code]
  };
  const axios = stubAxios(opts && opts.delayMs);
  const logs = [];
  const app = createApp({ config, axios, google, log: (l) => logs.push(l) });
  return { app, axios, config, logs };
}

function cookieHeader(res, name) {
  const found = (res.headers['set-cookie'] || []).find((c) => c.startsWith(name + '=') && !c.startsWith(name + '=;'));
  return found ? found.split(';')[0] : null;
}

async function loginAs(app, code) {
  const start = await request(app).get('/auth/google').expect(302);
  const state = new URL(start.headers.location).searchParams.get('state');
  const cb = await request(app).get(`/auth/google/callback?state=${state}&code=${code}`).set('Cookie', cookieHeader(start, STATE_COOKIE));
  return { cb, session: cookieHeader(cb, SESSION_COOKIE), state, stateCookie: cookieHeader(start, STATE_COOKIE) };
}

describe('Google login hardening', () => {
  const DOMAINS = ['oneclick.es'];

  it('only accepts a strictly verified, single-@ address of the exact domain', () => {
    const ok = { email: 'Ana@OneClick.ES', emailVerified: true, hd: 'ONECLICK.es' };
    expect(isAllowedProfile(ok, DOMAINS)).toEqual({ ok: true });
    const refused = [
      [{ email: 'a@oneclick.es', emailVerified: 'false', hd: 'oneclick.es' }, 'email-not-verified'],
      [{ email: 'a@oneclick.es', emailVerified: 1, hd: 'oneclick.es' }, 'email-not-verified'],
      [{ email: ['a@oneclick.es'], emailVerified: true, hd: 'oneclick.es' }, 'email-not-verified'],
      [null, 'email-not-verified'],
      [undefined, 'email-not-verified'],
      [{ email: 'a@evil.com@oneclick.es', emailVerified: true, hd: 'oneclick.es' }, 'domain-not-allowed'],
      [{ email: 'a@oneclick.es@evil.com', emailVerified: true, hd: 'oneclick.es' }, 'domain-not-allowed'],
      [{ email: 'a@oneclick.es.evil.com', emailVerified: true, hd: 'oneclick.es.evil.com' }, 'domain-not-allowed'],
      [{ email: 'a@eviloneclick.es', emailVerified: true, hd: 'eviloneclick.es' }, 'domain-not-allowed'],
      [{ email: 'a@sub.oneclick.es', emailVerified: true, hd: 'oneclick.es' }, 'domain-not-allowed'],
      [{ email: '@oneclick.es', emailVerified: true, hd: 'oneclick.es' }, 'domain-not-allowed'],
      [{ email: 'a@oneclick.es', emailVerified: true, hd: 'evil.com' }, 'not-workspace-account'],
      [{ email: 'a@oneclick.es', emailVerified: true, hd: ['oneclick.es'] }, 'not-workspace-account'],
      [{ email: 'a@oneclick.es', emailVerified: true }, 'not-workspace-account']
    ];
    refused.forEach(([profile, reason]) => {
      expect([profile, isAllowedProfile(profile, DOMAINS)]).toEqual([profile, { ok: false, reason }]);
    });
  });

  it('refuses malformed profiles from the adapter without crashing the service', async () => {
    const { app } = setup(
      {},
      {
        profiles: {
          arr: { email: ['a@oneclick.es'], emailVerified: true, hd: 'oneclick.es', name: 'A' },
          nul: null,
          objname: { email: 'o@oneclick.es', emailVerified: true, hd: 'oneclick.es', name: { toString: null } }
        }
      }
    );
    for (const code of ['arr', 'nul', 'missing']) {
      const { cb, session } = await loginAs(app, code);
      expect([code, cb.status, cb.headers.location]).toEqual([code, 302, '/login?error=email-not-verified']);
      expect(session).toBeNull();
    }
    // A non-string display name is dropped, not stored in the cookie.
    const odd = await loginAs(app, 'objname');
    expect(odd.cb.headers.location).toBe('/');
    const me = await request(app).get('/api/me').set('Cookie', odd.session).expect(200);
    expect(me.body).toMatchObject({ user: 'o@oneclick.es', name: '' });
  });

  it('rejects missing, mismatched, repeated and replayed-in-browser state', async () => {
    const { app } = setup({}, { profiles: { ok: { email: 'ana@oneclick.es', emailVerified: true, hd: 'oneclick.es', name: 'Ana' } } });
    const start = await request(app).get('/auth/google').expect(302);
    const state = new URL(start.headers.location).searchParams.get('state');
    const stateCookie = cookieHeader(start, STATE_COOKIE);
    const tries = [`/auth/google/callback?code=ok`, `/auth/google/callback?state=other&code=ok`, `/auth/google/callback?state=${state}&state=${state}&code=ok`, `/auth/google/callback?state=${state}`];
    for (const url of tries) {
      const res = await request(app).get(url).set('Cookie', stateCookie).expect(302);
      expect([url, res.headers.location]).toEqual([url, '/login?error=state']);
    }
    // Without the state cookie (another browser, or after it was cleared by a finished login).
    const noCookie = await request(app).get(`/auth/google/callback?state=${state}&code=ok`).expect(302);
    expect(noCookie.headers.location).toBe('/login?error=state');
    const good = await request(app).get(`/auth/google/callback?state=${state}&code=ok`).set('Cookie', stateCookie).expect(302);
    expect(good.headers.location).toBe('/');
    // The successful callback clears the state cookie in the browser.
    expect(good.headers['set-cookie'].some((c) => c.startsWith(`${STATE_COOKIE}=;`))).toBe(true);
  });

  it('accepts "@oneclick.es" in ALLOWED_DOMAINS and trims SESSION_SECRET', () => {
    expect(loadConfig({ ALLOWED_DOMAINS: ' @OneClick.es , otra.com,@ ' }).allowedDomains).toEqual(['oneclick.es', 'otra.com']);
    expect(loadConfig({ SESSION_SECRET: ' '.repeat(40) }).sessionSecret).toBe('');
  });
});

describe('CSRF guard', () => {
  it('refuses writes from other sites and sibling sub-domains, but not scripts or the page itself', async () => {
    const { app } = setup();
    const put = () => request(app).put('/api/settings').auth(...AUTH).send({ concurrency: 2 });
    await put().expect(200); // curl: no Origin, no Sec-Fetch-Site
    await put().set('Sec-Fetch-Site', 'same-origin').set('Origin', 'https://lyl-import.test').expect(200);
    await put().set('Sec-Fetch-Site', 'none').expect(200);
    await put().set('Sec-Fetch-Site', 'cross-site').expect(403);
    await put().set('Sec-Fetch-Site', 'same-site').expect(403);
    // Older browsers without Sec-Fetch-Site still send Origin on cross-origin writes.
    await put().set('Origin', 'https://evil.example').expect(403);
    await put().set('Origin', 'null').expect(403);
    await put().set('Origin', 'https://lyl-import.test.evil.example').expect(403);
    await request(app).post('/api/import').auth(...AUTH).set('Origin', 'https://evil.example').attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,L1,\n'), 'u.csv').expect(403);
    expect((await request(app).get('/api/jobs').auth(...AUTH)).body).toEqual([]);
    // Reads are not affected.
    await request(app).get('/api/settings').auth(...AUTH).set('Sec-Fetch-Site', 'cross-site').expect(200);
  });

  it('accepts the request Host as its own origin when PUBLIC_URL is not set', async () => {
    const { app } = setup({ PUBLIC_URL: '' });
    await request(app).put('/api/settings').auth(...AUTH).set('Host', 'importador.example').set('Origin', 'https://importador.example').send({ concurrency: 2 }).expect(200);
    await request(app).put('/api/settings').auth(...AUTH).set('Host', 'importador.example').set('Origin', 'https://otro.example').send({ concurrency: 2 }).expect(403);
  });
});

describe('settings validation', () => {
  it('rejects coerced values, empty patches and oversized bodies', async () => {
    const { app } = setup();
    const put = (body) => request(app).put('/api/settings').auth(...AUTH).send(body);
    for (const bad of [{ concurrency: true }, { concurrency: [5] }, { concurrency: '0x5' }, { concurrency: '1e1' }, { concurrency: '' }, { concurrency: null }, { concurrency: 2.5 }, { concurrency: 0 }, { concurrency: 11 }, { httpTimeoutSeconds: 4 }, { httpTimeoutSeconds: 601 }, { httpTimeoutSeconds: [30] }, { defaultChangePassword: '1' }, { defaultChangePassword: true }, { baseUrl: 'https://evil.example' }, {}, []]) {
      const res = await put(bad);
      expect([JSON.stringify(bad), res.status]).toEqual([JSON.stringify(bad), 400]);
    }
    // Nothing above changed anything.
    const before = (await request(app).get('/api/settings').auth(...AUTH)).body;
    expect(before.settings).toEqual(before.defaults);
    expect(before.updatedBy).toBeNull();
    // Digit strings are fine (curl users).
    expect((await put({ concurrency: '3', httpTimeoutSeconds: ' 30 ' }).expect(200)).body.settings).toMatchObject({ concurrency: 3, httpTimeoutSeconds: 30 });
    // One invalid field refuses the whole patch.
    await put({ concurrency: 5, httpTimeoutSeconds: 1 }).expect(400);
    expect((await request(app).get('/api/settings').auth(...AUTH)).body.settings.concurrency).toBe(3);

    const big = await request(app).put('/api/settings').auth(...AUTH).set('Content-Type', 'application/json').send('{"concurrency":1' + ' '.repeat(150000) + '}');
    expect(big.status).toBe(413);
  });

  it('uses the configured timeout and concurrency in the next job', async () => {
    const { app, axios } = setup({}, { delayMs: 40 });
    await request(app).put('/api/settings').auth(...AUTH).send({ httpTimeoutSeconds: 7, concurrency: 4 }).expect(200);
    const rows = Array.from({ length: 8 }, (_, i) => `u${i}@x.com,A,B,Estudiante,24FvM8,L${i},`).join('\n');
    const started = Date.now();
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).field('live', '1').attach('file', Buffer.from(HEADER + '\n' + rows + '\n'), 'u.csv').expect(200);
    const elapsed = Date.now() - started;
    expect(res.body.counts).toEqual({ created: 8 });
    expect(axios.calls.length).toBe(16); // create + redeem per row
    expect(axios.calls.every((c) => c[3].timeout === 7000)).toBe(true);
    // 16 calls x 40 ms one by one would take 640 ms; four rows at a time takes about 160 ms.
    expect(elapsed).toBeLessThan(480);
  });

  it('takes the last value when a form field is sent twice', async () => {
    const { app, axios } = setup();
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).field('changePassword', '0').field('changePassword', '1').field('live', '0').field('live', '1').attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,,\n'), 'u.csv').expect(200);
    expect(res.body).toMatchObject({ mode: 'live', changePassword: 1 });
    expect(axios.calls[0][2].users[0].change_password).toBe(1);
  });

  it('ignores invalid values in a damaged settings.json', () => {
    const dir = tmpDir();
    FS.writeFileSync(PATH.join(dir, 'settings.json'), JSON.stringify({ overrides: { concurrency: 9999, httpTimeoutSeconds: 'abc', defaultChangePassword: 0, baseUrl: 'https://evil.example' }, updatedBy: 'x' }));
    const store = createSettingsStore({ config: loadConfig({ DATA_DIR: dir }) });
    expect(store.get()).toEqual({ concurrency: 1, httpTimeoutSeconds: 60, defaultChangePassword: 0, schoolSource: 'map' });
    FS.writeFileSync(PATH.join(dir, 'settings.json'), '{broken');
    expect(createSettingsStore({ config: loadConfig({ DATA_DIR: dir }) }).get()).toEqual({ concurrency: 1, httpTimeoutSeconds: 60, defaultChangePassword: 1, schoolSource: 'map' });
    FS.writeFileSync(PATH.join(dir, 'settings.json'), '[1,2]');
    expect(createSettingsStore({ config: loadConfig({ DATA_DIR: dir }) }).get().concurrency).toBe(1);
  });

  it('changes nothing and explains when the volume cannot be written', async () => {
    const dir = tmpDir();
    const { app, logs } = setup({ DATA_DIR: dir });
    await request(app).put('/api/settings').auth(...AUTH).send({ concurrency: 2 }).expect(200);
    // The volume disappears: the directory becomes a plain file.
    FS.rmSync(dir, { recursive: true });
    FS.writeFileSync(dir, 'x');

    const res = await request(app).put('/api/settings').auth(...AUTH).send({ concurrency: 7 }).expect(500);
    expect(res.body.error).toMatch(/No se pudo guardar en disco/);
    await request(app).post('/api/settings/reset').auth(...AUTH).expect(500);
    const map = await request(app).post('/api/settings/school-map').auth(...AUTH).attach('schoolMap', Buffer.from('code,school_guid\nNEW001,s-new\n'), 'm.csv').expect(500);
    expect(map.body.error).toMatch(/No se pudo guardar en disco/);
    const after = (await request(app).get('/api/settings').auth(...AUTH)).body;
    expect(after.settings.concurrency).toBe(2);
    expect(after.schoolMap.source).toBe('bundled');
    expect(logs.some((l) => l.includes('[settings] error al guardar'))).toBe(true);
    // Jobs still run; only their history file is lost (and logged).
    const job = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,,\n'), 'u.csv').expect(200);
    expect(job.body.counts).toEqual({ 'dry-run': 1 });
    expect(logs.some((l) => l.includes('[jobs] no se pudo guardar'))).toBe(true);
    FS.rmSync(dir);
  });
});

describe('school map storage', () => {
  it('keeps codes with commas and quotes readable after merge, restart and replace', async () => {
    const dir = tmpDir();
    const first = setup({ DATA_DIR: dir });
    const odd = 'code,school_guid\n"A,B",guid1\n"Q""R",guid2\nPLAIN,guid3\n';
    const merged = await request(first.app).post('/api/settings/school-map').auth(...AUTH).attach('schoolMap', Buffer.from(odd), 'm.csv').expect(200);
    expect(merged.body.summary).toMatchObject({ added: 3, changed: 0 });
    const count = merged.body.schoolMap.count;

    // The stored map parses back with the same codes (it used to be written
    // unquoted: `Q"R,guid2` made every later job and upload fail).
    const second = setup({ DATA_DIR: dir });
    const info = (await request(second.app).get('/api/settings').auth(...AUTH)).body;
    expect(info.schoolMap).toMatchObject({ source: 'custom', count });
    const csv = (await request(second.app).get('/api/settings/school-map.csv').auth(...AUTH)).text;
    expect(csv).toContain('"A,B",guid1\n');
    expect(csv).toContain('"Q""R",guid2\n');
    const job = await request(second.app).post('/api/import?wait=1').auth(...AUTH).attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,"Q""R",,\nb@x.com,A,B,Estudiante,PLAIN,,\n'), 'u.csv').expect(200);
    expect(job.body.counts).toEqual({ 'dry-run': 2 });
    const replaced = await request(second.app).post('/api/settings/school-map').auth(...AUTH).field('mode', 'replace').attach('schoolMap', Buffer.from('code,school_guid\nONLY,g\n'), 'm.csv').expect(200);
    expect(replaced.body.summary).toEqual({ count: 1, added: 1, changed: 0, removed: count });
  });

  it('lets a damaged stored map be replaced or reset, and says so on merge', async () => {
    const dir = tmpDir();
    FS.writeFileSync(PATH.join(dir, 'schoolMap.csv'), 'code,school_guid\nQ"R,guid2\n');
    const { app } = setup({ DATA_DIR: dir });
    const job = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', Buffer.from(HEADER + '\na@x.com,A,B,Estudiante,24FvM8,,\n'), 'u.csv').expect(500);
    expect(job.body.error).toMatch(/mapa de colegios configurado/);
    const merge = await request(app).post('/api/settings/school-map').auth(...AUTH).attach('schoolMap', Buffer.from('code,school_guid\nONLY,g\n'), 'm.csv');
    expect(merge.status).toBe(500);
    expect(merge.body.error).toMatch(/Reemplazar el mapa entero/);
    await request(app).post('/api/settings/school-map').auth(...AUTH).field('mode', 'replace').attach('schoolMap', Buffer.from('code,school_guid\nONLY,g\n'), 'm.csv').expect(200);
    expect((await request(app).get('/api/settings').auth(...AUTH)).body.schoolMap).toMatchObject({ source: 'custom', count: 1 });
  });

  it('refuses an unknown mode instead of silently merging', async () => {
    const { app } = setup();
    const res = await request(app).post('/api/settings/school-map').auth(...AUTH).field('mode', 'REPLACE').attach('schoolMap', Buffer.from('code,school_guid\nONLY,g\n'), 'm.csv').expect(400);
    expect(res.body.error).toMatch(/mode/);
    expect((await request(app).get('/api/settings').auth(...AUTH)).body.schoolMap.source).toBe('bundled');
  });
});

describe('job history files', () => {
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  it('ignores damaged or foreign files and never deletes outside the jobs folder', () => {
    const dir = tmpDir();
    const jobsDir = PATH.join(dir, 'jobs');
    FS.mkdirSync(jobsDir);
    const now = new Date().toISOString();
    const write = (name, content) => FS.writeFileSync(PATH.join(jobsDir, name), typeof content === 'string' ? content : JSON.stringify(content));
    write(`${uuid(1)}.json`, '{not json');
    write(`${uuid(2)}.json`, '');
    write(`${uuid(3)}.json`, 'null');
    write(`${uuid(4)}.json`, { id: uuid(4), status: 'done', createdAt: 12345, result: { results: [] } });
    write(`${uuid(5)}.json`, { id: uuid(5), status: 'done', createdAt: 'not a date', result: { results: [] } });
    write(`${uuid(6)}.json`, { id: uuid(6), status: 'done', createdAt: now });
    write(`${uuid(7)}.json`, { id: uuid(7), status: 'weird', createdAt: now });
    // An expired job whose id points elsewhere must not delete that file.
    FS.writeFileSync(PATH.join(dir, 'settings.json'), '{}');
    write(`${uuid(8)}.json`, { id: '../settings', status: 'failed', createdAt: '2000-01-01T00:00:00.000Z' });
    write(`${uuid(9)}.json`, { id: uuid(9), type: 'import', mode: 'dry-run', status: 'done', createdAt: now, result: { results: [], counts: {} } });
    write(`${uuid(10)}.json.tmp`, '{"half');
    write('notes.txt', 'x');

    const logs = [];
    const store = createJobStore({ dataDir: dir, retentionDays: 30, log: (l) => logs.push(l) });
    expect(store.list().map((j) => j.id)).toEqual([uuid(9)]);
    expect(FS.existsSync(PATH.join(dir, 'settings.json'))).toBe(true);
    expect(FS.existsSync(PATH.join(jobsDir, `${uuid(10)}.json.tmp`))).toBe(false);
    expect(logs.filter((l) => l.includes('ignorando')).length).toBe(8);
  });

  it('caps the history at 200 jobs on disk and in memory', async () => {
    const dir = tmpDir();
    const jobsDir = PATH.join(dir, 'jobs');
    FS.mkdirSync(jobsDir);
    for (let i = 1; i <= 205; i++) {
      FS.writeFileSync(PATH.join(jobsDir, `${uuid(i)}.json`), JSON.stringify({ id: uuid(i), type: 'import', mode: 'dry-run', status: 'done', createdAt: new Date(Date.now() - i * 1000).toISOString(), result: { results: [], counts: {} } }));
    }
    const store = createJobStore({ dataDir: dir, retentionDays: 30 });
    expect(store.list().length).toBe(200);
    expect(store.get(uuid(205))).toBeNull();
    expect(store.list()[0].id).toBe(uuid(1));
    await store.start({ type: 'import' }, async () => ({ results: [] })).promise;
    expect(store.list().length).toBe(200);
    expect(FS.readdirSync(jobsDir).length).toBe(200);
  });
});

describe('server.js startup checks', () => {
  const SERVER = PATH.join(__dirname, '..', '..', 'server.js');

  function start(env) {
    // BASE_URL points nowhere; cwd is an empty folder so no .env is picked up.
    return spawnSync(process.execPath, [SERVER], { cwd: tmpDir(), env: Object.assign({ PATH: process.env.PATH, PORT: '0', BASE_URL: 'http://127.0.0.1:9' }, env), encoding: 'utf8', timeout: 1500 });
  }

  const GOOGLE = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs', SESSION_SECRET: 'k'.repeat(32) };

  it('refuses to start with an unusable access configuration', () => {
    const cases = [
      [{}, /No hay ningún acceso configurado/],
      [{ APP_USERS: 'sin-dos-puntos' }, /No hay ningún acceso configurado/],
      [{ GOOGLE_CLIENT_ID: 'cid', APP_USERS: 'a:b' }, /hacen falta GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET/],
      [{ GOOGLE_CLIENT_SECRET: 'cs', APP_USERS: 'a:b' }, /hacen falta GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET/],
      [{ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs' }, /SESSION_SECRET es obligatorio/],
      [Object.assign({}, GOOGLE, { SESSION_SECRET: 'k'.repeat(31) }), /SESSION_SECRET es obligatorio/],
      [Object.assign({}, GOOGLE, { SESSION_SECRET: ' '.repeat(40) }), /SESSION_SECRET es obligatorio/],
      [Object.assign({}, GOOGLE, { ALLOWED_DOMAINS: ' , ' }), /ALLOWED_DOMAINS está vacío/],
      [Object.assign({}, GOOGLE, { ALLOWED_DOMAINS: '*.oneclick.es' }), /dominios no válidos/]
    ];
    cases.forEach(([env, pattern]) => {
      const res = start(env);
      expect([JSON.stringify(env), res.status]).toEqual([JSON.stringify(env), 1]);
      expect(res.stderr).toMatch(pattern);
      expect(res.stdout).toBe('');
    });
  });

  it('starts with Google, and falls back to memory when DATA_DIR cannot be written', () => {
    const ok = start(Object.assign({}, GOOGLE, { ALLOWED_DOMAINS: '@oneclick.es', ADMIN_TOKEN: 't' }));
    expect(ok.stdout).toMatch(/escuchando en :0 .*acceso: Google \(oneclick\.es\)/);

    const file = PATH.join(tmpDir(), 'not-a-dir');
    FS.writeFileSync(file, 'x');
    const res = start({ APP_USERS: 'a:b', ADMIN_TOKEN: 't', DATA_DIR: PATH.join(file, 'data') });
    expect(res.stderr).toMatch(/no se puede escribir en DATA_DIR/);
    expect(res.stdout).toMatch(/escuchando/);
    // No secrets in the startup output.
    expect(ok.stdout + ok.stderr).not.toMatch(/kkkkkkkk|\bcs\b/);
  });
});
