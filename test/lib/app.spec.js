const request = require('supertest');
const { createApp } = require('../../lib/app');
const { loadConfig, parseAppUsers } = require('../../lib/config');
const { schoolsGroupsResponse } = require('../helpers/schools');

// School of each group code, as i2c answers it in GET /schools-groups.
const SCHOOLS = { '24FvM8': 'SCHOOL-X' };

const CSV = ['correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña', 'a@x.com,Ann,Lee,Estudiante,24FvM8,L1,pw', 'a@x.com,Dup,Lee,Estudiante,24FvM8,L2,pw'].join('\n');

function makeAxios() {
  const calls = [];
  return {
    calls,
    async post(url, body) {
      calls.push(['post', url, body]);
      if (url.endsWith('/login')) {
        return { data: { data: { token: 'jwt-admin' } } };
      }
      if (url.includes('/front/school-admin/')) {
        return { data: { data: [{ guid: 'new-guid' }] } };
      }
      return { data: { data: {} } };
    },
    async get(url, config) {
      calls.push(['get', url, config && config.params]);
      return schoolsGroupsResponse(SCHOOLS, url, config) || { data: { data: null } };
    }
  };
}

function setup(envOverrides) {
  const config = loadConfig(Object.assign({ APP_USERS: 'sd:secret', ADMIN_EMAIL: 'admin@x', ADMIN_PASSWORD: 'p', BASE_URL: 'https://i2c.test' }, envOverrides));
  const axios = makeAxios();
  const app = createApp({ config, axios, log: () => {} });
  return { app, axios };
}

const AUTH = ['sd', 'secret'];

describe('config', () => {
  it('parses APP_USERS, allowing ":" inside passwords', () => {
    expect(parseAppUsers('a:1, b:x:y ,bad,:nouser,c:')).toEqual({ a: '1', b: 'x:y' });
  });

  it('clamps concurrency between 1 and 10', () => {
    expect(loadConfig({ IMPORT_CONCURRENCY: '50' }).concurrency).toBe(10);
    expect(loadConfig({ IMPORT_CONCURRENCY: '0' }).concurrency).toBe(1);
  });

  it('no longer has a school map or a school source', () => {
    const config = loadConfig({ SCHOOL_MAP_PATH: '/tmp/map.csv', SCHOOL_SOURCE: 'map' });
    expect(config.schoolMapPath).toBeUndefined();
    expect(config.schoolSource).toBeUndefined();
  });
});

describe('app', () => {
  it('keeps /health public and protects everything else', async () => {
    const { app } = setup();
    await request(app).get('/health').expect(200, { ok: true });
    await request(app).get('/').expect(401);
    await request(app).get('/').auth('sd', 'wrong').expect(401);
    await request(app).get('/').auth(...AUTH).expect(200).expect('Content-Type', /html/);
  });

  it('runs a dry-run without writing to i2c and serves the report', async () => {
    const { app, axios } = setup();
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', Buffer.from(CSV), 'u.csv').expect(200);

    expect(res.body.mode).toBe('dry-run');
    expect(res.body.counts).toEqual({ 'dry-run': 1, 'skipped-duplicate': 1 });
    expect(res.body.user).toBe('sd');
    // Only the admin login and the school lookup happened: no user creation in dry-run.
    expect(axios.calls.map((c) => c.slice(0, 2))).toEqual([
      ['post', 'https://i2c.test/login'],
      ['get', 'https://i2c.test/schools-groups']
    ]);
    expect(axios.calls[1][2]).toMatchObject({ code: '24FvM8' });
    expect(res.body.schoolLookup).toMatchObject({ codes: 1, found: 1 });
    expect(res.body.schoolSource).toBeUndefined();

    const report = await request(app).get(res.body.links.report).auth(...AUTH).expect(200);
    expect(report.headers['content-type']).toMatch(/text\/csv/);
    expect(report.text).toContain('email,name,status,detail');
    expect(report.text).toContain('a@x.com,Ann,dry-run,');

    const dups = await request(app).get(res.body.links.duplicates).auth(...AUTH).expect(200);
    expect(dups.text).toContain('a@x.com,Dup,duplicate-in-file');
  });

  it('runs live with the chosen change_password, in the school i2c gives for the group', async () => {
    const { app, axios } = setup();
    const res = await request(app)
      .post('/api/import?wait=1')
      .auth(...AUTH)
      .field('live', '1')
      .field('changePassword', '0')
      .attach('file', Buffer.from(CSV), 'u.csv')
      .expect(200);

    expect(res.body.mode).toBe('live');
    expect(res.body.counts).toEqual({ created: 1, 'skipped-duplicate': 1 });
    const batch = axios.calls.find((c) => c[0] === 'post' && c[1].includes('/front/school-admin/'));
    expect(batch[1]).toBe('https://i2c.test/front/school-admin/SCHOOL-X/users');
    expect(batch[2].users[0].change_password).toBe(0);
    expect(axios.calls.some((c) => c[1] === 'https://i2c.test/users/new-guid/redeem')).toBe(true);
  });

  it('returns 202 and lets the client poll the job', async () => {
    const { app } = setup();
    const res = await request(app).post('/api/import').auth(...AUTH).attach('file', Buffer.from(CSV), 'u.csv').expect(202);
    expect(res.body.status).toBe('running');

    let job;
    for (let i = 0; i < 20; i++) {
      job = (await request(app).get(`/api/jobs/${res.body.id}`).auth(...AUTH)).body;
      if (job.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(job.status).toBe('done');
    expect(job.results).toHaveLength(2);

    const list = await request(app).get('/api/jobs').auth(...AUTH).expect(200);
    expect(list.body[0].id).toBe(res.body.id);
    expect(list.body[0].results).toBeUndefined();
  });

  it('rejects bad uploads with a readable message', async () => {
    const { app } = setup();
    await request(app).post('/api/import').auth(...AUTH).expect(400);
    const xlsx = await request(app).post('/api/import').auth(...AUTH).attach('file', Buffer.from('PK\u0003\u0004xxxx'), 'u.xlsx').expect(400);
    expect(xlsx.body.error).toMatch(/Excel/);
    await request(app).post('/api/import').auth(...AUTH).attach('file', Buffer.from('only,header\n'), 'u.csv').expect(400);
  });

  it('answers 400 to a schoolMap file: the map is no longer used', async () => {
    const { app, axios } = setup();
    for (const path of ['/api/import?wait=1', '/api/verify?wait=1']) {
      const res = await request(app)
        .post(path)
        .auth(...AUTH)
        .attach('file', Buffer.from(CSV), 'u.csv')
        .attach('schoolMap', Buffer.from('code,school_guid\n24FvM8,SCHOOL-X\n'), 'map.csv')
        .expect(400);
      expect(res.body.error).toBe('El mapa de colegios ya no se usa: el colegio de cada grupo se pregunta a i2c. Sube solo los CSV de usuarios (campo "file").');
    }
    expect(axios.calls).toEqual([]);
    expect((await request(app).get('/api/jobs').auth(...AUTH)).body).toEqual([]);
  });

  it('no longer has the school map routes', async () => {
    const { app } = setup();
    await request(app).get('/api/settings/school-map.csv').auth(...AUTH).expect(404);
    await request(app).post('/api/settings/school-map').auth(...AUTH).attach('schoolMap', Buffer.from('code,school_guid\nA,b\n'), 'm.csv').expect(404);
    await request(app).post('/api/settings/school-map/reset').auth(...AUTH).expect(404);
    const settings = await request(app).get('/api/settings').auth(...AUTH).expect(200);
    expect(settings.body.schoolMap).toBeUndefined();
    expect(settings.body.settings.schoolSource).toBeUndefined();
  });

  it('decodes Windows-1252 files', async () => {
    const { app } = setup();
    const latin1 = Buffer.from('correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña\na@x.com,Begoña,Núñez,Estudiante,24FvM8,L1,pw\n', 'latin1');
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', latin1, 'u.csv').expect(200);
    expect(res.body.results[0].name).toBe('Begoña');
  });

  it('fails the job with a clear error when i2c credentials are missing', async () => {
    const { app } = setup({ ADMIN_EMAIL: '', ADMIN_PASSWORD: '' });
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', Buffer.from(CSV), 'u.csv').expect(502);
    expect(res.body.status).toBe('failed');
    expect(res.body.error).toMatch(/ADMIN_TOKEN/);
  });

  it('refuses a second job while one is running', async () => {
    const config = loadConfig({ APP_USERS: 'sd:secret', ADMIN_TOKEN: 't' });
    let release;
    const gate = new Promise((r) => (release = r));
    const axios = {
      async post() {
        await gate;
        return { data: { data: [{ guid: 'g' }] } };
      },
      get: async (url, config) => schoolsGroupsResponse(SCHOOLS, url, config)
    };
    const app = createApp({ config, axios, log: () => {} });
    await request(app).post('/api/import').auth(...AUTH).field('live', '1').attach('file', Buffer.from(CSV), 'u.csv').expect(202);
    const second = await request(app).post('/api/verify').auth(...AUTH).attach('file', Buffer.from(CSV), 'u.csv').expect(409);
    expect(second.body.error).toMatch(/en curso/);
    release();
  });

  it('runs verification', async () => {
    const { app } = setup();
    const res = await request(app).post('/api/verify?wait=1').auth(...AUTH).attach('file', Buffer.from(CSV), 'u.csv').expect(200);
    expect(res.body.mode).toBe('verify');
    expect(res.body.allOk).toBe(false);
    expect(res.body.counts).toEqual({ 'user-missing': 1, 'skipped-duplicate': 1 });
  });
});

describe('app cancel', () => {
  it('cancels a running job and reports the rest as not-processed', async () => {
    const config = loadConfig({ APP_USERS: 'sd:secret', ADMIN_TOKEN: 't' });
    let release;
    const gate = new Promise((r) => (release = r));
    const axios = {
      async post() {
        await gate;
        return { data: { data: [{ guid: 'g' }] } };
      },
      get: async (url, config) => schoolsGroupsResponse(SCHOOLS, url, config)
    };
    const app = createApp({ config, axios, log: () => {} });
    const csv = CSV + '\nb@x.com,Bob,Ray,Estudiante,24FvM8,L9,pw';
    const started = await request(app).post('/api/import').auth(...AUTH).field('live', '1').attach('file', Buffer.from(csv), 'u.csv').expect(202);
    const cancel = await request(app).post(`/api/jobs/${started.body.id}/cancel`).auth('sd', 'secret').expect(202);
    expect(cancel.body.cancelRequested).toBe(true);
    expect(cancel.body.cancelledBy).toBe('sd');
    release();

    let job;
    for (let i = 0; i < 50; i++) {
      job = (await request(app).get(`/api/jobs/${started.body.id}`).auth('sd', 'secret')).body;
      if (job.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(job.status).toBe('done');
    expect(job.counts).toEqual({ created: 1, 'skipped-duplicate': 1, 'not-processed': 1 });
    await request(app).post(`/api/jobs/${started.body.id}/cancel`).auth('sd', 'secret').expect(409);
    await request(app).post('/api/jobs/nope/cancel').auth('sd', 'secret').expect(404);
  });
});
