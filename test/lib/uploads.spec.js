/*
 * Upload handling, auth and report downloads of the HTTP service, with a
 * stubbed axios (no network).
 */
const request = require('supertest');
const CSV_PARSE = require('csv-parse/sync');
const { createApp } = require('../../lib/app');
const { loadConfig } = require('../../lib/config');

const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';
const ROW = 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw';
const MAP = 'code,school_guid\nG1,SCHOOL-1\n';
const AUTH = ['sd', 'secret'];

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
    async get() {
      return { data: { data: null } };
    }
  };
}

function setup(env) {
  const config = loadConfig(Object.assign({ APP_USERS: 'sd:secret,otro:p:w', ADMIN_TOKEN: 'jwt', BASE_URL: 'https://i2c.test' }, env));
  const axios = makeAxios();
  return { app: createApp({ config, axios, log: () => {} }), axios };
}

function upload(app, path, content, options) {
  const opts = options || {};
  const req = request(app)
    .post(path)
    .auth(...AUTH)
    .attach('file', Buffer.isBuffer(content) ? content : Buffer.from(content), opts.fileName || 'u.csv');
  if (opts.map !== null) {
    req.attach('schoolMap', Buffer.isBuffer(opts.map) ? opts.map : Buffer.from(opts.map === undefined ? MAP : opts.map), 'map.csv');
  }
  Object.keys(opts.fields || {}).forEach((key) => req.field(key, opts.fields[key]));
  return req;
}

describe('auth', () => {
  it('rejects malformed, wrong and prototype-named credentials', async () => {
    const { app } = setup();
    const basic = (raw) => 'Basic ' + Buffer.from(raw).toString('base64');

    for (const header of ['Basic', 'Basic !!!', 'Bearer ' + Buffer.from('sd:secret').toString('base64'), basic('sd'), basic('sd:'), basic(':secret'), basic('SD:secret'), basic('sd:secret '), basic('__proto__:x'), basic('constructor:'), basic('toString:function toString() { [native code] }')]) {
      const res = await request(app).get('/api/jobs').set('Authorization', header).expect(401);
      expect(res.headers['www-authenticate']).toMatch(/^Basic /);
    }
    for (const path of ['/', '/api/config', '/api/jobs', '/api/jobs/x', '/api/jobs/x/report.csv', '/api/jobs/x/duplicates.csv']) {
      await request(app).get(path).expect(401);
    }
    await request(app).post('/api/import').attach('file', Buffer.from(HEADER + '\n' + ROW), 'u.csv').expect(401);
    await request(app).post('/api/verify').attach('file', Buffer.from(HEADER + '\n' + ROW), 'u.csv').expect(401);
  });

  it('accepts every configured user (passwords may contain ":") and reports who is logged in', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/config').auth('otro', 'p:w').expect(200);
    expect(res.body).toEqual({ baseUrl: 'https://i2c.test', concurrency: 1, defaultChangePassword: 1, maxUploadMb: 5, user: 'otro' });
  });

  it('only skips auth with ALLOW_NO_AUTH=1', async () => {
    await request(setup({ APP_USERS: '' }).app).get('/api/config').expect(401);
    const res = await request(setup({ APP_USERS: '', ALLOW_NO_AUTH: '1' }).app).get('/api/config').expect(200);
    expect(res.body.user).toBe('anonymous');
  });

  it('does not serve files outside the form', async () => {
    const { app } = setup();
    for (const path of ['/server.js', '/package.json', '/.env', '/lib/app.js', '/data/schoolMap.csv']) {
      await request(app).get(path).auth(...AUTH).expect(404);
    }
  });

  it('sets hardening headers and blocks cross-site POSTs (CSRF with cached Basic credentials)', async () => {
    const { app, axios } = setup();
    const page = await request(app).get('/').auth(...AUTH).expect(200);
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect((await request(app).get('/api/jobs').auth(...AUTH)).headers['cache-control']).toBe('no-store');

    const blocked = await upload(app, '/api/import?wait=1', HEADER + '\n' + ROW, { fields: { live: '1' } }).set('Sec-Fetch-Site', 'cross-site').expect(403);
    expect(blocked.body.error).toMatch(/otro sitio/);
    expect(axios.calls).toEqual([]);
    await upload(app, '/api/import?wait=1', HEADER + '\n' + ROW).set('Sec-Fetch-Site', 'same-origin').expect(200);
  });
});

describe('uploads', () => {
  it('answers 400 (not 500) with a readable message for files it cannot use', async () => {
    const { app } = setup({ MAX_UPLOAD_MB: '1' });
    const cases = [
      ['malformed users CSV', upload(app, '/api/import', HEADER + '\na@x.com,"unterminated,b,Estudiante,G1,L,pw\n'), /CSV de usuarios no se puede leer.*line 2/],
      ['malformed school map', upload(app, '/api/import', HEADER + '\n' + ROW, { map: 'code,school_guid\n"G1,S1\n' }), /mapa de colegios no se puede leer/],
      ['xlsx as users file', upload(app, '/api/verify', Buffer.from('PK\u0003\u0004....')), /Excel/],
      ['xlsx as school map', upload(app, '/api/import', HEADER + '\n' + ROW, { map: Buffer.from('PK\u0003\u0004....') }), /mapa de colegios parece un Excel/],
      ['empty users file', upload(app, '/api/import', ''), /no tiene filas de datos/],
      ['header only', upload(app, '/api/import', HEADER + '\r\n'), /no tiene filas de datos/],
      ['empty school map', upload(app, '/api/import', HEADER + '\n' + ROW, { map: '' }), /mapa de colegios está vacío/],
      ['header-only school map', upload(app, '/api/verify', HEADER + '\n' + ROW, { map: 'code,school_guid\n' }), /mapa de colegios está vacío/],
      ['one-column school map', upload(app, '/api/import', HEADER + '\n' + ROW, { map: 'code\nG1\nG2\n' }), /mapa de colegios está vacío/],
      ['too large', upload(app, '/api/import', Buffer.alloc(1024 * 1024 + 10, 'a')), /supera el máximo de 1 MB/],
      ['too large school map', upload(app, '/api/import', HEADER + '\n' + ROW, { map: Buffer.alloc(1024 * 1024 + 10, 'a') }), /supera el máximo de 1 MB/],
      ['unexpected file field', request(app).post('/api/import').auth(...AUTH).attach('other', Buffer.from(ROW), 'u.csv'), /Campo de archivo no reconocido \("other"\)/],
      ['file sent as a text field', request(app).post('/api/import').auth(...AUTH).field('file', ROW), /Falta el CSV/],
      ['not multipart', request(app).post('/api/import').auth(...AUTH).send({ file: 'x' }), /Falta el CSV/]
    ];
    for (const [name, req, pattern] of cases) {
      const res = await req;
      expect([name, res.status]).toEqual([name, 400]);
      expect(res.body.error).toMatch(pattern);
    }
    // None of those started a job.
    expect((await request(app).get('/api/jobs').auth(...AUTH)).body).toEqual([]);
  });

  it('falls back to the bundled school map and reports when it is unreadable', async () => {
    const bundled = await upload(setup().app, '/api/import?wait=1', HEADER + '\na@x.com,Ann,Lee,Estudiante,24FvM8,L1,pw', { map: null }).expect(200);
    expect(bundled.body.results[0].detail).toContain('in school(84e63240-7a5a-11f1-8903-bb824ed24bc0)');

    const missing = await upload(setup({ SCHOOL_MAP_PATH: '/nonexistent/map.csv' }).app, '/api/import', HEADER + '\n' + ROW, { map: null }).expect(500);
    expect(missing.body.error).toMatch(/No se pudo leer el mapa/);
  });

  it('handles the CSV shapes Excel produces', async () => {
    const { app } = setup();
    const semi = [HEADER.replace(/,/g, ';') + ';;', 'begona@x.com;Begoña;Núñez;Estudiante;G1;L1;señal;;', 'multi@x.com;Mu;Lti;Docente;G1,G2;L2;;;'].join('\r\n');
    const expected = [
      ['begona@x.com', 'Begoña', 'dry-run'],
      ['multi@x.com', 'Mu', 'dry-run']
    ];
    const variants = {
      'utf-8': Buffer.from(semi, 'utf8'),
      'utf-8 with BOM': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(semi, 'utf8')]),
      'windows-1252': Buffer.from(semi, 'latin1'),
      'utf-16le with BOM': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(semi, 'utf16le')]),
      'leading blank lines': Buffer.from('\r\n\r\n' + semi, 'utf8'),
      'CR-only line endings': Buffer.from(semi.replace(/\r\n/g, '\r'), 'utf8')
    };
    for (const name of Object.keys(variants)) {
      const res = await upload(app, '/api/import?wait=1', variants[name], { map: 'code;school_guid;\r\nG1;SCHOOL-1;\r\n' }).expect(200);
      expect([name, res.body.results.map((row) => [row.email, row.name, row.status])]).toEqual([name, expected]);
      expect(res.body.results[1].detail).toBe('would-create+link-groups(G1,G2) in school(SCHOOL-1); would-redeem(L2)');
    }
  });

  it('keeps accents in the uploaded file name', async () => {
    const res = await upload(setup().app, '/api/import?wait=1', HEADER + '\n' + ROW, { fileName: 'año_niños.csv' }).expect(200);
    expect(res.body.fileName).toBe('año_niños.csv');
  });

  it('treats live and changePassword as off/default unless clearly set', async () => {
    const run = async (fields, env) => {
      const { app, axios } = setup(env);
      const res = await upload(app, '/api/import?wait=1', HEADER + '\n' + ROW, { fields }).expect(200);
      const batch = axios.calls.find((call) => call[1].includes('/front/school-admin/'));
      return [res.body.mode, batch ? batch[2].users[0].change_password : null];
    };
    expect(await run({})).toEqual(['dry-run', null]);
    expect(await run({ live: '0' })).toEqual(['dry-run', null]);
    expect(await run({ live: 'false' })).toEqual(['dry-run', null]);
    expect(await run({ live: '1' })).toEqual(['live', 1]);
    expect(await run({ live: 'true', changePassword: '' })).toEqual(['live', 1]);
    expect(await run({ live: 'on', changePassword: '0' })).toEqual(['live', 0]);
    expect(await run({ live: '1', changePassword: '1' }, { CHANGE_PASSWORD: '0' })).toEqual(['live', 1]);
    expect(await run({ live: '1' }, { CHANGE_PASSWORD: '0' })).toEqual(['live', 0]);
  });

  it('never runs a verify as live', async () => {
    const { app, axios } = setup();
    const res = await upload(app, '/api/verify?wait=1', HEADER + '\n' + ROW, { fields: { live: '1' } }).expect(200);
    expect(res.body.mode).toBe('verify');
    expect(axios.calls).toEqual([]);
  });
});

describe('reports', () => {
  const NASTY = [
    HEADER,
    '"a,b@x.com","Li""ne\nbreak, comma",L,Estudiante,G1,"L,1",pw',
    '"=HYPERLINK(""http://evil"")@x.com",+cmd|calc,L,Estudiante,G1,L2,pw',
    '<img src=x onerror=alert(1)>@x.com,<script>alert(2)</script>,L,Conserje,G1,L3,pw',
    '-dup@x.com,@First,L,Estudiante,G1,L4,pw',
    '-DUP@x.com,-Second,L,Estudiante,G1,L4,pw'
  ].join('\n');

  it('escapes CSV fields and neutralizes spreadsheet formulas in downloads', async () => {
    const { app } = setup();
    const job = (await upload(app, '/api/import?wait=1', NASTY).expect(200)).body;

    // The JSON API returns the data untouched (the page escapes it when rendering).
    expect(job.results.map((row) => row.email)).toEqual(['-DUP@x.com', 'a,b@x.com', '=HYPERLINK("http://evil")@x.com', '<img src=x onerror=alert(1)>@x.com', '-dup@x.com']);

    const report = await request(app).get(job.links.report).auth(...AUTH).expect(200);
    expect(report.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(report.headers['content-disposition']).toMatch(/^attachment; filename="migration_report_dry-run_[0-9TZ-]+\.csv"$/);
    expect(report.headers['x-content-type-options']).toBe('nosniff');
    expect(report.text.charCodeAt(0)).toBe(0xfeff);
    const rows = CSV_PARSE.parse(report.text, { bom: true });
    expect(rows.every((row) => row.length === 4)).toBe(true);
    expect(rows.map((row) => row.slice(0, 3))).toEqual([
      ['email', 'name', 'status'],
      ["'-DUP@x.com", "'-Second", 'skipped-duplicate'],
      ['a,b@x.com', 'Li"ne\nbreak, comma', 'dry-run'],
      ['\'=HYPERLINK("http://evil")@x.com', "'+cmd|calc", 'dry-run'],
      ['<img src=x onerror=alert(1)>@x.com', '<script>alert(2)</script>', 'skipped-unknown-role'],
      ["'-dup@x.com", "'@First", 'dry-run']
    ]);
    expect(rows[2][3]).toBe('would-create+link-groups(G1) in school(SCHOOL-1); would-redeem(L,1)');

    const duplicates = CSV_PARSE.parse((await request(app).get(job.links.duplicates).auth(...AUTH).expect(200)).text, { bom: true });
    expect(duplicates).toEqual([
      ['email', 'name', 'detail'],
      ["'-DUP@x.com", "'-Second", 'duplicate-in-file']
    ]);
  });

  it('names verify reports and has no duplicates file when there are none', async () => {
    const { app } = setup();
    const verify = (await upload(app, '/api/verify?wait=1', HEADER + '\n' + ROW).expect(200)).body;
    const report = await request(app).get(verify.links.report).auth(...AUTH).expect(200);
    expect(report.headers['content-disposition']).toMatch(/^attachment; filename="verification_report_verify_[0-9TZ-]+\.csv"$/);
    await request(app).get(`/api/jobs/${verify.id}/duplicates.csv`).auth(...AUTH).expect(404);

    const clean = (await upload(app, '/api/import?wait=1', HEADER + '\n' + ROW).expect(200)).body;
    expect(clean.links.duplicates).toBeNull();
    await request(app).get(`/api/jobs/${clean.id}/duplicates.csv`).auth(...AUTH).expect(404);

    for (const path of ['/api/jobs/nope', '/api/jobs/nope/report.csv', '/api/jobs/nope/duplicates.csv']) {
      await request(app).get(path).auth(...AUTH).expect(404);
    }
  });

  it('lists jobs newest first without per-row results, for every user', async () => {
    const { app } = setup();
    await upload(app, '/api/import?wait=1', HEADER + '\n' + ROW, { fileName: 'one.csv' }).expect(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await upload(app, '/api/verify?wait=1', HEADER + '\n' + ROW, { fileName: 'two.csv' }).expect(200);

    const list = (await request(app).get('/api/jobs').auth('otro', 'p:w').expect(200)).body;
    expect(list.map((job) => [job.fileName, job.mode, job.status, job.user, job.results])).toEqual([
      ['two.csv', 'verify', 'done', 'sd', undefined],
      ['one.csv', 'dry-run', 'done', 'sd', undefined]
    ]);
  });
});

describe('web form', () => {
  it('escapes everything it renders from the API', async () => {
    const html = (await request(setup().app).get('/').auth(...AUTH).expect(200)).text;
    // Every value interpolated into innerHTML goes through esc(); guard the
    // spots fed by CSV content, file names and server errors.
    for (const snippet of ['esc(r.email)', 'esc(r.name)', 'esc(r.detail)', 'esc(j.fileName)', 'esc(j.user)', 'esc(job.error)', 'esc(res.body.error']) {
      expect(html).toContain(snippet);
    }
    expect(html).toContain("$('jobTitle').textContent");
  });
});
