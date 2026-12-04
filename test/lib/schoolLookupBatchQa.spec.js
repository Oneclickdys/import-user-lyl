'use strict';

/*
 * QA pass of the batched school lookup: the school of the group codes is
 * asked with GET /schools-groups?code=A,B,C, 100 codes per request, instead
 * of one request per code. Only in-process servers on 127.0.0.1 are
 * contacted. A test whose name starts with "BUG:" is an open finding.
 */

const AXIOS = require('axios');
const EXPRESS = require('express');
const request = require('supertest');
const HTTP_LIB = require('../../lib/librosylibrosHttp');
const SCHOOL_LOOKUP = require('../../lib/schoolLookup');
const { createApp } = require('../../lib/app');
const { loadConfig } = require('../../lib/config');
const { createMockI2c } = require('../helpers/mockI2c');
const { schoolGroupsFrom } = require('../helpers/schools');

const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';
const AUTH = ['sd', 'secret'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const lookups = (calls) => calls.filter((c) => c.url.startsWith('/schools-groups'));
const writes = (calls) => calls.filter((c) => c.method !== 'GET' && c.url !== '/login');
const query = (call) => new URL('http://x' + call.url).searchParams;
const codesOfCall = (call) => query(call).get('code').split(',');

/** n distinct valid codes: P0000, P0001... */
function codes(n, prefix) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push((prefix || 'C') + String(i).padStart(4, '0'));
  }
  return out;
}

/**
 * Fake HTTP client that knows a { code: schoolGuid } table and records each
 * request. `behaviour(index, codes)` may throw or delay a given request.
 */
function fakeClient(table, behaviour) {
  const client = {
    requests: [],
    inFlight: 0,
    maxInFlight: 0,
    async findSchoolGroupsByCodes(batch) {
      const index = client.requests.length;
      client.requests.push(batch.slice());
      client.inFlight++;
      client.maxInFlight = Math.max(client.maxInFlight, client.inFlight);
      try {
        if (behaviour) {
          await behaviour(index, batch);
        }
        return batch.filter((code) => Object.prototype.hasOwnProperty.call(table, code)).map((code) => ({ code, school_guid: table[code] }));
      } finally {
        client.inFlight--;
      }
    }
  };
  return client;
}

function tableFor(list, school) {
  const table = {};
  list.forEach((code) => {
    table[code] = school || 'SCHOOL-1';
  });
  return table;
}

function serverError(status) {
  const err = new Error('Request failed with status code ' + (status || 500));
  err.response = { status: status || 500, data: { error: 'boom' } };
  return err;
}

function tooMany() {
  const err = new Error('demasiados resultados');
  err.tooManyResults = true;
  return err;
}

/** Real HTTP client pointed at an in-process i2c. */
function realClient(baseUrl) {
  return HTTP_LIB.createClient({ axios: AXIOS.create({ timeout: 5000, proxy: false }), baseUrl, adminToken: 'JWT-ADMIN' });
}

function makeApp(baseUrl, env) {
  const config = loadConfig(Object.assign({ APP_USERS: 'sd:secret', ADMIN_EMAIL: 'admin@mock', ADMIN_PASSWORD: 'good', BASE_URL: baseUrl }, env));
  return createApp({ config, axios: AXIOS.create({ timeout: config.httpTimeoutMs, proxy: false }), log: () => {} });
}

function usersCsv(list) {
  return Buffer.from([HEADER].concat(list.map((code, i) => `u${i}@x.com,N${i},L${i},${i % 2 ? 'Docente' : 'Estudiante'},${code},LIC${i},pw`)).join('\n'));
}

describe('batches: how many requests', () => {
  it('uses 100 codes per request by default', () => {
    expect(SCHOOL_LOOKUP.BATCH_SIZE).toBe(100);
  });

  it.each([
    [0, []],
    [1, [1]],
    [99, [99]],
    [100, [100]],
    [101, [100, 1]],
    [200, [100, 100]],
    [250, [100, 100, 50]]
  ])('%i codes -> requests of %j codes', async (n, sizes) => {
    const list = codes(n);
    const client = fakeClient(tableFor(list));
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list });
    expect(client.requests.map((r) => r.length)).toEqual(sizes);
    expect(out.stats).toEqual({ codes: n, requests: sizes.length, found: n, notFound: 0, noSchool: 0, ambiguous: 0, invalid: 0, tooMany: 0, cancelled: false });
    // Every code is sent exactly once, in order.
    expect([].concat(...client.requests)).toEqual(list);
    expect(Object.keys(out.schoolMap)).toHaveLength(n);
  });

  it('options.batchSize overrides the size; 0 / undefined fall back to 100', async () => {
    const list = codes(7);
    const small = fakeClient(tableFor(list));
    await SCHOOL_LOOKUP.resolveFromI2c({ client: small, codes: list, batchSize: 3 });
    expect(small.requests.map((r) => r.length)).toEqual([3, 3, 1]);
    const zero = fakeClient(tableFor(list));
    await SCHOOL_LOOKUP.resolveFromI2c({ client: zero, codes: list, batchSize: 0 });
    expect(zero.requests.map((r) => r.length)).toEqual([7]);
  });

  it('invalid codes do not take room in a batch: 100 valid + 30 invalid is one request', async () => {
    const valid = codes(100);
    const invalid = codes(30).map((code) => code + ' x');
    const mixed = [];
    valid.forEach((code, i) => {
      mixed.push(code);
      if (invalid[i]) {
        mixed.push(invalid[i]);
      }
    });
    const client = fakeClient(tableFor(valid));
    const progress = [];
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: mixed, onProgress: (p) => progress.push(p) });
    expect(client.requests).toEqual([valid]);
    expect(out.stats).toMatchObject({ codes: 130, requests: 1, found: 100, invalid: 30 });
    invalid.forEach((code) => expect(out.notes[code]).toBe('invalid-group-code'));
    // Invalid codes are counted first (before any request), then the batch.
    expect(progress).toEqual([
      { processed: 30, total: 130 },
      { processed: 130, total: 130 }
    ]);
  });

  it('only invalid codes: no request at all', async () => {
    const client = fakeClient({});
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['a b', "x' OR '1'='1", 'A,B', 'AÑO1', ''] });
    expect(client.requests).toEqual([]);
    expect(out.stats).toMatchObject({ codes: 5, requests: 0, invalid: 5 });
  });

  it('a code with a comma is invalid, so it can never split into two codes in the list', async () => {
    expect(SCHOOL_LOOKUP.isValidGroupCode('A,B')).toBe(false);
    const client = fakeClient({ A: 'S1', B: 'S2' });
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['A,B', 'A'] });
    expect(client.requests).toEqual([['A']]);
    expect(out.notes['A,B']).toBe('invalid-group-code');
  });
});

describe('batches: matching the answer to the codes', () => {
  function stubAxios(groups) {
    const calls = [];
    return {
      calls,
      post: jest.fn(),
      get: async (url, config) => {
        calls.push(config.params);
        return { data: { data: { left: 0, schoolGroups: groups } } };
      }
    };
  }
  const clientFor = (axios) => HTTP_LIB.createClient({ axios, adminToken: 't' });

  it('CSV codes that differ only in case go in the same request as separate codes, each with its own answer', async () => {
    const axios = stubAxios([{ code: 'Aaa111', school_guid: 'S1' }, { code: 'aaa111', school_guid: 'S2' }]);
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: clientFor(axios), codes: ['aaa111', 'AAA111', 'Aaa111'] });
    expect(axios.calls.map((p) => p.code)).toEqual(['aaa111,AAA111,Aaa111']);
    expect(Object.assign({}, out.schoolMap)).toEqual({ aaa111: 'S2', Aaa111: 'S1' });
    expect(Object.assign({}, out.notes)).toEqual({ AAA111: 'group-code-not-found-in-i2c' });
    expect(out.stats).toMatchObject({ codes: 3, requests: 1, found: 2, notFound: 1, ambiguous: 0 });
  });

  it('a CSV code `abc` against i2c `ABC` is group-code-not-found-in-i2c', async () => {
    const axios = stubAxios([{ code: 'ABC', school_guid: 'S1' }]);
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: clientFor(axios), codes: ['abc'] });
    expect(Object.assign({}, out.schoolMap)).toEqual({});
    expect(Object.assign({}, out.notes)).toEqual({ abc: 'group-code-not-found-in-i2c' });
    expect(out.stats).toMatchObject({ codes: 1, found: 0, notFound: 1 });
  });

  it('the i2c code may differ in surrounding spaces only: case and accents count (utf8_bin)', async () => {
    const axios = stubAxios([
      { code: ' AAA111 ', school_guid: 'S1' },
      { code: ' aáa111 ', school_guid: 'S7' },
      { code: 'ESO-1Ñ', school_guid: 'S8' },
      { code: 'ESO-1N', school_guid: 'S2' }
    ]);
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: clientFor(axios), codes: ['AAA111', 'eso-1n', 'ESO-1N', 'aaa111'] });
    expect(Object.assign({}, out.schoolMap)).toEqual({ AAA111: 'S1', 'ESO-1N': 'S2' });
    expect(Object.assign({}, out.notes)).toEqual({ 'eso-1n': 'group-code-not-found-in-i2c', aaa111: 'group-code-not-found-in-i2c' });
  });

  it('two i2c groups whose codes differ only in case, in different schools, are two different codes, not an ambiguous one', async () => {
    const axios = stubAxios([
      { code: 'AAA111', school_guid: 'S1' },
      { code: 'aaa111', school_guid: 'S2' },
      { code: 'BBB222', school_guid: 'S1' }
    ]);
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: clientFor(axios), codes: ['AAA111', 'BBB222'] });
    expect(Object.assign({}, out.schoolMap)).toEqual({ AAA111: 'S1', BBB222: 'S1' });
    expect(Object.assign({}, out.notes)).toEqual({});
    const both = await SCHOOL_LOOKUP.resolveFromI2c({ client: clientFor(axios), codes: ['AAA111', 'aaa111'] });
    expect(Object.assign({}, both.schoolMap)).toEqual({ AAA111: 'S1', aaa111: 'S2' });
    expect(both.stats).toMatchObject({ found: 2, ambiguous: 0 });
  });

  it('a code in two schools inside a batch is ambiguous without touching its neighbours', async () => {
    const axios = stubAxios([
      { code: 'A1', school_guid: 'S1' },
      { code: 'DUP', school_guid: 'S1' },
      { code: 'B1', school_guid: 'S2' },
      { code: 'DUP', school_guid: 'S2' },
      { code: 'TWICE', school_guid: 'S3' },
      { code: 'TWICE', school_guid: ' S3 ' },
      { code: 'ORPHAN', school_guid: null },
      { code: 'HALF', school_guid: '' },
      { code: 'HALF', school_guid: 'S4' }
    ]);
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: clientFor(axios), codes: ['A1', 'DUP', 'B1', 'TWICE', 'ORPHAN', 'HALF', 'NOPE'] });
    expect(Object.assign({}, out.schoolMap)).toEqual({ A1: 'S1', B1: 'S2', TWICE: 'S3', HALF: 'S4' });
    expect(Object.assign({}, out.notes)).toEqual({ DUP: 'group-code-in-several-schools(S1|S2)', ORPHAN: 'group-without-school-in-i2c', NOPE: 'group-code-not-found-in-i2c' });
    expect(out.stats).toEqual({ codes: 7, requests: 1, found: 4, notFound: 1, noSchool: 1, ambiguous: 1, invalid: 0, tooMany: 0, cancelled: false });
  });

  it('groups for codes that were not asked are ignored, by the client and by the resolver', async () => {
    const noise = [{ code: 'OTHER', school_guid: 'S9' }, { code: 'A1B', school_guid: 'S9' }, { code: '', school_guid: 'S9' }, { school_guid: 'S9' }, null, { code: 'A1', school_guid: 'S1' }];
    const axios = stubAxios(noise);
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: clientFor(axios), codes: ['A1', 'A'] });
    expect(Object.assign({}, out.schoolMap)).toEqual({ A1: 'S1' });
    expect(Object.assign({}, out.notes)).toEqual({ A: 'group-code-not-found-in-i2c' });
    // The resolver does not trust the client to filter either.
    const loose = { findSchoolGroupsByCodes: async () => noise };
    const again = await SCHOOL_LOOKUP.resolveFromI2c({ client: loose, codes: ['A1', 'A'] });
    expect(Object.assign({}, again.schoolMap)).toEqual({ A1: 'S1' });
  });

  it('a group that belongs to a code of ANOTHER batch is not used for it (each batch resolves its own codes)', async () => {
    // i2c answers the first request with a group of a code sent in the second.
    const client = {
      n: 0,
      async findSchoolGroupsByCodes(batch) {
        return this.n++ === 0 ? [{ code: 'A1', school_guid: 'S1' }, { code: 'B1', school_guid: 'S-WRONG' }] : batch.map((code) => ({ code, school_guid: 'S2' }));
      }
    };
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['A1', 'B1'], batchSize: 1 });
    expect(Object.assign({}, out.schoolMap)).toEqual({ A1: 'S1', B1: 'S2' });
  });

  it('codes named like Object.prototype keys resolve inside a batch', async () => {
    const list = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: fakeClient(Object.assign(Object.create(null), { ['__proto__']: 'S1', constructor: 'S1' })), codes: list });
    expect(Object.keys(out.schoolMap).sort()).toEqual(['__proto__', 'constructor']);
    expect(Object.keys(out.notes).sort()).toEqual(['hasOwnProperty', 'toString']);
  });
});

describe('batches against mockI2c (real HTTP client)', () => {
  let mock;
  let baseUrl;
  beforeEach(async () => {
    mock = createMockI2c();
    baseUrl = await mock.start();
  });
  afterEach(() => mock.stop());

  it('250 codes: 3 requests, `code` is a comma list, no `search`, pageSize 500', async () => {
    const list = codes(250);
    mock.state.schoolGroups = schoolGroupsFrom(tableFor(list.slice(0, 240)));
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: list });
    const calls = lookups(mock.calls);
    expect(calls.map((c) => codesOfCall(c).length)).toEqual([100, 100, 50]);
    calls.forEach((c) => {
      expect([query(c).get('search'), query(c).get('pageSize'), query(c).get('offset'), c.authorization]).toEqual([null, '500', '0', 'JWT-ADMIN']);
    });
    expect(out.stats).toMatchObject({ codes: 250, requests: 3, found: 240, notFound: 10 });
  });

  it('pages within a batch: 3 ambiguous codes with 600 groups take 2 pages of the same request', async () => {
    const groups = [];
    ['AMB1', 'AMB2', 'AMB3'].forEach((code) => {
      for (let i = 0; i < 200; i++) {
        groups.push({ guid: `${code}-${i}`, school_guid: 'S' + (i % 4), school_name: 'x', name: 'n', code });
      }
    });
    // The single group of ONE1 is the last row, on the second page.
    mock.state.schoolGroups = groups.concat(schoolGroupsFrom({ ONE1: 'SCHOOL-1' }));
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: ['AMB1', 'ONE1', 'AMB2', 'AMB3', 'NOPE'] });
    const calls = lookups(mock.calls);
    expect(calls.map((c) => [query(c).get('code'), query(c).get('offset')])).toEqual([
      ['AMB1,ONE1,AMB2,AMB3,NOPE', '0'],
      ['AMB1,ONE1,AMB2,AMB3,NOPE', '500']
    ]);
    expect(Object.assign({}, out.schoolMap)).toEqual({ ONE1: 'SCHOOL-1' });
    expect(out.notes.AMB3).toBe('group-code-in-several-schools(S0|S1|S2|S3)');
    // One batch is one "request" in the stats, whatever its pages.
    expect(out.stats).toMatchObject({ requests: 1, found: 1, ambiguous: 3, notFound: 1 });
  });

  it('a batch with more than 20 pages marks only its codes too-many-results-in-i2c', async () => {
    const list = codes(250);
    const groups = schoolGroupsFrom(tableFor(list));
    // C0100 (second batch) is in 10,001 schools.
    for (let i = 0; i < 10001; i++) {
      groups.push({ guid: 'x' + i, school_guid: 'S' + i, school_name: 'x', name: 'n', code: 'C0100' });
    }
    mock.state.schoolGroups = groups;
    const progress = [];
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: list, onProgress: (p) => progress.push(p.processed) });
    expect(out.stats).toEqual({ codes: 250, requests: 3, found: 150, notFound: 0, noSchool: 0, ambiguous: 0, invalid: 0, tooMany: 100, cancelled: false });
    list.forEach((code, i) => {
      if (i >= 100 && i < 200) {
        expect(out.notes[code]).toBe('too-many-results-in-i2c');
        expect(code in out.schoolMap).toBe(false);
      } else {
        expect(out.schoolMap[code]).toBe('SCHOOL-1');
      }
    });
    expect(progress).toEqual([0, 100, 200, 250]);
    // 1 page + 20 pages + 1 page.
    expect(lookups(mock.calls)).toHaveLength(22);
  }, 30000);

  it('more than 200 codes in one request get the 400 of i2c; exactly 200 are answered', async () => {
    const list = codes(450);
    mock.state.schoolGroups = schoolGroupsFrom(tableFor(list));
    await expect(realClient(baseUrl).findSchoolGroupsByCodes(list.slice(0, 201))).rejects.toMatchObject({ response: { status: 400, data: { error: 'Too many codes, max 200 per request' } } });
    expect((await realClient(baseUrl).findSchoolGroupsByCodes(list.slice(0, 200))).length).toBe(200);
  });

  it('the default batch (100) and a batchSize of 200 stay within the cap of i2c', async () => {
    const list = codes(450);
    mock.state.schoolGroups = schoolGroupsFrom(tableFor(list));
    const byDefault = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: list });
    expect(lookups(mock.calls).map((c) => codesOfCall(c).length)).toEqual([100, 100, 100, 100, 50]);
    expect(byDefault.stats).toMatchObject({ requests: 5, found: 450 });
    mock.calls.length = 0;
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: list, batchSize: 200 });
    expect(lookups(mock.calls).map((c) => codesOfCall(c).length)).toEqual([200, 200, 50]);
    expect(out.stats).toMatchObject({ requests: 3, found: 450 });
  });

  // Nothing in the service passes batchSize; this pins what happens if someone
  // does: the resolver does not clamp it to the cap of i2c (only the 2000
  // characters of codes limit a request), so the 400 stops the whole lookup.
  it('a batchSize above 200 is clamped to the i2c cap: every request carries at most 200 codes', async () => {
    const list = codes(450);
    mock.state.schoolGroups = schoolGroupsFrom(tableFor(list));
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: list, batchSize: 201 });
    expect(out.stats).toMatchObject({ found: 450, requests: 3 });
    expect(lookups(mock.calls).map((c) => codesOfCall(c).length)).toEqual([200, 200, 50]);
  });

  it("'fixed' mode compares codes exactly: abc and ABC in different schools are two codes; spaces around a code in the list are ignored", async () => {
    mock.state.schoolGroups = [
      { guid: 'g1', school_guid: 'SCHOOL-1', school_name: 'Colegio Uno', name: 'Upper', code: 'ABC' },
      { guid: 'g2', school_guid: 'SCHOOL-2', school_name: 'Colegio Dos', name: 'Lower', code: 'abc' }
    ];
    const client = realClient(baseUrl);
    expect((await client.findSchoolGroupsByCodes(['abc'])).map((g) => g.guid)).toEqual(['g2']);
    expect((await client.findSchoolGroupsByCodes([' ABC '])).map((g) => g.guid)).toEqual(['g1']);
    expect(await client.findSchoolGroupsByCodes(['Abc'])).toEqual([]);
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['abc', 'ABC', 'Abc'] });
    expect(Object.assign({}, out.schoolMap)).toEqual({ abc: 'SCHOOL-2', ABC: 'SCHOOL-1' });
    expect(Object.assign({}, out.notes)).toEqual({ Abc: 'group-code-not-found-in-i2c' });
    expect(out.stats).toMatchObject({ found: 2, notFound: 1, ambiguous: 0 });
  });

  it("'legacy' mode: `search` matches the code exactly (case counts), names with LIKE", async () => {
    mock.state.schoolsGroupsMode = 'legacy';
    mock.state.schoolGroups = [
      { guid: 'g1', school_guid: 'SCHOOL-1', school_name: 'Colegio Uno', name: 'Upper', code: 'ABC' },
      { guid: 'g2', school_guid: 'SCHOOL-2', school_name: 'Colegio Dos', name: 'Lower', code: 'abc' }
    ];
    const get = (search) => AXIOS.get(baseUrl + '/schools-groups', { params: { search }, headers: { Authorization: 'JWT-ADMIN' }, proxy: false }).then((r) => r.data.data.schoolGroups.map((g) => g.guid));
    expect(await get('abc')).toEqual(['g2']);
    expect(await get(' ABC ')).toEqual(['g1']);
    expect(await get('UPPER')).toEqual(['g1']);
  });

  it('a group that i2c repeats on the next page (same guid) is counted once: its code is found, not ambiguous', async () => {
    // 501 groups for 2 codes, pageSize 500: i2c answers the second page one row
    // early (a row shifted between the two requests), so g-499 comes twice.
    const groups = [];
    for (let i = 0; i < 500; i++) {
      groups.push({ guid: 'g-' + i, school_guid: 'SCHOOL-1', school_name: 'x', name: 'n', code: 'MANY1' });
    }
    groups.push({ guid: 'g-last', school_guid: 'SCHOOL-2', school_name: 'x', name: 'n', code: 'ONE1' });
    const raw = AXIOS.create({ timeout: 5000, proxy: false });
    const shifted = {
      post: raw.post.bind(raw),
      get: (url, config) => raw.get(url, config.params.offset === '500' ? Object.assign({}, config, { params: Object.assign({}, config.params, { offset: '499' }) }) : config)
    };
    mock.state.schoolGroups = groups;
    const client = HTTP_LIB.createClient({ axios: shifted, baseUrl, adminToken: 'JWT-ADMIN' });
    const found = await client.findSchoolGroupsByCodes(['MANY1', 'ONE1']);
    expect(found).toHaveLength(501);
    expect(new Set(found.map((g) => g.guid)).size).toBe(501);
    expect(lookups(mock.calls).map((c) => query(c).get('offset'))).toEqual(['0', '499']);
  });

  // A request is also capped at 2000 characters of codes (length + 1 each),
  // so the request line stays far from the 8 kB that proxies usually accept:
  // 100 codes of 64 characters (65 each, 30 per request) are 4 requests.
  it('URL length: 100 codes of the maximum length (64) are split in 4 requests of about 2 kB', async () => {
    const list = codes(100).map((code) => (code + '-' + 'a'.repeat(64)).slice(0, 64));
    mock.state.schoolGroups = schoolGroupsFrom(tableFor(list));
    const progress = [];
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: list, onProgress: (p) => progress.push(p.processed) });
    expect(out.stats).toMatchObject({ codes: 100, requests: 4, found: 100 });
    const calls = lookups(mock.calls);
    expect(calls.map((c) => codesOfCall(c).length)).toEqual([30, 30, 30, 10]);
    expect([].concat(...calls.map(codesOfCall))).toEqual(list);
    expect(progress).toEqual([0, 30, 60, 90, 100]);
    // Commas are sent as they are (not %2C).
    expect(calls[0].url).toContain(list[0] + ',' + list[1]);
    calls.forEach((c) => {
      expect(query(c).get('code').length).toBeLessThanOrEqual(2000);
      expect(c.url.length).toBeLessThan(2100);
    });
  });

  it('char cap: long and short codes mixed are split by length, in order, never above 2000 characters or 100 codes', async () => {
    const long = codes(40, 'L').map((code) => (code + '-' + 'b'.repeat(64)).slice(0, 64));
    const short = codes(230, 'S');
    // 150 short, 40 long, 80 short.
    const list = short.slice(0, 150).concat(long, short.slice(150));
    const client = fakeClient(tableFor(list));
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list });
    expect([].concat(...client.requests)).toEqual(list);
    client.requests.forEach((batch) => {
      expect(batch.length).toBeLessThanOrEqual(100);
      expect(batch.reduce((sum, code) => sum + code.length + 1, 0)).toBeLessThanOrEqual(2000);
    });
    // 100 short | 50 short + 26 long (300 + 1690) | 14 long + 80 short (910 + 480).
    expect(client.requests.map((batch) => batch.length)).toEqual([100, 76, 94]);
    expect(out.stats).toMatchObject({ codes: 270, requests: 3, found: 270 });
  });

  it('char cap: short codes (up to 19 characters) still go 100 per request', async () => {
    for (const length of [5, 6, 8, 19]) {
      const client = fakeClient({});
      await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: codes(250).map((code) => (code + 'x'.repeat(19)).slice(0, length)) });
      expect(client.requests.map((batch) => batch.length)).toEqual([100, 100, 50]);
    }
    // 20 characters (21 with the separator) is where the cap starts to bite: 95 per request.
    const client = fakeClient({});
    await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: codes(100).map((code) => (code + 'x'.repeat(20)).slice(0, 20)) });
    expect(client.requests.map((batch) => batch.length)).toEqual([95, 5]);
  });

  it('char cap: a single code is always sent, and batchSize still applies below the cap', async () => {
    const one = fakeClient({});
    await SCHOOL_LOOKUP.resolveFromI2c({ client: one, codes: ['Z'.repeat(64)] });
    expect(one.requests.map((batch) => batch.length)).toEqual([1]);
    const small = fakeClient({});
    await SCHOOL_LOOKUP.resolveFromI2c({ client: small, codes: codes(7).map((code) => code + 'y'.repeat(50)), batchSize: 3 });
    expect(small.requests.map((batch) => batch.length)).toEqual([3, 3, 1]);
  });

  it('typical codes (6 characters): a full batch is well under 1 kB', async () => {
    const list = codes(100).map((code) => 'G' + code);
    await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: list });
    expect(lookups(mock.calls)[0].url.length).toBeLessThan(800);
  });
});

describe('batches: failures', () => {
  it('a failure in batch 2 of 3 rejects, names its codes and sends nothing else (concurrency 1)', async () => {
    const list = codes(250);
    const client = fakeClient(tableFor(list), (index) => {
      if (index === 1) {
        throw serverError(500);
      }
    });
    const progress = [];
    await expect(SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, onProgress: (p) => progress.push(p.processed) })).rejects.toThrow(/No se pudo consultar en i2c el colegio de los grupos C0100, C0101, C0102 y 97 más \(GET \/schools-groups\): boom\..*i2c_v2 PR 964.*No se ha procesado ninguna fila\.$/);
    expect(client.requests.map((r) => r.length)).toEqual([100, 100]);
    // Progress only counts the batch that was answered.
    expect(progress).toEqual([0, 100]);
  });

  it('the error is flagged lookupFailed and words 1, 2, 3 and 4 codes properly', async () => {
    const failing = { findSchoolGroupsByCodes: async () => Promise.reject(serverError(403)) };
    const message = async (list) => {
      try {
        await SCHOOL_LOOKUP.resolveFromI2c({ client: failing, codes: list });
      } catch (err) {
        expect(err.lookupFailed).toBe(true);
        return err.message;
      }
      throw new Error('did not reject');
    };
    expect(await message(['A'])).toMatch(/el colegio del grupo A \(GET/);
    expect(await message(['A', 'B'])).toMatch(/el colegio de los grupos A, B \(GET/);
    expect(await message(['A', 'B', 'C'])).toMatch(/el colegio de los grupos A, B, C \(GET/);
    expect(await message(['A', 'B', 'C', 'D'])).toMatch(/el colegio de los grupos A, B, C y 1 más \(GET.*admin editorial/);
  });

  it('with concurrency 2, batches not yet started when one fails are never sent', async () => {
    const list = codes(600);
    const client = fakeClient(tableFor(list), async (index) => {
      if (index === 1) {
        throw serverError(500);
      }
      await sleep(40);
    });
    await expect(SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, concurrency: 2 })).rejects.toThrow(/C0100, C0101, C0102 y 97 más/);
    // Batch 1 (in flight) and batch 2 (failed); 3 to 6 are skipped.
    expect(client.requests).toHaveLength(2);
  });

  it('when several batches fail, the first failure is the one reported', async () => {
    const list = codes(300);
    const client = fakeClient(tableFor(list), async (index) => {
      await sleep(index === 0 ? 30 : 5);
      throw serverError(index === 0 ? 401 : 500);
    });
    await expect(SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, concurrency: 3 })).rejects.toThrow(/C0100, C0101, C0102 y 97 más/);
    expect(client.requests).toHaveLength(3);
  });

  it('too many results in one batch and a failure in another: the failure wins', async () => {
    const list = codes(300);
    const client = fakeClient(tableFor(list), (index) => {
      if (index === 0) {
        throw tooMany();
      }
      if (index === 2) {
        throw serverError(500);
      }
    });
    await expect(SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list })).rejects.toThrow(/C0200, C0201, C0202 y 97 más/);
  });

  it('too many results affect only that batch (fake client), and the rest is resolved', async () => {
    const list = codes(250).concat(['bad code']);
    const client = fakeClient(tableFor(list), (index) => {
      if (index === 2) {
        throw tooMany();
      }
    });
    const progress = [];
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, concurrency: 2, onProgress: (p) => progress.push(p.processed) });
    expect(out.stats).toEqual({ codes: 251, requests: 3, found: 200, notFound: 0, noSchool: 0, ambiguous: 0, invalid: 1, tooMany: 50, cancelled: false });
    expect(Object.values(out.notes).filter((note) => note === 'too-many-results-in-i2c')).toHaveLength(50);
    expect(out.notes.C0249).toBe('too-many-results-in-i2c');
    expect(out.notes.C0199).toBeUndefined();
    expect(progress[progress.length - 1]).toBe(251);
  });
});

describe('batches: cancel', () => {
  it('a cancel between batches stops the lookup; resolved batches are kept', async () => {
    const list = codes(250);
    let cancelled = false;
    const client = fakeClient(tableFor(list), () => {
      cancelled = true;
    });
    const progress = [];
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, isCancelled: () => cancelled, onProgress: (p) => progress.push(p) });
    expect(client.requests.map((r) => r.length)).toEqual([100]);
    expect(out.stats).toEqual({ codes: 250, requests: 1, found: 100, notFound: 0, noSchool: 0, ambiguous: 0, invalid: 0, tooMany: 0, cancelled: true });
    expect(Object.keys(out.schoolMap)).toHaveLength(100);
    // The codes that were never asked have neither school nor note.
    expect(Object.keys(out.notes)).toEqual([]);
    expect(progress).toEqual([
      { processed: 0, total: 250 },
      { processed: 100, total: 250 }
    ]);
    // Their rows say which group has no school, without a made-up reason.
    expect(SCHOOL_LOOKUP.resolveRowSchool(out, { groupCode: 'C0200', groupCodes: ['C0200'] })).toEqual({ detail: 'no-school-for-group(C0200)' });
  });

  it('cancelled before the first batch: no request, invalid codes are still noted', async () => {
    const client = fakeClient({});
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: ['A1', 'bad code', 'B1'], isCancelled: () => true });
    expect(client.requests).toEqual([]);
    expect(out.stats).toMatchObject({ codes: 3, requests: 0, invalid: 1, cancelled: true });
    expect(Object.assign({}, out.notes)).toEqual({ 'bad code': 'invalid-group-code' });
  });

  it('a cancel with concurrency 3 lets the batches in flight finish and starts no more', async () => {
    const list = codes(900);
    let cancelled = false;
    const client = fakeClient(tableFor(list), async (index) => {
      await sleep(20);
      if (index === 0) {
        cancelled = true;
      }
    });
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, concurrency: 3, isCancelled: () => cancelled });
    expect(client.requests).toHaveLength(3);
    expect(out.stats).toMatchObject({ requests: 3, found: 300, cancelled: true });
  });

  it('a cancel during the last batch is not a cancelled lookup: every code was asked', async () => {
    const list = codes(150);
    let cancelled = false;
    const client = fakeClient(tableFor(list), (index) => {
      cancelled = index === 1;
    });
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, isCancelled: () => cancelled });
    expect(out.stats).toMatchObject({ requests: 2, found: 150, cancelled: false });
  });
});

describe('batches: concurrency and progress', () => {
  it.each([[1], [2], [3], [5]])('concurrency %i is respected across 10 batches', async (concurrency) => {
    const list = codes(1000);
    const client = fakeClient(tableFor(list), () => sleep(10));
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, concurrency });
    expect(client.maxInFlight).toBe(concurrency);
    expect(client.requests).toHaveLength(10);
    expect(out.stats).toMatchObject({ requests: 10, found: 1000 });
  });

  it('a concurrency larger than the number of batches just runs them all at once', async () => {
    const list = codes(250);
    const client = fakeClient(tableFor(list), () => sleep(10));
    await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, concurrency: 20 });
    expect(client.maxInFlight).toBe(3);
  });

  it('progress grows by batch, never goes back and ends at the total (batches answering out of order)', async () => {
    const list = codes(730).concat(['bad 1', 'bad 2']);
    const delays = [50, 5, 30, 1, 40, 10, 20, 1];
    const client = fakeClient(tableFor(list.slice(0, 600)), (index) => sleep(delays[index]));
    const progress = [];
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client, codes: list, concurrency: 4, onProgress: (p) => progress.push(p) });
    expect(progress.every((p) => p.total === 732)).toBe(true);
    const processed = progress.map((p) => p.processed);
    expect(processed[0]).toBe(2);
    expect(processed.slice().sort((a, b) => a - b)).toEqual(processed);
    expect(new Set(processed).size).toBe(processed.length);
    // The 2 invalid ones up front, then one event per batch (7 of 100, 1 of 30).
    expect(processed).toHaveLength(9);
    expect(processed[processed.length - 1]).toBe(732);
    expect(out.stats).toMatchObject({ codes: 732, requests: 8, found: 600, notFound: 130, invalid: 2 });
  });

  it('the map does not depend on the order in which the batches answer', async () => {
    const list = codes(500);
    const table = {};
    list.forEach((code, i) => {
      table[code] = 'SCHOOL-' + (i % 7);
    });
    const serial = await SCHOOL_LOOKUP.resolveFromI2c({ client: fakeClient(table), codes: list });
    const parallel = await SCHOOL_LOOKUP.resolveFromI2c({ client: fakeClient(table, (index) => sleep(30 - index * 6)), codes: list, concurrency: 5 });
    expect(Object.assign({}, parallel.schoolMap)).toEqual(Object.assign({}, serial.schoolMap));
    expect(parallel.stats).toEqual(serial.stats);
  });
});

describe('end to end through the service with mockI2c, 250 group codes', () => {
  let mock;
  let baseUrl;
  const LIST = codes(250, 'G');
  // G0000..G0199 in SCHOOL-1, G0200..G0239 in SCHOOL-2, G0240..G0244 in two
  // schools, G0245..G0249 unknown.
  const KNOWN = Object.assign(tableFor(LIST.slice(0, 200), 'SCHOOL-1'), tableFor(LIST.slice(200, 240), 'SCHOOL-2'));

  beforeEach(async () => {
    mock = createMockI2c();
    mock.state.schoolGroups = schoolGroupsFrom(KNOWN).concat(schoolGroupsFrom(tableFor(LIST.slice(240, 245), 'SCHOOL-1')), schoolGroupsFrom(tableFor(LIST.slice(240, 245), 'SCHOOL-2')));
    baseUrl = await mock.start();
  });
  afterEach(() => mock.stop());

  const STATS = { codes: 250, requests: 3, found: 240, notFound: 5, noSchool: 0, ambiguous: 5, invalid: 0, tooMany: 0, cancelled: false };

  function expectThreeLookupsFirst() {
    const calls = lookups(mock.calls);
    expect(calls.map((c) => codesOfCall(c).length)).toEqual([100, 100, 50]);
    expect([].concat(...calls.map(codesOfCall))).toEqual(LIST);
    // Login, the three lookups, and only then the row calls.
    expect(mock.calls.slice(0, 4).map((c) => c.url.split('?')[0])).toEqual(['/login', '/schools-groups', '/schools-groups', '/schools-groups']);
  }

  it('dry-run: login + 3 GET /schools-groups and nothing else', async () => {
    const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).attach('file', usersCsv(LIST), 'u.csv').expect(200);
    expect(res.body.mode).toBe('dry-run');
    expect(res.body.schoolLookup).toEqual(STATS);
    expect(res.body.counts).toEqual({ 'dry-run': 240, 'school-not-mapped': 10 });
    expectThreeLookupsFirst();
    expect(mock.calls).toHaveLength(4);
    expect(res.body.results[205].detail).toContain('in school(SCHOOL-2)');
    expect(res.body.results[242].detail).toBe('no-school-for-group(G0242: group-code-in-several-schools(SCHOOL-1|SCHOOL-2))');
    expect(res.body.results[249].detail).toBe('no-school-for-group(G0249: group-code-not-found-in-i2c)');
    expect(res.body.progress).toEqual({ processed: 250, total: 250 });
  });

  it('live import (concurrency 4) creates each user in the school of its group, then verify agrees', async () => {
    const app = makeApp(baseUrl, { IMPORT_CONCURRENCY: '4' });
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).field('live', '1').attach('file', usersCsv(LIST), 'u.csv').expect(200);
    expect(res.body.schoolLookup).toEqual(STATS);
    expect(res.body.counts).toEqual({ created: 240, 'school-not-mapped': 10 });
    expectThreeLookupsFirst();
    const lastLookup = mock.calls.map((c) => c.url.startsWith('/schools-groups')).lastIndexOf(true);
    expect(lastLookup).toBeLessThan(mock.calls.findIndex((c) => c.method === 'POST' && c.url !== '/login'));
    const created = mock.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/users'));
    expect(created).toHaveLength(240);
    created.forEach((c) => {
      const index = Number(c.body.users[0].email.match(/^u(\d+)@/)[1]);
      expect(c.url).toBe(`/front/school-admin/${index < 200 ? 'SCHOOL-1' : 'SCHOOL-2'}/users`);
      expect(c.body.users[0].group).toBe(LIST[index]);
    });
    expect(Object.keys(mock.state.users)).toHaveLength(240);

    mock.calls.length = 0;
    const verify = await request(app).post('/api/verify?wait=1').auth(...AUTH).attach('file', usersCsv(LIST), 'u.csv').expect(200);
    expect(verify.body.schoolLookup).toEqual(STATS);
    expect(verify.body.counts).toEqual({ ok: 240, 'school-not-mapped': 10 });
    expect(lookups(mock.calls).map((c) => codesOfCall(c).length).sort()).toEqual([100, 100, 50].sort());
    expect(writes(mock.calls)).toEqual([]);
  }, 30000);

  it('the job list and the report carry the same numbers', async () => {
    const app = makeApp(baseUrl);
    const res = await request(app).post('/api/import?wait=1').auth(...AUTH).attach('file', usersCsv(LIST), 'u.csv').expect(200);
    const list = await request(app).get('/api/jobs').auth(...AUTH).expect(200);
    expect(list.body[0].schoolLookup).toEqual(STATS);
    const report = await request(app).get(`/api/jobs/${res.body.id}/report.csv`).auth(...AUTH).expect(200);
    expect(report.text.split('\n').filter(Boolean)).toHaveLength(251);
  });

  it.each([['import', '1'], ['import', '0'], ['verify', '0']])('%s (live=%s): the second request failing fails the job, writes nothing and sends no third request', async (route, live) => {
    let n = 0;
    mock.state.down = (req) => req.path.startsWith('/schools-groups') && ++n === 2;
    const res = await request(makeApp(baseUrl)).post(`/api/${route}?wait=1`).auth(...AUTH).field('live', live).attach('file', usersCsv(LIST), 'u.csv').expect(502);
    expect(res.body.status).toBe('failed');
    expect(res.body.error).toMatch(/No se pudo consultar en i2c el colegio de los grupos G0100, G0101, G0102 y 97 más \(GET \/schools-groups\).*No se ha procesado ninguna fila\.$/);
    expect(res.body.results).toBeUndefined();
    expect(lookups(mock.calls)).toHaveLength(2);
    expect(writes(mock.calls)).toEqual([]);
    expect(Object.keys(mock.state.users)).toEqual([]);
  });

  it('several files with overlapping codes: each code is asked once, 100 per request', async () => {
    const a = usersCsv(LIST.slice(0, 150));
    const b = Buffer.from([HEADER].concat(LIST.slice(100, 250).map((code, i) => `v${i}@x.com,N,L,Estudiante,"${code}, ${LIST[0]}",LIC,pw`)).join('\n'));
    const res = await request(makeApp(baseUrl)).post('/api/import?wait=1').auth(...AUTH).attach('file', a, 'a.csv').attach('file', b, 'b.csv').expect(200);
    expect(res.body.schoolLookup).toMatchObject({ codes: 250, requests: 3 });
    expect([].concat(...lookups(mock.calls).map(codesOfCall))).toEqual(LIST);
  });
});

describe('answers of an i2c that does not have the list filter', () => {
  let server;
  let baseUrl;
  let calls;

  function start(handler) {
    const app = EXPRESS();
    calls = [];
    app.post('/login', (req, res) => res.json({ data: { token: 'JWT-ADMIN' } }));
    app.get('/schools-groups', (req, res) => {
      calls.push(req.originalUrl);
      handler(req, res);
    });
    return new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  }
  afterEach(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      })
  );

  const ALL = [
    { guid: 'g1', school_guid: 'SCHOOL-1', name: 'a', code: 'AAA111' },
    { guid: 'g2', school_guid: 'SCHOOL-2', name: 'b', code: 'BBB222' }
  ];

  // NOTE (deploy order, not fixable from the answer alone): an i2c whose
  // `code` filter is exact but takes a single code (`code = ?`) reads
  // "AAA111,BBB222" as one code that no group has. It answers 200 with no
  // groups, so every code of a request with 2 or more codes is reported as
  // "not found" instead of failing the job. Nothing is written (the rows end
  // school-not-mapped), but the report blames the CSV instead of the i2c
  // version. A request with a single code still works there.
  it('NOTE: an i2c with a single-code `code` filter reports every code of a multi-code request as not found', async () => {
    await start((req, res) => {
      const list = ALL.filter((g) => g.code === String(req.query.code));
      res.json({ data: { length: list.length, left: 0, schoolGroups: list } });
    });
    const two = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: ['AAA111', 'BBB222'] });
    expect(two.stats).toMatchObject({ requests: 1, found: 0, notFound: 2 });
    const one = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: ['AAA111'] });
    expect(one.stats).toMatchObject({ requests: 1, found: 1 });
  });

  // Was a bug: (low) the first progress event of the lookup was sent when the
  // first request had been ANSWERED, so a CSV with up to 100 group codes (the
  // normal case) never showed the "school-lookup" phase: while i2c was being
  // asked the job said { processed: 0, total: 0 } ("0 / 0 usuarios"), for up
  // to the HTTP timeout if i2c was slow. Now the lookup reports
  // { processed: <invalid codes>, total } before the first request.
  it('the job shows the school-lookup phase while its only lookup request is in flight', async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    await start(async (req, res) => {
      await gate;
      res.json({ data: { length: 0, left: 0, schoolGroups: [] } });
    });
    const app = makeApp(baseUrl);
    const started = await request(app).post('/api/import').auth(...AUTH).attach('file', usersCsv(['AAA111', 'BBB222']), 'u.csv').expect(202);
    try {
      for (let i = 0; i < 200 && calls.length === 0; i++) {
        await sleep(10);
      }
      expect(calls).toHaveLength(1);
      const during = await request(app).get('/api/jobs/' + started.body.id).auth(...AUTH).expect(200);
      expect(during.body.status).toBe('running');
      expect(during.body.progress).toEqual({ phase: 'school-lookup', processed: 0, total: 2 });
    } finally {
      release();
      for (let i = 0; i < 200; i++) {
        const job = await request(app).get('/api/jobs/' + started.body.id).auth(...AUTH);
        if (job.body.status !== 'running') {
          break;
        }
        await sleep(10);
      }
    }
  });

  it('an i2c that ignores `code` (every group, paged by 100 whatever pageSize says) still resolves through `left`', async () => {
    const many = [];
    for (let i = 0; i < 230; i++) {
      many.push({ guid: 'n' + i, school_guid: 'SCHOOL-N', name: 'n', code: 'N' + i });
    }
    const all = many.concat(ALL);
    await start((req, res) => {
      const offset = parseInt(req.query.offset, 10) || 0;
      const slice = all.slice(offset, offset + 100);
      res.json({ data: { length: all.length, left: all.length - offset - slice.length, pageSize: 100, offset, schoolGroups: slice } });
    });
    const out = await SCHOOL_LOOKUP.resolveFromI2c({ client: realClient(baseUrl), codes: ['AAA111', 'BBB222', 'NOPE'] });
    expect(Object.assign({}, out.schoolMap)).toEqual({ AAA111: 'SCHOOL-1', BBB222: 'SCHOOL-2' });
    expect(calls).toHaveLength(3);
  });
});
