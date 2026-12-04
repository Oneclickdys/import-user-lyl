'use strict';

/*
 * QA pass of the "school of each group from i2c" feature (commit 3feb23b).
 * Only in-process servers on 127.0.0.1 are contacted. Tests that started as
 * bug reports keep a "Was a bug:" comment.
 */

const FS = require('fs');
const OS = require('os');
const PATH = require('path');
const AXIOS = require('axios');
const EXPRESS = require('express');
const request = require('supertest');
const HTTP_LIB = require('../../lib/librosylibrosHttp');
const SCHOOL_LOOKUP = require('../../lib/schoolLookup');
const { createApp } = require('../../lib/app');
const { loadConfig } = require('../../lib/config');
const { createSettingsStore } = require('../../lib/settings');
const { createMockI2c } = require('../helpers/mockI2c');

const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';
const AUTH = ['sd', 'secret'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const GROUPS = [
  { guid: 'g1', school_guid: 'SCHOOL-1', school_name: 'Colegio Uno', name: '1º ESO A', code: 'AAA111' },
  { guid: 'g2', school_guid: 'SCHOOL-1', school_name: 'Colegio Uno', name: '1º ESO B', code: 'BBB222' },
  { guid: 'g3', school_guid: 'SCHOOL-2', school_name: 'Colegio Dos', name: '2º ESO A', code: 'CCC333' },
  { guid: 'g4', school_guid: 'SCHOOL-1', school_name: 'Colegio Uno', name: 'Dup 1', code: 'DUP444' },
  { guid: 'g5', school_guid: 'SCHOOL-2', school_name: 'Colegio Dos', name: 'Dup 2', code: 'DUP444' }
];

function csv(lines) {
  return Buffer.from([HEADER].concat(lines).join('\n'));
}

function makeApp(baseUrl, env) {
  const config = loadConfig(Object.assign({ APP_USERS: 'sd:secret', ADMIN_EMAIL: 'admin@mock', ADMIN_PASSWORD: 'good', BASE_URL: baseUrl }, env));
  return createApp({ config, axios: AXIOS.create({ timeout: config.httpTimeoutMs, proxy: false }), log: () => {} });
}

const codeOf = (call) => new URL('http://x' + call.url).searchParams.get('code');
// Codes of a GET /schools-groups request (`code=A,B,C`).
const codesOf = (req) => String(req.query.code || '').split(',').filter(Boolean);
const lookups = (calls) => calls.filter((c) => c.url.startsWith('/schools-groups'));
const writes = (calls) => calls.filter((c) => c.method !== 'GET' && c.url !== '/login');
const byEmail = (res) => Object.fromEntries(res.body.results.map((r) => [r.email, r]));

/**
 * Tiny i2c stand-in whose GET /schools-groups is whatever the test says.
 * Every other route (writes included) is recorded and answered with 500.
 */
function createRawI2c(handler) {
  const app = EXPRESS();
  app.use(EXPRESS.json());
  const calls = [];
  const stats = { inFlight: 0, maxInFlight: 0 };
  app.use((req, res, next) => {
    calls.push({ method: req.method, url: req.originalUrl, authorization: req.headers.authorization });
    next();
  });
  app.post('/login', (req, res) => res.json({ data: { token: 'JWT-ADMIN' } }));
  app.get('/schools-groups', async (req, res) => {
    stats.inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try {
      await handler(req, res);
    } finally {
      stats.inFlight--;
    }
  });
  app.use((req, res) => res.status(500).json({ message: 'unexpected call' }));
  let server;
  return {
    calls,
    stats,
    start: () => new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    }),
    stop: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    })
  };
}

const page = (groups) => ({ data: { length: groups.length, left: 0, pageSize: 500, offset: 0, schoolGroups: groups } });

describe('i2c school lookup against mockI2c', () => {
  let mock;
  let baseUrl;

  beforeEach(async () => {
    mock = createMockI2c();
    mock.state.schoolGroups = GROUPS.slice();
    baseUrl = await mock.start();
  });
  afterEach(() => mock.stop());

  it('asks once, in one request, for the distinct codes of all the files of a job, valid rows only', async () => {
    const a = csv(['a1@x.com,A,B,Estudiante,AAA111,L1,pw', 'a2@x.com,A,B,Estudiante,"AAA111, BBB222",L2,pw', 'bad@x.com,A,B,Conserje,ZZZ000,L3,pw']);
    const b = csv(['b1@x.com,A,B,Estudiante,BBB222,L4,pw', 'b2@x.com,A,B,Profesor,CCC333,L5,pw', ',A,B,Estudiante,YYY000,L6,pw']);
    const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).attach('file', a, 'a.csv').attach('file', b, 'b.csv').expect(200);
    expect(lookups(mock.calls).map(codeOf)).toEqual(['AAA111,BBB222,CCC333']);
    expect(res.body.schoolLookup).toMatchObject({ codes: 3, requests: 1, found: 3, notFound: 0, ambiguous: 0, invalid: 0, cancelled: false });
    expect(res.body.results.find((r) => r.email === 'b2@x.com')).toMatchObject({ file: 'b.csv' });
    // Raw Authorization header (no Bearer) and the documented query.
    const first = lookups(mock.calls)[0];
    expect(first.authorization).toBe('JWT-ADMIN');
    const q = new URL('http://x' + first.url).searchParams;
    expect([q.get('search'), q.get('pageSize'), q.get('offset')]).toEqual([null, '500', '0']);
  });

  it('never sends codes outside the allowed pattern and notes them invalid-group-code', async () => {
    const long = 'A'.repeat(65);
    const rows = ["q1@x.com,A,B,Estudiante,x' OR '1'='1,L1,pw", 'q2@x.com,A,B,Estudiante,AAA 111,L2,pw', `q3@x.com,A,B,Estudiante,${long},L3,pw`, 'q4@x.com,A,B,Estudiante,AÑO1,L4,pw', 'q5@x.com,A,B,Estudiante,AAA%,L5,pw', 'ok@x.com,A,B,Estudiante,AAA111,L6,pw'];
    const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).field('live', '1').attach('file', csv(rows), 'u.csv').expect(200);
    expect(lookups(mock.calls).map(codeOf)).toEqual(['AAA111']);
    const by = byEmail(res);
    ['q1@x.com', 'q2@x.com', 'q3@x.com', 'q4@x.com', 'q5@x.com'].forEach((email) => {
      expect(by[email].status).toBe('school-not-mapped');
      expect(by[email].detail).toContain('invalid-group-code');
    });
    expect(by['ok@x.com'].status).toBe('created');
    expect(res.body.schoolLookup).toMatchObject({ codes: 6, invalid: 5, found: 1 });
    expect(writes(mock.calls).every((c) => c.url.startsWith('/front/school-admin/SCHOOL-1/') || c.url.includes('/redeem'))).toBe(true);
  });

  // Changed after review: with i2c every code of a row must resolve, to one
  // school (postBatch links by code without checking the school).
  it('a user with several codes is imported only if every code resolves to the same school', async () => {
    const rows = [
      'm1@x.com,A,B,Estudiante,"NOPE00, CCC333, AAA111",L1,pw',
      'm2@x.com,A,B,Estudiante,"NOPE00, DUP444",L2,pw',
      'm3@x.com,A,B,Estudiante,"AAA111, CCC333",L3,pw',
      'm4@x.com,A,B,Estudiante,"AAA111, BBB222",L4,pw'
    ];
    const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).field('live', '1').attach('file', csv(rows), 'u.csv').expect(200);
    const by = byEmail(res);
    expect(by['m1@x.com']).toMatchObject({ status: 'school-not-mapped', detail: 'no-school-for-group(NOPE00: group-code-not-found-in-i2c)' });
    expect(by['m2@x.com'].detail).toBe('no-school-for-group(NOPE00: group-code-not-found-in-i2c; DUP444: group-code-in-several-schools(SCHOOL-1|SCHOOL-2))');
    expect(by['m3@x.com']).toMatchObject({ status: 'school-not-mapped', detail: 'groups-in-several-schools(AAA111: SCHOOL-1; CCC333: SCHOOL-2)' });
    expect(by['m4@x.com'].status).toBe('created');
    expect(writes(mock.calls).filter((c) => c.url.includes('/users') && !c.url.includes('/redeem')).map((c) => c.url)).toEqual(['/front/school-admin/SCHOOL-1/users']);
  });

  it('matches the code exactly: a CSV code in lower case against AAA111 in i2c is group-code-not-found-in-i2c', async () => {
    const rows = ['c@x.com,A,B,Estudiante,aaa111,L1,pw', 'd@x.com,A,B,Estudiante,AAA111,L2,pw', 'e@x.com,A,B,Estudiante,  AAA111  ,L3,pw'];
    const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).attach('file', csv(rows), 'u.csv').expect(200);
    const by = byEmail(res);
    expect(by['c@x.com']).toMatchObject({ status: 'school-not-mapped', detail: 'no-school-for-group(aaa111: group-code-not-found-in-i2c)' });
    expect(by['d@x.com'].detail).toContain('SCHOOL-1');
    // Surrounding spaces in the CSV are still ignored.
    expect(by['e@x.com'].detail).toContain('SCHOOL-1');
    // aaa111 and AAA111 are two codes, asked as such.
    expect(lookups(mock.calls).map(codeOf)).toEqual(['aaa111,AAA111']);
    expect(res.body.schoolLookup).toMatchObject({ codes: 2, found: 1, notFound: 1, ambiguous: 0 });
  });

  it('dry-run only does GETs (plus the admin login)', async () => {
    const rows = ['a@x.com,A,B,Estudiante,AAA111,L1,pw', 'c@x.com,A,B,Profesor,CCC333,L2,pw', 'n@x.com,A,B,Estudiante,NOPE00,L3,pw'];
    const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).attach('file', csv(rows), 'u.csv').expect(200);
    expect(res.body.mode).toBe('dry-run');
    expect(writes(mock.calls)).toEqual([]);
    expect(Object.keys(mock.state.users)).toEqual([]);
  });

  it('verify fails as a job (no rows) when /schools-groups is broken', async () => {
    mock.state.schoolsGroupsMode = 'broken';
    const res = await request(makeApp(baseUrl)).post('/api/verify?wait=1').auth(...AUTH).attach('file', csv(['a@x.com,A,B,Estudiante,AAA111,L1,pw']), 'u.csv').expect(502);
    expect(res.body.status).toBe('failed');
    expect(res.body.error).toMatch(/No se pudo consultar en i2c el colegio del grupo AAA111/);
    expect(res.body.error).toMatch(/No se ha procesado ninguna fila/);
    expect(res.body.results).toBeUndefined();
    expect(lookups(mock.calls)).toHaveLength(1);
    expect(mock.calls.filter((c) => c.method === 'GET' && !c.url.startsWith('/schools-groups'))).toEqual([]);
  });

  it('pages an answer with groups nobody asked for (i2c ignoring `code`) until the requested code shows up', async () => {
    mock.state.schoolsGroupsMode = 'legacy';
    const noise = [];
    for (let i = 0; i < 1250; i++) {
      noise.push({ guid: 'n' + i, school_guid: 'SCHOOL-N', school_name: 'Ruido', name: 'Clase AAA111 ' + i, code: 'N' + i });
    }
    mock.state.schoolGroups = noise.concat(GROUPS);
    const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).attach('file', csv(['a@x.com,A,B,Estudiante,AAA111,L1,pw']), 'u.csv').expect(200);
    expect(byEmail(res)['a@x.com'].detail).toContain('SCHOOL-1');
    expect(lookups(mock.calls).map((c) => new URL('http://x' + c.url).searchParams.get('offset'))).toEqual(['0', '500', '1000']);
    expect(res.body.schoolLookup).toMatchObject({ codes: 1, requests: 1, found: 1 });
  });

  // Was a bug: (medium) when i2c answers more than maxPages*pageSize groups
  // (now 20 * 500 = 10,000, only possible if it ignores `code`),
  // findSchoolGroupsByCodes gives up with "demasiados resultados" and the
  // WHOLE job failed. Now the codes of that request are left unresolved.
  it('more than 10,000 groups for a request only leaves its codes unresolved', async () => {
    mock.state.schoolsGroupsMode = 'legacy';
    const noise = [];
    for (let i = 0; i < 10100; i++) {
      noise.push({ guid: 'n' + i, school_guid: 'SCHOOL-N', school_name: 'Ruido', name: '1A grupo ' + i, code: 'N' + i });
    }
    mock.state.schoolGroups = noise.concat([{ guid: 'gx', school_guid: 'SCHOOL-1', school_name: 'Colegio Uno', name: 'Primero', code: '1A' }]);
    const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).attach('file', csv(['a@x.com,A,B,Estudiante,1A,L1,pw']), 'u.csv');
    expect(res.body.error).toBeNull();
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ status: 'school-not-mapped' });
    expect(res.body.results[0].detail).toContain('1A: too-many-results-in-i2c');
    expect(res.body.schoolLookup).toMatchObject({ requests: 1, tooMany: 1 });
    expect(lookups(mock.calls)).toHaveLength(20);
  }, 30000);

  it('exposes schoolLookup (and no schoolSource) in the job list', async () => {
    const app = makeApp(baseUrl);
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', csv(['a@x.com,A,B,Estudiante,AAA111,L1,pw']), 'u.csv').expect(200);
    expect(res.body.schoolLookup).toMatchObject({ codes: 1, found: 1 });
    expect('schoolSource' in res.body).toBe(false);
    const list = await request(app).get('/api/jobs').auth(...AUTH).expect(200);
    expect(list.body[0].schoolLookup).toEqual(res.body.schoolLookup);
    expect('schoolSource' in list.body[0]).toBe(false);
  });

  // Was a bug: (low) "__proto__" passes CODE_PATTERN, is sent to i2c and found, but
  // resolveFromI2c copies the null-prototype map with Object.assign({}, map),
  // which drops the "__proto__" key: the row ends school-not-mapped while
  // schoolLookup says found=1.
  it('a group whose code is __proto__ resolves like any other', async () => {
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: { findSchoolGroupsByCodes: async () => [{ code: '__proto__', school_guid: 'SCHOOL-1' }] }, codes: ['__proto__'] });
    expect(out.stats.found).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(out.schoolMap, '__proto__')).toBe(true);
  });
});

describe('lookup failures stop the job before any write', () => {
  let raw;
  afterEach(() => raw.stop());

  const ROWS = csv(['a@x.com,A,B,Estudiante,AAA111,L1,pw', 'b@x.com,A,B,Profesor,BBB222,L2,pw']);

  async function runLive(handler, env, route) {
    raw = createRawI2c(handler);
    const baseUrl = await raw.start();
    return request(makeApp(baseUrl, env)).post(`/api/${route || 'import'}?wait=1`).auth(...AUTH).field('live', '1').attach('file', ROWS, 'u.csv');
  }

  function expectFailedCleanly(res, pattern) {
    expect(res.status).toBe(502);
    expect(res.body.status).toBe('failed');
    expect(res.body.error).toMatch(/No se pudo consultar en i2c el colegio de los grupos AAA111, BBB222 \(GET \/schools-groups\)/);
    expect(res.body.error).toMatch(/No se ha procesado ninguna fila/);
    if (pattern) {
      expect(res.body.error).toMatch(pattern);
    }
    expect(res.body.results).toBeUndefined();
    expect(writes(raw.calls)).toEqual([]);
  }

  it('401 -> token hint', async () => {
    expectFailedCleanly(await runLive((req, res) => res.status(401).json({ error: 'UNAUTHORIZED' })), /no acepta el token admin/);
  });

  it('403 -> permission hint', async () => {
    expectFailedCleanly(await runLive((req, res) => res.status(403).json({ message: 'Forbidden' })), /Forbidden.*no tiene permiso/);
  });

  it('timeout', async () => {
    const res = await runLive(async (req, res) => {
      await sleep(1600);
      res.json(page([]));
    }, { HTTP_TIMEOUT_SECONDS: '1' });
    expectFailedCleanly(res, /timeout/);
  });

  it.each([
    ['no schoolGroups', { data: { rows: [] } }],
    ['data null', { data: null }],
    ['schoolGroups not an array', { data: { schoolGroups: { a: 1 } } }],
    ['empty object', {}]
  ])('bad payload: %s', async (name, body) => {
    expectFailedCleanly(await runLive((req, res) => res.json(body)), /respuesta inesperada/);
  });

  it('200 with an HTML page (proxy / wrong BASE_URL)', async () => {
    expectFailedCleanly(await runLive((req, res) => res.type('html').send('<html>login</html>')), /respuesta inesperada/);
  });

  it('connection dropped mid-lookup', async () => {
    expectFailedCleanly(await runLive((req) => req.socket.destroy()));
  });

  it('one failing request among many, with concurrency 5: still no writes', async () => {
    // 2000 codes are 20 requests; the one that carries C750 fails.
    raw = createRawI2c(async (req, res) => {
      await sleep(20);
      const codes = codesOf(req);
      if (codes.includes('C750')) {
        return res.status(500).json({ error: 'boom' });
      }
      return res.json(page(codes.map((code) => ({ guid: 'g-' + code, school_guid: 'S1', code, name: 'n' }))));
    });
    const baseUrl = await raw.start();
    const rows = [];
    for (let i = 0; i < 2000; i++) {
      rows.push(`u${i}@x.com,A,B,Estudiante,C${i},L${i},pw`);
    }
    const res = await request(makeApp(baseUrl, { IMPORT_CONCURRENCY: '5' })).post('/api/import?wait=1').auth(...AUTH).field('live', '1').attach('file', csv(rows), 'u.csv');
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/de los grupos C700, C701, C702 y 97 más .*i2c_v2 PR 964/);
    expect(writes(raw.calls)).toEqual([]);
    // Stops asking after the failure (only requests already in flight finish).
    expect(lookups(raw.calls).length).toBeLessThan(20);
  });

  it('verify fails the same way', async () => {
    expectFailedCleanly(await runLive((req, res) => res.status(500).json({ error: 'boom' }), {}, 'verify'), /i2c_v2 PR 964/);
  });

  // Changed after review: a group without school_guid is noted for that code
  // (not "not found", and without failing the whole job); a valid match next
  // to it still wins.
  it('an exact match without school_guid is noted as group-without-school-in-i2c', async () => {
    const res = await runLive((req, res) => res.json(page(codesOf(req).map((code) => ({ guid: 'g-' + code, code, name: 'n' })))));
    expect(res.status).toBe(200);
    expect(res.body.results.every((r) => r.status === 'school-not-mapped' && r.detail.includes('group-without-school-in-i2c'))).toBe(true);
    expect(writes(raw.calls)).toEqual([]);
  });

  it('an orphan match next to a valid one does not block the code', async () => {
    const res = await runLive((req, res) => res.json(page(codesOf(req).flatMap((code) => [{ guid: 'g0-' + code, code, name: 'n', school_guid: null }, { guid: 'g1-' + code, code, name: 'n', school_guid: 'S1' }]))));
    expect(res.status).toBe(200);
    expect(res.body.schoolLookup).toMatchObject({ notFound: 0 });
    expect(res.body.results.some((r) => r.status === 'school-not-mapped')).toBe(false);
  });
});

describe('concurrency, progress and cancel during the lookup', () => {
  let raw;
  afterEach(() => raw.stop());

  function rowsFor(n) {
    const rows = [];
    for (let i = 0; i < n; i++) {
      rows.push(`u${i}@x.com,A,B,Estudiante,C${i},L${i},pw`);
    }
    return csv(rows);
  }

  async function waitFor(app, id, test) {
    for (let i = 0; i < 400; i++) {
      const res = await request(app).get('/api/jobs/' + id).auth(...AUTH);
      if (test(res.body)) {
        return res.body;
      }
      await sleep(15);
    }
    throw new Error('timeout waiting for job');
  }

  it('uses the concurrency of the settings for the lookup requests', async () => {
    // 1200 codes are 12 requests of 100.
    raw = createRawI2c(async (req, res) => {
      await sleep(40);
      res.json(page([]));
    });
    const baseUrl = await raw.start();
    const app = makeApp(baseUrl);
    await request(app).put('/api/settings').auth(...AUTH).send({ concurrency: 3 }).expect(200);
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', rowsFor(1200), 'u.csv').expect(200);
    expect(raw.stats.maxInFlight).toBe(3);
    expect(lookups(raw.calls)).toHaveLength(12);
    expect(res.body.schoolLookup).toMatchObject({ codes: 1200, requests: 12, notFound: 1200 });
    expect(res.body.counts).toEqual({ 'school-not-mapped': 1200 });
  });

  it('shows phase school-lookup while looking up; cancel -> not-processed rows and no writes', async () => {
    raw = createRawI2c(async (req, res) => {
      await sleep(60);
      res.json(page(codesOf(req).map((code) => ({ guid: 'g-' + code, school_guid: 'S1', code, name: 'n' }))));
    });
    const baseUrl = await raw.start();
    const app = makeApp(baseUrl);
    // 600 codes are 6 requests of 100: the progress moves 100 codes at a time.
    const started = await request(app).post('/api/import').auth(...AUTH).field('live', '1').attach('file', rowsFor(600), 'u.csv').expect(202);
    const during = await waitFor(app, started.body.id, (job) => job.progress && job.progress.phase === 'school-lookup' && job.progress.processed >= 100);
    expect(during.status).toBe('running');
    expect(during.progress.total).toBe(600);
    expect(during.progress.processed % 100).toBe(0);
    expect(during.schoolLookup).toBeNull();
    // A second job is refused while the lookup runs.
    await request(app).post('/api/import').auth(...AUTH).attach('file', rowsFor(1), 'u.csv').expect(409);

    await request(app).post('/api/jobs/' + started.body.id + '/cancel').auth(...AUTH).expect(202);
    const done = await waitFor(app, started.body.id, (job) => job.status !== 'running');
    expect(done.status).toBe('done');
    expect(done.counts).toEqual({ 'not-processed': 600 });
    expect(done.schoolLookup.cancelled).toBe(true);
    expect(lookups(raw.calls).length).toBeLessThan(6);
    expect(done.schoolLookup.requests).toBe(lookups(raw.calls).length);
    expect(writes(raw.calls)).toEqual([]);
    // After the lookup the progress is the row phase again (no stale phase).
    expect(done.progress.phase).toBeUndefined();
    expect(done.progress).toMatchObject({ processed: 600, total: 600 });
  });

  it('cancel during the lookup of a verify job', async () => {
    raw = createRawI2c(async (req, res) => {
      await sleep(60);
      res.json(page([]));
    });
    const baseUrl = await raw.start();
    const app = makeApp(baseUrl);
    const started = await request(app).post('/api/verify').auth(...AUTH).attach('file', rowsFor(600), 'u.csv').expect(202);
    await waitFor(app, started.body.id, (job) => job.progress && job.progress.phase === 'school-lookup');
    await request(app).post('/api/jobs/' + started.body.id + '/cancel').auth(...AUTH).expect(202);
    const done = await waitFor(app, started.body.id, (job) => job.status !== 'running');
    expect(done.status).toBe('done');
    expect(Object.keys(done.counts)).toEqual(['not-processed']);
    expect(lookups(raw.calls).length).toBeLessThan(6);
  });
});

describe('client.findSchoolGroupsByCodes edge cases', () => {
  function stub(pages) {
    const calls = [];
    return {
      calls,
      post: jest.fn(),
      get: async (url, config) => {
        calls.push(config.params);
        return { data: { data: typeof pages === 'function' ? pages(config.params) : pages[calls.length - 1] } };
      }
    };
  }

  it('trims the i2c code (but does not fold its case) and accepts `left` as a string', async () => {
    const axios = stub([{ left: '2', schoolGroups: [{ code: ' X1 ', school_guid: 'S1' }, { code: ' x1 ', school_guid: 'S9' }] }, { left: '0', schoolGroups: [{ code: 'X1', school_guid: 'S1' }] }]);
    const groups = await HTTP_LIB.createClient({ axios, adminToken: 't' }).findSchoolGroupsByCodes([' X1']);
    expect(groups.map((g) => g.code)).toEqual([' X1 ', 'X1']);
    expect(axios.calls.map((p) => p.offset)).toEqual(['0', '2']);
  });

  it('gives up with a clear error when i2c keeps reporting groups left', async () => {
    const axios = stub(() => ({ left: 5, schoolGroups: [{ code: 'Z', school_guid: 'S' }] }));
    await expect(HTTP_LIB.createClient({ axios, adminToken: 't' }).findSchoolGroupsByCodes(['X1'])).rejects.toThrow(/demasiados resultados/);
    expect(axios.calls.length).toBe(20);
  });

  // Was a bug: (medium) an i2c answer without `left` (or with a non-numeric one) and
  // a FULL page is taken as the last page: matches on later pages are silently
  // lost and the code is reported "not found" / in one school only.
  it('a full page without `left` is not assumed to be the last one', async () => {
    const full = [];
    for (let i = 0; i < 500; i++) {
      full.push({ code: 'N' + i, name: 'x1 ' + i, school_guid: 'SN' });
    }
    const axios = stub((params) => (params.offset === '0' ? { schoolGroups: full } : { schoolGroups: [{ code: 'X1', school_guid: 'S1' }] }));
    const groups = await HTTP_LIB.createClient({ axios, adminToken: 't' }).findSchoolGroupsByCodes(['X1']);
    expect(groups.map((g) => g.school_guid)).toEqual(['S1']);
  });
});

describe('schoolSource is no longer a setting', () => {
  function tmpDir() {
    return FS.mkdtempSync(PATH.join(OS.tmpdir(), 'lyl-qa-lookup-'));
  }
  const app = (env) => makeApp('http://127.0.0.1:9', env);

  it.each([['i2c'], ['map'], ['banana']])('env SCHOOL_SOURCE=%j is ignored', async (value) => {
    expect(loadConfig({ SCHOOL_SOURCE: value }).schoolSource).toBeUndefined();
    const now = await request(app({ SCHOOL_SOURCE: value })).get('/api/settings').auth(...AUTH).expect(200);
    expect(now.body.settings).toEqual({ concurrency: 1, defaultChangePassword: 1, httpTimeoutSeconds: 60 });
    expect(now.body.defaults).toEqual(now.body.settings);
  });

  it.each([['i2c'], ['map']])('PUT schoolSource %j is refused as a non-editable field', async (value) => {
    const a = app();
    const res = await request(a).put('/api/settings').auth(...AUTH).send({ schoolSource: value }).expect(400);
    expect(JSON.stringify(res.body)).toMatch(/campos no editables: schoolSource/);
  });

  it('a valid field next to schoolSource is not applied', async () => {
    const a = app();
    await request(a).put('/api/settings').auth(...AUTH).send({ concurrency: 4, schoolSource: 'i2c' }).expect(400);
    const now = await request(a).get('/api/settings').auth(...AUTH).expect(200);
    expect(now.body.settings.concurrency).toBe(1);
  });

  it('drops a schoolSource left in settings.json by a previous version, keeping the rest', async () => {
    const dir = tmpDir();
    FS.writeFileSync(PATH.join(dir, 'settings.json'), JSON.stringify({ overrides: { schoolSource: 'map', concurrency: 3 }, schoolMap: { mode: 'merge' } }));
    const store = createSettingsStore({ config: loadConfig({ DATA_DIR: dir }) });
    expect(store.get()).toEqual({ concurrency: 3, defaultChangePassword: 1, httpTimeoutSeconds: 60 });
    expect(store.info().schoolMap).toBeUndefined();
    store.update({ httpTimeoutSeconds: 30 }, 'sd');
    expect(JSON.parse(FS.readFileSync(PATH.join(dir, 'settings.json'), 'utf8')).overrides).toEqual({ concurrency: 3, httpTimeoutSeconds: 30 });
  });

  it('a job asks i2c even with an old schoolMap.csv and schoolSource "map" in DATA_DIR', async () => {
    const mock = createMockI2c();
    mock.state.schoolGroups = GROUPS.slice();
    const baseUrl = await mock.start();
    try {
      const dir = tmpDir();
      FS.writeFileSync(PATH.join(dir, 'settings.json'), JSON.stringify({ overrides: { schoolSource: 'map' } }));
      FS.writeFileSync(PATH.join(dir, 'schoolMap.csv'), 'code,school_guid\nAAA111,SCHOOL-9\n');
      const res = await request(makeApp(baseUrl, { DATA_DIR: dir, SCHOOL_SOURCE: 'map' })).post('/api/import?wait=1').auth(...AUTH).attach('file', csv(['a@x.com,A,B,Estudiante,AAA111,L1,pw']), 'u.csv').expect(200);
      expect(res.body.results[0].detail).toContain('in school(SCHOOL-1)');
      expect(lookups(mock.calls).map(codeOf)).toEqual(['AAA111']);
    } finally {
      await mock.stop();
    }
  });
});
