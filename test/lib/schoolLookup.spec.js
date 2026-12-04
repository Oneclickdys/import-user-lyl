/*
 * School of each group code, asked to i2c (GET /schools-groups).
 */
const AXIOS = require('axios');
const request = require('supertest');
const HTTP_LIB = require('../../lib/librosylibrosHttp');
const IMPORT_LIB = require('../../lib/librosylibrosImport');
const SCHOOL_LOOKUP = require('../../lib/schoolLookup');
const { createApp } = require('../../lib/app');
const { loadConfig } = require('../../lib/config');
const { createMockI2c } = require('../helpers/mockI2c');

const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';
const AUTH = ['sd', 'secret'];

const GROUPS = [
  { guid: 'g1', school_guid: 'SCHOOL-1', school_name: 'Colegio Uno', name: '1º ESO A', code: 'AAA111' },
  { guid: 'g2', school_guid: 'SCHOOL-1', school_name: 'Colegio Uno', name: '1º ESO B', code: 'BBB222' },
  { guid: 'g3', school_guid: 'SCHOOL-2', school_name: 'Colegio Dos', name: '2º ESO A', code: 'CCC333' },
  // Same code in two schools: must not be guessed.
  { guid: 'g4', school_guid: 'SCHOOL-1', school_name: 'Colegio Uno', name: 'Dup 1', code: 'DUP444' },
  { guid: 'g5', school_guid: 'SCHOOL-2', school_name: 'Colegio Dos', name: 'Dup 2', code: 'DUP444' },
  // A group nobody asks for (its NAME contains another group's code): must be ignored.
  { guid: 'g6', school_guid: 'SCHOOL-3', school_name: 'Colegio Tres', name: 'Grupo AAA111 bis', code: 'ZZZ999' }
];

describe('client.findSchoolGroupsByCodes', () => {
  function stubAxios(pages) {
    const calls = [];
    return {
      calls,
      post: jest.fn(),
      get: jest.fn(async (url, config) => {
        calls.push({ url, config });
        return { data: { data: pages[calls.length - 1] } };
      })
    };
  }

  it('sends the codes as one comma-separated `code` (no `search`) with the admin token and keeps only the requested codes (exact: case counts)', async () => {
    const axios = stubAxios([{ left: 0, schoolGroups: [{ code: 'AAA111', school_guid: 'S1' }, { code: 'aaa111', school_guid: 'S4' }, { code: 'ZZZ999', name: 'AAA111 bis', school_guid: 'S3' }, { code: 'BBB222', school_guid: 'S2' }] }]);
    const client = HTTP_LIB.createClient({ axios, baseUrl: 'https://i2c.test/', adminToken: 'jwt' });
    const groups = await client.findSchoolGroupsByCodes(['AAA111', 'BBB222']);
    expect(groups).toEqual([{ code: 'AAA111', school_guid: 'S1' }, { code: 'BBB222', school_guid: 'S2' }]);
    expect(axios.calls).toHaveLength(1);
    expect(axios.calls[0].url).toBe('https://i2c.test/schools-groups');
    expect(axios.calls[0].config.headers).toEqual({ Authorization: 'jwt' });
    expect(axios.calls[0].config.params).toEqual({ code: 'AAA111,BBB222', pageSize: '500', offset: '0' });
  });

  it('pages while i2c reports groups left', async () => {
    const axios = stubAxios([
      { left: 1, schoolGroups: [{ code: 'X1', school_guid: 'S1' }, { code: 'Y', school_guid: 'S9' }] },
      { left: 0, schoolGroups: [{ code: 'X1', school_guid: 'S2' }] }
    ]);
    const client = HTTP_LIB.createClient({ axios, adminToken: 'jwt' });
    const groups = await client.findSchoolGroupsByCodes(['X1'], { pageSize: 2 });
    expect(groups.map((g) => g.school_guid)).toEqual(['S1', 'S2']);
    expect(axios.calls[1].config.params.offset).toBe('2');
  });

  it('keeps a group repeated on two pages (same guid) only once, so its code is neither ambiguous nor counted twice', async () => {
    // i2c orders by name then guid; a group inserted between two page requests
    // shifts the rows, and the last group of page 1 comes back first on page 2.
    const axios = stubAxios([
      { left: 2, schoolGroups: [{ guid: 'g1', code: 'X1', school_guid: 'S1' }, { guid: 'g2', code: 'Y1', school_guid: 'S2' }] },
      { left: 0, schoolGroups: [{ guid: 'g2', code: 'Y1', school_guid: 'S2' }, { guid: 'g3', code: 'Z1', school_guid: 'S3' }] }
    ]);
    const client = HTTP_LIB.createClient({ axios, adminToken: 'jwt' });
    const groups = await client.findSchoolGroupsByCodes(['X1', 'Y1', 'Z1'], { pageSize: 2 });
    expect(groups.map((g) => g.guid)).toEqual(['g1', 'g2', 'g3']);
    expect(axios.calls.map((c) => c.config.params.offset)).toEqual(['0', '2']);
  });

  it('a repeated guid is dropped even when the second copy carries another school (first one wins)', async () => {
    const axios = stubAxios([
      { left: 1, schoolGroups: [{ guid: 'g1', code: 'X1', school_guid: 'S1' }] },
      { left: 0, schoolGroups: [{ guid: 'g1', code: 'X1', school_guid: 'S2' }] }
    ]);
    const client = HTTP_LIB.createClient({ axios, adminToken: 'jwt' });
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['X1'] });
    expect(Object.assign({}, out.schoolMap)).toEqual({ X1: 'S1' });
    expect(out.stats).toMatchObject({ found: 1, ambiguous: 0 });
  });

  it('different guids with the same code are all kept: the code is still ambiguous across pages', async () => {
    const axios = stubAxios([
      { left: 1, schoolGroups: [{ guid: 'g1', code: 'X1', school_guid: 'S1' }] },
      { left: 0, schoolGroups: [{ guid: 'g2', code: 'X1', school_guid: 'S2' }] }
    ]);
    const client = HTTP_LIB.createClient({ axios, adminToken: 'jwt' });
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['X1'] });
    expect(Object.assign({}, out.notes)).toEqual({ X1: 'group-code-in-several-schools(S1|S2)' });
  });

  it('groups without guid are never deduped (same page or across pages)', async () => {
    const axios = stubAxios([
      { left: 2, schoolGroups: [{ code: 'X1', school_guid: 'S1' }, { code: 'X1', school_guid: 'S1' }, { guid: '', code: 'X1', school_guid: 'S1' }] },
      { left: 0, schoolGroups: [{ code: 'X1', school_guid: 'S1' }, { guid: null, code: 'X1', school_guid: 'S2' }] }
    ]);
    const client = HTTP_LIB.createClient({ axios, adminToken: 'jwt' });
    const groups = await client.findSchoolGroupsByCodes(['X1']);
    expect(groups).toHaveLength(5);
    expect(groups.map((g) => g.school_guid)).toEqual(['S1', 'S1', 'S1', 'S1', 'S2']);
  });

  it('fails on an unexpected payload instead of reporting "not found"', async () => {
    const axios = stubAxios([{ rows: [] }]);
    const client = HTTP_LIB.createClient({ axios, adminToken: 'jwt' });
    await expect(client.findSchoolGroupsByCodes(['X1'])).rejects.toThrow(/sin schoolGroups/);
  });
});

describe('resolveFromI2c', () => {
  function fakeClient(table, failOn) {
    const asked = [];
    return {
      asked,
      requests: [],
      findSchoolGroupsByCodes: async function (codes) {
        this.requests.push(codes.slice());
        codes.forEach((code) => asked.push(code));
        if (codes.includes(failOn)) {
          const err = new Error('Request failed with status code 500');
          err.response = { status: 500, data: { error: 'boom' } };
          throw err;
        }
        return table.filter((g) => codes.includes(g.code));
      }
    };
  }

  it('builds the map and explains every unresolved code', async () => {
    const client = fakeClient(GROUPS);
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['AAA111', 'CCC333', 'DUP444', 'NOPE00', "x' OR '1'='1"], concurrency: 3 });
    expect(out.schoolMap).toEqual({ AAA111: 'SCHOOL-1', CCC333: 'SCHOOL-2' });
    expect(out.notes).toEqual({
      DUP444: 'group-code-in-several-schools(SCHOOL-1|SCHOOL-2)',
      NOPE00: 'group-code-not-found-in-i2c',
      "x' OR '1'='1": 'invalid-group-code'
    });
    expect(out.stats).toMatchObject({ codes: 5, requests: 1, found: 2, notFound: 1, ambiguous: 1, invalid: 1 });
    // The invalid code never reaches i2c; the other four go in one request.
    expect(client.requests).toEqual([['AAA111', 'CCC333', 'DUP444', 'NOPE00']]);
  });

  it('fails the whole lookup when i2c errors, with a hint about the fix', async () => {
    const client = fakeClient(GROUPS, 'CCC333');
    await expect(SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['AAA111', 'CCC333'] })).rejects.toThrow(/de los grupos AAA111, CCC333 \(GET \/schools-groups\).*i2c_v2 PR 964.*No se ha procesado ninguna fila/);
    await expect(SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['AAA111', 'CCC333'], batchSize: 1 })).rejects.toThrow(/del grupo CCC333 \(GET \/schools-groups\)/);
  });

  it('stops asking once cancelled', async () => {
    const client = fakeClient(GROUPS);
    let n = 0;
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['AAA111', 'BBB222', 'CCC333'], batchSize: 1, isCancelled: () => n++ > 0 });
    expect(client.asked).toEqual(['AAA111']);
    expect(out.stats.cancelled).toBe(true);
  });

  it('verify matches group codes exactly (case counts, surrounding spaces do not), like i2c', () => {
    const VERIFY_LIB = require('../../lib/librosylibrosVerify');
    expect(VERIFY_LIB.findGroupByCode([{ code: '24FvM8', guid: 'g' }], ' 24fvm8 ')).toBeNull();
    expect(VERIFY_LIB.findGroupByCode([{ code: '24FvM8', guid: 'g' }], ' 24FvM8 ')).toEqual({ code: '24FvM8', guid: 'g' });
  });

  it('collects the distinct codes of valid rows only', () => {
    const csv = [HEADER, 'a@x.com,A,B,Estudiante,"AAA111, BBB222",L1,pw', 'b@x.com,A,B,Estudiante,AAA111,L2,pw', 'c@x.com,A,B,Conserje,CCC333,L3,pw'].join('\n');
    expect(SCHOOL_LOOKUP.collectGroupCodes(IMPORT_LIB.parseCsv(csv))).toEqual(['AAA111', 'BBB222']);
  });
});

describe('service against a fake i2c: schools from GET /schools-groups', () => {
  let mock;
  let baseUrl;

  beforeEach(async () => {
    mock = createMockI2c();
    mock.state.schoolGroups = GROUPS.slice();
    baseUrl = await mock.start();
  });

  afterEach(() => mock.stop());

  function makeApp(env) {
    const config = loadConfig(Object.assign({ APP_USERS: 'sd:secret', ADMIN_EMAIL: 'admin@mock', ADMIN_PASSWORD: 'good', BASE_URL: baseUrl }, env));
    return createApp({ config, axios: AXIOS.create({ timeout: config.httpTimeoutMs, proxy: false }), log: () => {} });
  }

  const USERS = [
    HEADER,
    'ana@x.com,Ana,Uno,Estudiante,AAA111,LIC1,pw',
    'bob@x.com,Bob,Dos,Profesor,"AAA111, BBB222",LIC2,pw',
    'cai@x.com,Cai,Tres,Estudiante,CCC333,LIC3,pw',
    'dup@x.com,Dup,Code,Estudiante,DUP444,LIC4,pw',
    'nope@x.com,No,Pe,Estudiante,NOPE00,LIC5,pw'
  ].join('\n');

  function schoolsGroupsCalls() {
    return mock.calls.filter((c) => c.url.startsWith('/schools-groups'));
  }

  it('resolves each code once in i2c and creates users in the right school', async () => {
    const app = makeApp();
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).field('live', '1').attach('file', Buffer.from(USERS), 'u.csv').expect(200);
    const by = Object.fromEntries(res.body.results.map((r) => [r.email, r]));
    expect(by['ana@x.com'].status).toBe('created');
    expect(by['bob@x.com'].status).toBe('created');
    expect(by['cai@x.com'].status).toBe('created');
    expect(by['dup@x.com']).toMatchObject({ status: 'school-not-mapped' });
    expect(by['dup@x.com'].detail).toContain('DUP444: group-code-in-several-schools');
    expect(by['nope@x.com'].detail).toContain('NOPE00: group-code-not-found-in-i2c');
    expect(mock.state.users['SCHOOL-1|ana@x.com']).toBeTruthy();
    expect(mock.state.users['SCHOOL-2|cai@x.com']).toBeTruthy();
    // One request for every code; AAA111 appears twice in the CSV but is asked once.
    expect(schoolsGroupsCalls().map((c) => new URL('http://x' + c.url).searchParams.get('code'))).toEqual(['AAA111,BBB222,CCC333,DUP444,NOPE00']);
    expect(res.body.schoolSource).toBeUndefined();
    expect(res.body.schoolLookup).toEqual({ codes: 5, requests: 1, found: 3, notFound: 1, noSchool: 0, ambiguous: 1, invalid: 0, tooMany: 0, cancelled: false });
    expect(res.body.schoolLookup).toMatchObject({ codes: 5, found: 3, notFound: 1, ambiguous: 1 });
  });

  it('gives the same answer against an i2c that ignores `code` and returns every group (the client keeps only the requested codes)', async () => {
    mock.state.schoolsGroupsMode = 'legacy';
    const app = makeApp();
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', Buffer.from(USERS), 'u.csv').expect(200);
    const by = Object.fromEntries(res.body.results.map((r) => [r.email, r]));
    expect(by['ana@x.com'].detail).toContain('in school(SCHOOL-1)');
    expect(by['cai@x.com'].detail).toContain('in school(SCHOOL-2)');
    expect(by['dup@x.com'].detail).toContain('DUP444: group-code-in-several-schools');
    expect(by['nope@x.com'].detail).toContain('NOPE00: group-code-not-found-in-i2c');
    expect(res.body.schoolLookup).toMatchObject({ requests: 1, found: 3, notFound: 1, ambiguous: 1 });
  });

  it.each([
    ['broken', 500],
    ['missing', 404]
  ])('fails the job without writing anything when /schools-groups is %s', async (mode) => {
    mock.state.schoolsGroupsMode = mode;
    const app = makeApp();
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).field('live', '1').attach('file', Buffer.from(USERS), 'u.csv').expect(502);
    expect(res.body.status).toBe('failed');
    expect(res.body.error).toMatch(/GET \/schools-groups/);
    expect(res.body.error).toMatch(/i2c_v2 PR 964/);
    expect(res.body.error).not.toMatch(/Mapa CSV/);
    expect(mock.calls.filter((c) => c.method === 'POST' && c.url !== '/login')).toEqual([]);
  });

  it('verifies with the school from i2c too', async () => {
    const app = makeApp();
    await request(app).post('/api/import?wait=1').auth(...AUTH).field('live', '1').attach('file', Buffer.from(USERS), 'u.csv').expect(200);
    const res = await request(app).post('/api/verify?wait=1').auth(...AUTH).attach('file', Buffer.from(USERS), 'u.csv').expect(200);
    const by = Object.fromEntries(res.body.results.map((r) => [r.email, r]));
    expect(by['ana@x.com'].status).toBe('ok');
    expect(by['cai@x.com'].status).toBe('ok');
    expect(by['nope@x.com'].status).toBe('school-not-mapped');
  });
});
