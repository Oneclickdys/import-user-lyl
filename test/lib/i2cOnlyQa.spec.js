'use strict';

/*
 * QA pass after the school map was removed (the school of each group code
 * always comes from i2c, GET /schools-groups). Only in-process servers on
 * 127.0.0.1 are contacted. Tests marked "Was a bug:" started as QA findings.
 */

const FS = require('fs');
const OS = require('os');
const PATH = require('path');
const AXIOS = require('axios');
const EXPRESS = require('express');
const request = require('supertest');
const { spawn } = require('child_process');
const SCHOOL_LOOKUP = require('../../lib/schoolLookup');
const { createApp } = require('../../lib/app');
const { loadConfig } = require('../../lib/config');
const { createMockI2c } = require('../helpers/mockI2c');
const { schoolGroupsFrom } = require('../helpers/schools');

const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';
const AUTH = ['sd', 'secret'];
const SCHOOLS = { AAA111: 'SCHOOL-1', BBB222: 'SCHOOL-1', CCC333: 'SCHOOL-2' };

const csv = (lines) => Buffer.from([HEADER].concat(lines).join('\n'));
const lookups = (calls) => calls.filter((c) => c.url.startsWith('/schools-groups'));
const writes = (calls) => calls.filter((c) => c.method !== 'GET' && c.url !== '/login');
const byEmail = (res) => Object.fromEntries(res.body.results.map((r) => [r.email, r]));

function makeApp(baseUrl, env) {
  const config = loadConfig(Object.assign({ APP_USERS: 'sd:secret', ADMIN_EMAIL: 'admin@mock', ADMIN_PASSWORD: 'good', BASE_URL: baseUrl }, env));
  return createApp({ config, axios: AXIOS.create({ timeout: config.httpTimeoutMs, proxy: false }), log: () => {} });
}

/** i2c stand-in whose GET /schools-groups is whatever the test says. */
function createRawI2c(handler) {
  const app = EXPRESS();
  app.use(EXPRESS.json());
  const calls = [];
  app.use((req, res, next) => {
    calls.push({ method: req.method, url: req.originalUrl });
    next();
  });
  app.post('/login', (req, res) => res.json({ data: { token: 'JWT-ADMIN' } }));
  app.get('/schools-groups', handler);
  app.use((req, res) => res.status(500).json({ message: 'unexpected call' }));
  let server;
  return {
    calls,
    start: () => new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    }),
    stop: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    })
  };
}

describe('service without school map (mockI2c)', () => {
  let mock;
  let baseUrl;

  beforeEach(async () => {
    mock = createMockI2c();
    mock.state.schoolGroups = schoolGroupsFrom(SCHOOLS).concat(schoolGroupsFrom({ DUP444: 'SCHOOL-1' }), schoolGroupsFrom({ DUP444: 'SCHOOL-2' }));
    baseUrl = await mock.start();
  });
  afterEach(() => mock.stop());

  const MIXED = [
    'a@x.com,Ana,A,Estudiante,AAA111,L1,pw',
    'A@X.com,Dup,A,Estudiante,AAA111,L1,pw',
    ',NoEmail,X,Estudiante,AAA111,L2,pw',
    'r@x.com,Rol,X,Director,ZZZ999,L3,pw',
    'short@x.com,Short,X,Estudiante',
    'm1@x.com,Multi,Same,Estudiante,"AAA111,BBB222",L4,pw',
    'm2@x.com,Multi,Diff,Estudiante,"AAA111,CCC333",L5,pw',
    'n@x.com,NotFound,X,Estudiante,NOPE00,L6,pw',
    'd@x.com,Amb,X,Docente,DUP444,L7,',
    'o1@x.com,Odd,Semi,Estudiante,AAA111;BBB222,L8,pw',
    'o2@x.com,Odd,Pct,Estudiante,AAA%,L9,pw',
    'o3@x.com,Odd,Proto,Estudiante,"constructor,__proto__",L10,pw',
    'o4@x.com,Odd,Partial,Estudiante,"AAA111,NOPE00",L11,pw'
  ];

  it('mixed CSV: live import writes only the rows whose codes resolve to one school, after every lookup; verify agrees', async () => {
    const app = makeApp(baseUrl);
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).field('live', '1').attach('file', csv(MIXED), 'u.csv').expect(200);
    expect(res.body.counts).toEqual({ 'skipped-duplicate': 1, created: 2, 'skipped-invalid': 2, 'skipped-unknown-role': 1, 'school-not-mapped': 7 });
    expect(res.body.schoolLookup).toMatchObject({ codes: 9, found: 3, notFound: 3, ambiguous: 1, invalid: 2, cancelled: false });
    const by = byEmail(res);
    expect(by['m2@x.com'].detail).toBe('groups-in-several-schools(AAA111: SCHOOL-1; CCC333: SCHOOL-2)');
    expect(by['o1@x.com'].detail).toBe('no-school-for-group(AAA111;BBB222: invalid-group-code)');
    expect(by['o3@x.com'].detail).toBe('no-school-for-group(constructor: group-code-not-found-in-i2c; __proto__: group-code-not-found-in-i2c)');
    expect(by['o4@x.com'].detail).toBe('no-school-for-group(NOPE00: group-code-not-found-in-i2c)');

    const created = mock.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/users'));
    expect(created.map((c) => `${c.url} ${c.body.users[0].email}`)).toEqual(['/front/school-admin/SCHOOL-1/users a@x.com', '/front/school-admin/SCHOOL-1/users m1@x.com']);
    const firstWrite = mock.calls.findIndex((c) => c.method === 'POST' && c.url !== '/login');
    const lastLookup = mock.calls.map((c) => c.url.startsWith('/schools-groups')).lastIndexOf(true);
    expect(lastLookup).toBeLessThan(firstWrite);
    // One request for the 7 valid codes (the 2 invalid ones are never sent), without `search`.
    expect(lookups(mock.calls)).toHaveLength(1);
    const q = new URL('http://x' + lookups(mock.calls)[0].url).searchParams;
    expect([q.get('code'), q.get('search'), q.get('pageSize'), q.get('offset'), lookups(mock.calls)[0].authorization]).toEqual(['AAA111,BBB222,CCC333,NOPE00,DUP444,constructor,__proto__', null, '500', '0', 'JWT-ADMIN']);
    expect(res.body.schoolLookup.requests).toBe(1);

    mock.calls.length = 0;
    const verify = await request(app).post('/api/verify?wait=1').auth(...AUTH).attach('file', csv(MIXED), 'u.csv').expect(200);
    expect(verify.body.counts).toEqual({ 'skipped-duplicate': 1, ok: 2, 'skipped-invalid': 2, 'skipped-unknown-role': 1, 'school-not-mapped': 7 });
    expect(verify.body.allOk).toBe(false);
    expect(writes(mock.calls)).toEqual([]);

    const report = await request(app).get(`/api/jobs/${res.body.id}/report.csv`).auth(...AUTH).expect(200);
    expect(report.text.split('\n').filter(Boolean)).toHaveLength(MIXED.length + 1);
    expect(report.text).toContain('n@x.com,NotFound,school-not-mapped,no-school-for-group(NOPE00: group-code-not-found-in-i2c)');
  });

  it('old clients: a schoolMap file gets a clear 400 on import and verify, before or after the users file, and starts nothing', async () => {
    const app = makeApp(baseUrl);
    for (const path of ['/api/import', '/api/verify', '/api/import?wait=1']) {
      const after = await request(app).post(path).auth(...AUTH).field('live', '1').attach('file', csv(MIXED), 'u.csv').attach('schoolMap', Buffer.from('a,b\n'), 'schoolMap.csv');
      const before = await request(app).post(path).auth(...AUTH).attach('schoolMap', Buffer.from('a,b\n'), 'schoolMap.csv').attach('file', csv(MIXED), 'u.csv');
      [after, before].forEach((res) => {
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/mapa de colegios ya no se usa/);
      });
    }
    expect(mock.calls).toEqual([]);
    expect((await request(app).get('/api/jobs').auth(...AUTH)).body).toEqual([]);
    for (const path of ['/api/settings/school-map', '/api/settings/school-map.csv']) {
      await request(app).get(path).auth(...AUTH).expect(404);
    }
    const settings = await request(app).get('/api/settings').auth(...AUTH).expect(200);
    expect(JSON.stringify(settings.body)).not.toMatch(/schoolMap|schoolSource|school-map/i);
    await request(app).put('/api/settings').auth(...AUTH).send({ schoolSource: 'map' }).expect(400);
  });

  it('a job file written by the previous version (schoolSource, schoolMapName) still shows in the history', async () => {
    const dir = FS.mkdtempSync(PATH.join(OS.tmpdir(), 'lyl-qa-'));
    const id = '11111111-2222-3333-4444-555555555555';
    FS.mkdirSync(PATH.join(dir, 'jobs'));
    FS.writeFileSync(PATH.join(dir, 'schoolMap.csv'), 'group,school\nAAA111,OLD-SCHOOL\n');
    FS.writeFileSync(PATH.join(dir, 'settings.json'), JSON.stringify({ overrides: { schoolSource: 'map', concurrency: 2 }, schoolMap: { uploadedBy: 'x' } }));
    FS.writeFileSync(PATH.join(dir, 'jobs', id + '.json'), JSON.stringify({ id, type: 'import', mode: 'live', status: 'done', fileName: 'viejo.csv', schoolMapName: 'schoolMap.csv', schoolSource: 'map', user: 'old', createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), progress: { processed: 1, total: 1 }, result: { totalRows: 1, results: [{ email: 'v@x.com', name: 'V', status: 'created', detail: 'x' }], skippedDuplicates: [], counts: { created: 1 } } }));
    try {
      const app = makeApp(baseUrl, { DATA_DIR: dir });
      const old = await request(app).get('/api/jobs/' + id).auth(...AUTH).expect(200);
      expect(old.body).toMatchObject({ schoolLookup: null, counts: { created: 1 } });
      await request(app).get(`/api/jobs/${id}/report.csv`).auth(...AUTH).expect(200);
      const res = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', csv(MIXED.slice(0, 1)), 'u.csv').expect(200);
      expect(res.body.results[0].detail).toContain('school(SCHOOL-1)');
      expect((await request(app).get('/api/settings').auth(...AUTH)).body.settings).toEqual({ concurrency: 2, defaultChangePassword: 1, httpTimeoutSeconds: 60 });
    } finally {
      FS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cancel in the row phase: rows in flight finish, the rest are not-processed', async () => {
    const app = makeApp(baseUrl);
    const rows = [0, 1, 2, 3, 4, 5].map((i) => `slow${i}@x.com,S,${i},Estudiante,AAA111,L${i},pw`);
    const started = await request(app).post('/api/import').auth(...AUTH).field('live', '1').attach('file', csv(rows), 'u.csv').expect(202);
    let job;
    for (let i = 0; i < 200; i++) {
      job = (await request(app).get('/api/jobs/' + started.body.id).auth(...AUTH)).body;
      if (!job.progress.phase && job.progress.total === 6 && job.progress.processed >= 1) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await request(app).post(`/api/jobs/${started.body.id}/cancel`).auth(...AUTH).expect(202);
    for (let i = 0; i < 200 && job.status === 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      job = (await request(app).get('/api/jobs/' + started.body.id).auth(...AUTH)).body;
    }
    expect(job.status).toBe('done');
    expect(job.counts.created + job.counts['not-processed']).toBe(6);
    expect(job.counts['not-processed']).toBeGreaterThan(0);
    expect(mock.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/users'))).toHaveLength(job.counts.created);
  });
});

describe('lookup answers that must fail the whole job', () => {
  const ANSWERS = {
    '502 with an HTML body': (req, res) => res.status(502).send('<html>Bad gateway</html>'),
    '500 with an empty body': (req, res) => res.status(500).end(),
    '200 with data: null': (req, res) => res.json({ data: null }),
    '200 with schoolGroups that is not an array': (req, res) => res.json({ data: { schoolGroups: 'nope', left: 0 } }),
    '200 with an empty body': (req, res) => res.status(200).end(),
    '200 with an error object': (req, res) => res.json({ error: 'SOME_ERROR', message: 'boom' })
  };
  Object.keys(ANSWERS).forEach((name) => {
    it(name, async () => {
      const i2c = createRawI2c(ANSWERS[name]);
      const baseUrl = await i2c.start();
      try {
        for (const [path, live] of [['/api/import?wait=1', '1'], ['/api/import?wait=1', '0'], ['/api/verify?wait=1', '0']]) {
          const res = await request(makeApp(baseUrl)).post(path).auth(...AUTH).field('live', live).attach('file', csv(['a@x.com,A,B,Estudiante,AAA111,L1,pw', 'b@x.com,A,B,Estudiante,BBB222,L2,pw']), 'u.csv').expect(502);
          expect(res.body.status).toBe('failed');
          expect(res.body.error).toMatch(/No se pudo consultar en i2c el colegio de los grupos AAA111, BBB222 .*No se ha procesado ninguna fila\.$/);
          expect(res.body.links.report).toBeNull();
        }
        expect(i2c.calls.filter((c) => c.method !== 'GET' && c.url !== '/login')).toEqual([]);
        // One lookup per job: nothing else is asked after the failure.
        expect(lookups(i2c.calls)).toHaveLength(3);
      } finally {
        await i2c.stop();
      }
    });
  });

  it('tolerates null / code-less entries in schoolGroups', async () => {
    const i2c = createRawI2c((req, res) => res.json({ data: { left: 0, schoolGroups: [null, { code: null }, { code: 7, school_guid: 9 }, { code: req.query.code, school_guid: 'SCHOOL-1' }] } }));
    const baseUrl = await i2c.start();
    try {
      const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).attach('file', csv(['a@x.com,A,B,Estudiante,AAA111,L1,pw']), 'u.csv').expect(200);
      expect(res.body.results[0].detail).toContain('school(SCHOOL-1)');
    } finally {
      await i2c.stop();
    }
  });
});

describe('open issues', () => {
  // Was a bug: (low) lib/schoolLookup.js:140 reports progress for the codes that are
  // skipped after a failed lookup (or after a cancel), so the failed job ends
  // up showing "Fallida · 5 / 5 grupos buscados en i2c" (and the CLI prints
  // "...looked up 5/5 group codes in i2c" right before the error) when only
  // one code was asked.
  it('progress of a failed lookup does not count the codes that were never asked', async () => {
    const progress = [];
    const asked = [];
    const client = {
      findSchoolGroupsByCodes: async (codes) => {
        asked.push(codes);
        if (asked.length === 2) {
          const err = new Error('boom');
          err.response = { status: 500, data: { message: 'boom' } };
          throw err;
        }
        return [];
      }
    };
    // Batches of 2: the second request fails, the third is never sent.
    await expect(SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['A1', 'B2', 'C3', 'D4', 'E5'], batchSize: 2, onProgress: (p) => progress.push(p.processed) })).rejects.toThrow(/No se pudo consultar en i2c el colegio de los grupos C3, D4 /);
    expect(asked).toEqual([['A1', 'B2'], ['C3', 'D4']]);
    expect(progress).toEqual([0, 2]);
  });

  // Was a bug: (low) same cause on cancel: the job view of a run cancelled during
  // the lookup has no way to tell "not asked" from "not found" in the page
  // ("1 de 5 grupos encontrados en i2c").
  it('progress of a cancelled lookup stops at the codes that were asked', async () => {
    const progress = [];
    let cancelled = false;
    const client = {
      findSchoolGroupsByCodes: async (codes) => {
        cancelled = true;
        return codes.map((code) => ({ code, school_guid: 'S1' }));
      }
    };
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['A1', 'B2', 'C3'], batchSize: 1, isCancelled: () => cancelled, onProgress: (p) => progress.push(p.processed) });
    expect(out.stats).toMatchObject({ requests: 1, found: 1, cancelled: true });
    expect(Math.max(...progress)).toBe(1);
  });

  // Was a bug: (low, already there before this commit) a row with an empty
  // "grupo ID" is reported as "no-school-for-group()", which says nothing.
  it('a row without group code says so in the report', async () => {
    const user = { groupCode: '', groupCodes: [] };
    const out = SCHOOL_LOOKUP.resolveRowSchool({ schoolMap: Object.create(null), notes: Object.create(null) }, user);
    expect(out.detail).not.toBe('no-school-for-group()');
  });

  // Was a bug: (low) the CLI used to take the school map as second argument
  // (`npm run import -- users.csv schoolMap.csv --live`). It is now ignored
  // without a word, while the HTTP API answers 400 to the same mistake.
  it('the CLI says the school map argument is no longer used', async () => {
    const mock = createMockI2c();
    mock.state.schoolGroups = schoolGroupsFrom({ AAA111: 'SCHOOL-1' });
    const baseUrl = await mock.start();
    const dir = FS.mkdtempSync(PATH.join(OS.tmpdir(), 'lyl-qa-cli-'));
    FS.writeFileSync(PATH.join(dir, 'users.csv'), csv(['a@x.com,A,B,Estudiante,AAA111,L1,pw']));
    FS.writeFileSync(PATH.join(dir, 'schoolMap.csv'), 'group,school\nAAA111,OLD-SCHOOL\n');
    try {
      const out = await new Promise((resolve) => {
        const env = Object.assign({}, process.env, { ADMIN_TOKEN: '', IMPORT_CONCURRENCY: '', CHANGE_PASSWORD: '', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', BASE_URL: baseUrl, ADMIN_EMAIL: 'admin@mock', ADMIN_PASSWORD: 'good' });
        const child = spawn(process.execPath, [PATH.join(__dirname, '..', '..', 'bin', 'import-librosylibros.js'), 'users.csv', 'schoolMap.csv'], { cwd: dir, env });
        let stdout = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stdout += chunk));
        child.on('close', (code) => resolve({ code, stdout }));
      });
      // The school still comes from i2c (this part works)...
      expect(out.stdout).not.toContain('OLD-SCHOOL');
      // ...but nothing tells the operator that the second argument was dropped.
      expect(out.stdout).toMatch(/schoolMap\.csv|mapa|school map/i);
    } finally {
      await mock.stop();
      FS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
