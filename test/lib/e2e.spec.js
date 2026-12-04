/*
 * End-to-end: the real express app + real axios against an in-process fake
 * i2c (test/helpers/mockI2c.js). Covers the whole path the service desk uses:
 * upload -> job -> i2c calls -> report.
 */
const AXIOS = require('axios');
const request = require('supertest');
const CSV_PARSE = require('csv-parse/sync');
const { createApp } = require('../../lib/app');
const { loadConfig } = require('../../lib/config');
const { createMockI2c } = require('../helpers/mockI2c');
const { schoolGroupsFrom } = require('../helpers/schools');

const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';
// School of each group code, as i2c answers it in GET /schools-groups.
const SCHOOLS = { G1: 'SCHOOL-1', G2: 'SCHOOL-1', H1: 'SCHOOL-2' };
const isLookup = (call) => call.url.startsWith('/schools-groups');
const notLookup = (call) => !isLookup(call);
const AUTH = ['sd', 'secret'];

const USERS = [
  HEADER,
  'ana@x.com,Ana,Pérez,Estudiante,G1,LIC1,Secret.1',
  ' bob@x.com , Bob , Ray ,profesor,"G1, G2",LIC2,',
  'ANA@X.COM,Dup,Case,Estudiante,G1,LIC3,pw',
  'conserje@x.com,Carl,Moe,Conserje,G1,LIC4,pw',
  'nomap@x.com,Dan,Fox,Estudiante,ZZ,LIC5,pw',
  'short@x.com,Eve,Short,Estudiante,G1',
  'createerr@x.com,Cr,Err,Estudiante,G1,LIC6,pw',
  'http500@x.com,H5,Err,Estudiante,G1,LIC7,pw',
  'noguid@x.com,No,Guid,Estudiante,G1,LIC8,pw',
  'expired@x.com,Ex,Pired,Docente,H1,EXPIRED,pw'
].join('\r\n');

describe('service end to end against a fake i2c', () => {
  let mock;
  let baseUrl;

  beforeEach(async () => {
    mock = createMockI2c({ slowMs: 1500 });
    mock.state.schoolGroups = schoolGroupsFrom(SCHOOLS);
    baseUrl = await mock.start();
  });

  afterEach(() => mock.stop());

  function makeApp(env) {
    const config = loadConfig(Object.assign({ APP_USERS: 'sd:secret', ADMIN_EMAIL: 'admin@mock', ADMIN_PASSWORD: 'good', BASE_URL: baseUrl }, env));
    return createApp({ config, axios: AXIOS.create({ timeout: config.httpTimeoutMs, proxy: false }), log: () => {} });
  }

  function post(app, path, csv, fields) {
    const req = request(app)
      .post(path)
      .auth(...AUTH)
      .attach('file', Buffer.from(csv), 'usuarios.csv');
    Object.keys(fields || {}).forEach((key) => req.field(key, fields[key]));
    return req;
  }

  function byEmail(results) {
    return Object.fromEntries(results.map((row) => [row.email, row]));
  }

  it('dry-run only logs in and asks the schools: nothing is written', async () => {
    const res = await post(makeApp(), '/api/import?wait=1', USERS).expect(200);

    // One login, then one GET /schools-groups per distinct code of the valid rows.
    expect(mock.calls.map((call) => `${call.method} ${call.url.split('?')[0]}`)).toEqual(['POST /login'].concat(Array(4).fill('GET /schools-groups')));
    expect(mock.calls.filter(isLookup).map((call) => new URL('http://x' + call.url).searchParams.get('code'))).toEqual(['G1', 'G2', 'ZZ', 'H1']);
    expect(res.body.schoolLookup).toEqual({ codes: 4, found: 3, notFound: 1, noSchool: 0, ambiguous: 0, invalid: 0, tooMany: 0, cancelled: false });
    expect(res.body.totalRows).toBe(10);
    expect(res.body.progress).toEqual({ processed: 9, total: 9 });
    expect(res.body.counts).toEqual({ 'dry-run': 6, 'skipped-duplicate': 1, 'skipped-unknown-role': 1, 'school-not-mapped': 1, 'skipped-invalid': 1 });
    expect(byEmail(res.body.results)['bob@x.com'].detail).toBe('would-create+link-groups(G1, G2) in school(SCHOOL-1); would-redeem(LIC2)');
  });

  it('live import sends the same calls, bodies and headers as the original script and reports per row', async () => {
    const res = await post(makeApp(), '/api/import?wait=1', USERS, { live: '1' }).expect(200);
    const rows = byEmail(res.body.results);

    // Same statuses and detail strings as import-librosylibros.js.
    expect(res.body.results[0]).toEqual({ email: 'ANA@X.COM', name: 'Dup', status: 'skipped-duplicate', detail: 'duplicate-in-file' });
    expect(rows['ana@x.com']).toEqual({ email: 'ana@x.com', name: 'Ana', status: 'created', detail: 'created+linked-groups(G1); redeemed(LIC1)' });
    expect(rows['bob@x.com'].detail).toBe('created+linked-groups(G1, G2); redeemed(LIC2)');
    expect(rows['conserje@x.com']).toMatchObject({ status: 'skipped-unknown-role', detail: 'unknown-role' });
    expect(rows['nomap@x.com']).toMatchObject({ status: 'school-not-mapped', detail: 'no-school-for-group(ZZ: group-code-not-found-in-i2c)' });
    expect(rows['short@x.com']).toMatchObject({ status: 'skipped-invalid', detail: 'invalid-field-count' });
    expect(rows['createerr@x.com']).toMatchObject({ status: 'create-failed', detail: 'create-failed(USERNAME_EXIST)' });
    expect(rows['http500@x.com']).toMatchObject({ status: 'create-failed', detail: 'create-failed(boom)' });
    expect(rows['noguid@x.com']).toMatchObject({ status: 'redeem-failed', detail: 'created+linked-groups(G1); redeem-failed(code=LIC8; postBatch returned no user guid)' });
    expect(rows['expired@x.com']).toMatchObject({ status: 'redeem-failed', detail: 'created+linked-groups(H1); redeem-failed(code=EXPIRED; REDEEM_02: Code expired)' });
    // Result order: duplicates first, then rows in file order.
    expect(res.body.results.map((row) => row.email)).toEqual(['ANA@X.COM', 'ana@x.com', 'bob@x.com', 'conserje@x.com', 'nomap@x.com', 'short@x.com', 'createerr@x.com', 'http500@x.com', 'noguid@x.com', 'expired@x.com']);

    // The schools are asked right after the login, before any write.
    expect(mock.calls.slice(1, 5).every(isLookup)).toBe(true);
    expect(mock.calls.slice(5).some(isLookup)).toBe(false);
    const calls = mock.calls.filter(notLookup);

    // Exact wire format.
    expect(calls[0]).toEqual({ method: 'POST', url: '/login', authorization: undefined, body: { email: 'admin@mock', password: 'good' } });
    expect(calls[1]).toEqual({
      method: 'POST',
      url: '/front/school-admin/SCHOOL-1/users',
      authorization: 'JWT-ADMIN', // raw token, no "Bearer " prefix
      body: { users: [{ email: 'ana@x.com', name: 'Ana', lastname: 'Pérez', username: 'ana@x.com', password: 'Secret.1', change_password: 1, update: 1, group: 'G1' }] }
    });
    expect(calls[2]).toEqual({ method: 'POST', url: `/users/${mock.guidOf('ana@x.com')}/redeem`, authorization: 'JWT-ADMIN', body: { code: 'LIC1' } });
    // Teacher: role "teacher", empty password -> Inicio.01, group string passed through untouched.
    expect(calls[3].body.users[0]).toEqual({ email: 'bob@x.com', name: 'Bob', lastname: 'Ray', username: 'bob@x.com', password: 'Inicio.01', change_password: 1, update: 1, role: 'teacher', group: 'G1, G2' });
    // One login, then per valid row: create (+ redeem when a guid came back).
    expect(calls.map((call) => call.url.replace(/u-[0-9a-f]+/, ':guid'))).toEqual([
      '/login',
      '/front/school-admin/SCHOOL-1/users',
      '/users/:guid/redeem',
      '/front/school-admin/SCHOOL-1/users',
      '/users/:guid/redeem',
      '/front/school-admin/SCHOOL-1/users',
      '/front/school-admin/SCHOOL-1/users',
      '/front/school-admin/SCHOOL-1/users',
      '/front/school-admin/SCHOOL-2/users',
      '/users/:guid/redeem'
    ]);
  });

  it('import then verify agree, and verify stays read-only', async () => {
    const app = makeApp();
    await post(app, '/api/import?wait=1', USERS, { live: '1' }).expect(200);
    mock.calls.length = 0;

    const res = await post(app, '/api/verify?wait=1', USERS).expect(200);
    const rows = byEmail(res.body.results);

    expect(res.body.mode).toBe('verify');
    expect(res.body.allOk).toBe(false);
    expect(rows['ana@x.com']).toMatchObject({ status: 'ok', detail: `user(${mock.guidOf('ana@x.com')}); groups-linked(G1); license-redeemed(LIC1)` });
    expect(rows['bob@x.com']).toMatchObject({ status: 'ok', detail: `user(${mock.guidOf('bob@x.com')}); groups-linked(G1,G2); license-redeemed(LIC2)` });
    expect(rows['createerr@x.com']).toMatchObject({ status: 'user-missing', detail: 'user-not-found-in-school(SCHOOL-1)' });
    expect(rows['expired@x.com']).toMatchObject({ status: 'mismatch', detail: 'license-not-found(EXPIRED)' });
    expect(rows['nomap@x.com'].status).toBe('school-not-mapped');
    expect(res.body.links.duplicates).toBeNull();
    // Verify asks i2c the schools too, once per code.
    expect(mock.calls.filter(isLookup)).toHaveLength(4);

    expect(mock.calls.filter((call) => call.method !== 'GET').map((call) => call.url)).toEqual(['/login']);
    expect(mock.calls).toContainEqual({ method: 'GET', url: '/front/school-admin/SCHOOL-1/students?search=ana%40x.com&pageSize=50', authorization: 'JWT-ADMIN', body: undefined });
    expect(mock.calls).toContainEqual({ method: 'GET', url: '/front/school-admin/SCHOOL-1/teachers?search=bob%40x.com&pageSize=50', authorization: 'JWT-ADMIN', body: undefined });
    expect(mock.calls).toContainEqual({ method: 'GET', url: '/licenses/personals?code=LIC1&pageSize=50', authorization: 'JWT-ADMIN', body: undefined });
    // Group lookups are cached per school+code: G1 is looked up once for all rows.
    expect(mock.calls.filter((call) => call.url === '/front/school-admin/SCHOOL-1/groups?search=G1&pageSize=50')).toHaveLength(1);
  });

  it('gives the same results with IMPORT_CONCURRENCY > 1, and verify does not repeat cached lookups', async () => {
    const lines = [HEADER];
    for (let i = 0; i < 40; i++) {
      const kind = i % 7 === 0 ? 'createerr' : i % 5 === 0 ? 'http500' : 'user';
      lines.push(`${kind}${i}@x.com,N${i},L${i},${i % 3 === 0 ? 'Docente' : 'Estudiante'},${i % 4 === 0 ? 'ZZ' : 'G1'},${i % 6 === 0 ? 'EXPIRED' : 'SHARED'},pw`);
    }
    const csv = lines.join('\n');

    const sequential = await post(makeApp(), '/api/import?wait=1', csv, { live: '1' }).expect(200);
    const sequentialVerify = await post(makeApp(), '/api/verify?wait=1', csv).expect(200);
    const seqCalls = mock.calls.length;
    mock.calls.length = 0;

    const parallelApp = makeApp({ IMPORT_CONCURRENCY: '6' });
    const parallel = await post(parallelApp, '/api/import?wait=1', csv, { live: '1' }).expect(200);
    mock.calls.length = 0;
    const parallelVerify = await post(parallelApp, '/api/verify?wait=1', csv).expect(200);

    expect(parallel.body.results).toEqual(sequential.body.results);
    expect(parallel.body.counts).toEqual(sequential.body.counts);
    expect(parallel.body.progress).toEqual({ processed: 40, total: 40 });
    expect(parallelVerify.body.results).toEqual(sequentialVerify.body.results);
    expect(parallelVerify.body.progress).toEqual({ processed: 40, total: 40 });
    expect(mock.calls.filter((call) => call.url.includes('/groups?search=G1'))).toHaveLength(1);
    expect(mock.calls.filter((call) => call.url.includes('/licenses/personals?code=SHARED'))).toHaveLength(1);
    expect(seqCalls).toBeGreaterThan(0);
  });

  it('fails the job with i2c\'s reason when the admin login is rejected', async () => {
    const res = await post(makeApp({ ADMIN_PASSWORD: 'bad' }), '/api/import?wait=1', USERS).expect(502);

    expect(res.body.status).toBe('failed');
    expect(res.body.error).toMatch(/No se pudo iniciar sesión en i2c/);
    expect(res.body.error).toMatch(/Invalid credentials/);
    expect(res.body.results).toBeUndefined();
    expect(res.body.links.report).toBeNull();
    await request(makeApp()).get('/api/jobs/nope').auth(...AUTH).expect(404);
  });

  it('fails the job when i2c is unreachable or answers 500 to the login', async () => {
    const unreachable = await post(makeApp({ BASE_URL: 'http://127.0.0.1:9' }), '/api/import?wait=1', USERS).expect(502);
    expect(unreachable.body.error).toMatch(/No se pudo iniciar sesión en i2c.*ECONNREFUSED/);

    mock.state.down = true;
    const down = await post(makeApp(), '/api/verify?wait=1', USERS).expect(502);
    expect(down.body.status).toBe('failed');
    expect(down.body.error).toMatch(/No se pudo iniciar sesión en i2c/);
  });

  it('records i2c 500s per row (fixed ADMIN_TOKEN, no login) and finishes the job', async () => {
    const app = makeApp({ ADMIN_EMAIL: '', ADMIN_PASSWORD: '', ADMIN_TOKEN: 'JWT-ADMIN' });
    // The school lookup answers; every row call gets a 500.
    mock.state.down = (req) => !req.path.startsWith('/schools-groups');

    const imported = await post(app, '/api/import?wait=1', USERS, { live: '1' }).expect(200);
    expect(imported.body.counts['create-failed']).toBe(6);
    expect(byEmail(imported.body.results)['ana@x.com'].detail).toBe('create-failed("Internal Server Error")');
    expect(mock.calls.some((call) => call.url === '/login')).toBe(false);

    const verified = await post(app, '/api/verify?wait=1', USERS).expect(200);
    expect(verified.body.allOk).toBe(false);
    expect(verified.body.counts.error).toBe(6);
  });

  it('fails the job, writing nothing, when i2c answers 500 to the school lookup too', async () => {
    const app = makeApp({ ADMIN_EMAIL: '', ADMIN_PASSWORD: '', ADMIN_TOKEN: 'JWT-ADMIN' });
    mock.state.down = true;

    for (const path of ['/api/import?wait=1', '/api/verify?wait=1']) {
      const res = await post(app, path, USERS, { live: '1' }).expect(502);
      expect(res.body.status).toBe('failed');
      expect(res.body.error).toMatch(/No se pudo consultar en i2c el colegio del grupo G1 \(GET \/schools-groups\).*No se ha procesado ninguna fila/);
      expect(res.body.results).toBeUndefined();
    }
    expect(mock.calls.every(isLookup)).toBe(true);
  });

  it('reports an admin token that expires after the lookup per row', async () => {
    mock.state.tokenExpired = (req) => !req.path.startsWith('/schools-groups');
    const res = await post(makeApp({ ADMIN_EMAIL: '', ADMIN_PASSWORD: '', ADMIN_TOKEN: 'JWT-ADMIN' }), '/api/import?wait=1', USERS, { live: '1' }).expect(200);
    expect(byEmail(res.body.results)['ana@x.com'].detail).toBe('create-failed(expired JWT)');
  });

  it('fails the job with a token hint when the fixed admin token is already expired', async () => {
    const res = await post(makeApp({ ADMIN_EMAIL: '', ADMIN_PASSWORD: '', ADMIN_TOKEN: 'old' }), '/api/import?wait=1', USERS, { live: '1' }).expect(502);
    expect(res.body.status).toBe('failed');
    expect(res.body.error).toMatch(/GET \/schools-groups\): expired JWT\..*no acepta el token admin/);
    expect(mock.calls.filter(notLookup)).toEqual([]);
  });

  it('times out hung i2c calls per row (HTTP_TIMEOUT_SECONDS) and keeps going', async () => {
    const csv = [HEADER, 'slow@x.com,S,L,Estudiante,G1,L1,pw', 'fast@x.com,F,L,Estudiante,G1,L2,pw'].join('\n');
    const res = await post(makeApp({ HTTP_TIMEOUT_SECONDS: '1' }), '/api/import?wait=1', csv, { live: '1' }).expect(200);

    expect(res.body.results.map((row) => [row.email, row.status, row.detail])).toEqual([
      ['slow@x.com', 'create-unknown', 'create-no-response(timeout of 1000ms exceeded): the user may have been created; re-run this CSV and verify'],
      ['fast@x.com', 'created', 'created+linked-groups(G1); redeemed(L2)']
    ]);
  });

  it('answers 409 while a job runs, exposes progress, then serves reports', async () => {
    const app = makeApp();
    const csv = [HEADER, 'slow@x.com,S,L,Estudiante,G1,L1,pw', 'SLOW@x.com,S2,L,Estudiante,G1,L1,pw'].join('\n');
    const started = await post(app, '/api/import', csv, { live: '1' }).expect(202);
    expect(started.body).toMatchObject({ status: 'running', mode: 'live', counts: null, links: { report: null, duplicates: null } });

    const busy = await post(app, '/api/verify', csv).expect(409);
    expect(busy.body.job.id).toBe(started.body.id);
    await post(app, '/api/import?wait=1', csv).expect(409);
    await request(app).get(`/api/jobs/${started.body.id}/report.csv`).auth(...AUTH).expect(409);
    await request(app).get(`/api/jobs/${started.body.id}/duplicates.csv`).auth(...AUTH).expect(404);

    let job;
    for (let i = 0; i < 100; i++) {
      job = (await request(app).get(`/api/jobs/${started.body.id}`).auth(...AUTH).expect(200)).body;
      if (job.status !== 'running') break;
      expect(job.results).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(job).toMatchObject({ status: 'done', progress: { processed: 1, total: 1 }, counts: { created: 1, 'skipped-duplicate': 1 } });

    const report = await request(app).get(job.links.report).auth(...AUTH).expect(200);
    expect(report.headers['content-disposition']).toMatch(/^attachment; filename="migration_report_live_[0-9TZ-]+\.csv"$/);
    expect(CSV_PARSE.parse(report.text, { bom: true })).toEqual([
      ['email', 'name', 'status', 'detail'],
      ['SLOW@x.com', 'S2', 'skipped-duplicate', 'duplicate-in-file'],
      ['slow@x.com', 'S', 'created', 'created+linked-groups(G1); redeemed(L1)']
    ]);
    const duplicates = await request(app).get(job.links.duplicates).auth(...AUTH).expect(200);
    expect(duplicates.headers['content-disposition']).toMatch(/^attachment; filename="skipped_duplicates_[0-9TZ-]+\.csv"$/);
    expect(CSV_PARSE.parse(duplicates.text, { bom: true })[1]).toEqual(['SLOW@x.com', 'S2', 'duplicate-in-file']);

    // The slot is free again.
    await post(app, '/api/import?wait=1', csv).expect(200);
  });
});
