/* Small building blocks added for the HTTP service. */
const { decodeCsvBuffer } = require('../../lib/csvInput');
const { mapWithConcurrency } = require('../../lib/pool');
const { createJobStore } = require('../../lib/jobs');
const { toCsv, toCsvField, neutralizeFormula } = require('../../lib/report');
const { extractError, stringifyReason } = require('../../lib/errors');
const { resolveAdminToken } = require('../../lib/adminAuth');
const { loadConfig } = require('../../lib/config');
const IMPORT_LIB = require('../../lib/librosylibrosImport');

describe('csvInput.decodeCsvBuffer', () => {
  it('decodes UTF-8 (with or without BOM), Windows-1252 and UTF-16', () => {
    expect(decodeCsvBuffer(Buffer.from('señor ñ á', 'utf8'))).toBe('señor ñ á');
    expect(decodeCsvBuffer(Buffer.from('﻿señor', 'utf8'))).toBe('señor');
    expect(decodeCsvBuffer(Buffer.from('se\xf1or \x80 \x93x\x94', 'latin1'))).toBe('señor € “x”');
    expect(decodeCsvBuffer(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('señor', 'utf16le')]))).toBe('señor');
    expect(decodeCsvBuffer(Buffer.from([0xfe, 0xff, 0x00, 0xf1]))).toBe('ñ');
    expect(decodeCsvBuffer(Buffer.alloc(0))).toBe('');
    expect(decodeCsvBuffer(null)).toBe('');
    expect(decodeCsvBuffer('already text')).toBe('already text');
  });
});

describe('librosylibrosImport additions over the original', () => {
  it('detects the delimiter from the first non-empty line, comma on ties', () => {
    expect(IMPORT_LIB.detectDelimiter('a,b,c\nx;y;z;w')).toBe(',');
    expect(IMPORT_LIB.detectDelimiter('a;b;c\nx,y,z,w')).toBe(';');
    expect(IMPORT_LIB.detectDelimiter('﻿a;b;c')).toBe(';');
    expect(IMPORT_LIB.detectDelimiter('\r\n \r\na;b;c\r\n')).toBe(';');
    expect(IMPORT_LIB.detectDelimiter('a;b,c')).toBe(',');
    expect(IMPORT_LIB.detectDelimiter('')).toBe(',');
    expect(IMPORT_LIB.detectDelimiter(undefined)).toBe(',');
  });

  it('parses semicolon files keeping comma-separated groups in one cell', () => {
    expect(IMPORT_LIB.parseCsv('h;h;h;h;h;h;h\na@x.com;A;B;Estudiante;G1,G2;L;pw')).toEqual([['a@x.com', 'A', 'B', 'Estudiante', 'G1,G2', 'L', 'pw']]);
    expect(IMPORT_LIB.parseCsv('a;b\n1,2;3', { delimiter: ',' })).toEqual([['1', '2;3']]);
  });

  it('drops only empty cells beyond the 7 expected columns', () => {
    const rows = IMPORT_LIB.parseCsv(['h,h,h,h,h,h,h,,', 'a@x.com,A,B,Estudiante,G1,L,pw,,', 'b@x.com,A,B,Estudiante,G1,L,pw, ,x', 'c@x.com,A,B,Estudiante,G1,L,,,', 'd@x.com,A,B,Estudiante,G1,,', 'e@x.com,A'].join('\n'));
    expect(rows.map((row) => row.length)).toEqual([7, 9, 7, 7, 2]);
    expect(IMPORT_LIB.validateRow(rows[0]).valid).toBe(true);
    expect(IMPORT_LIB.validateRow(rows[1])).toEqual({ valid: false, reason: 'invalid-field-count' });
    // An empty password column survives the trimming (it defaults later).
    expect(IMPORT_LIB.validateRow(rows[2]).user.password).toBe('');
    expect(IMPORT_LIB.validateRow(rows[4])).toEqual({ valid: false, reason: 'invalid-field-count' });
  });

  it('parses semicolon school maps with trailing columns', () => {
    expect(IMPORT_LIB.parseSchoolMap('code;school_guid;\r\nG1;S1;\r\n G2 ; S2 ;x\r\nG3;;\r\n')).toEqual({ G1: 'S1', G2: 'S2' });
  });
});

describe('pool.mapWithConcurrency', () => {
  it('keeps input order, respects the limit and reports progress', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const progress = [];
    const out = await mapWithConcurrency(
      [30, 5, 20, 1, 10, 2, 15],
      3,
      async (ms, index) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, ms));
        inFlight--;
        return `${index}:${ms}`;
      },
      (done) => progress.push(done)
    );
    expect(out).toEqual(['0:30', '1:5', '2:20', '3:1', '4:10', '5:2', '6:15']);
    expect(maxInFlight).toBe(3);
    expect(progress).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('handles empty input and odd limits', async () => {
    expect(await mapWithConcurrency([], 5, async () => 1)).toEqual([]);
    expect(await mapWithConcurrency([1, 2], 0, async (n) => n * 2)).toEqual([2, 4]);
    expect(await mapWithConcurrency([1, 2], 'x', async (n) => n * 2)).toEqual([2, 4]);
    await expect(mapWithConcurrency([1], 1, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });
});

describe('jobs.createJobStore', () => {
  it('tracks a job from running to done with progress', async () => {
    const store = createJobStore();
    let release;
    const job = store.start({ type: 'import', user: 'sd' }, async (onProgress) => {
      onProgress({ processed: 1, total: 2 });
      await new Promise((resolve) => (release = resolve));
      return { counts: { created: 2 } };
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.running()).toBe(job);
    expect(job).toMatchObject({ status: 'running', type: 'import', user: 'sd', finishedAt: null, progress: { processed: 1, total: 2 } });
    release();
    await job.promise;
    expect(job).toMatchObject({ status: 'done', result: { counts: { created: 2 } }, error: null });
    expect(job.finishedAt).toEqual(expect.any(String));
    expect(store.running()).toBeNull();
    expect(store.get(job.id)).toBe(job);
    expect(store.get('nope')).toBeNull();
  });

  it('marks a throwing task as failed instead of rejecting', async () => {
    const store = createJobStore();
    const job = store.start({}, async () => {
      throw new Error('i2c down');
    });
    await expect(job.promise).resolves.toBe(job);
    expect(job).toMatchObject({ status: 'failed', error: 'i2c down', result: null });
    const sync = store.start({}, () => {
      throw 'plain string'; // eslint-disable-line no-throw-literal
    });
    await sync.promise;
    expect(sync).toMatchObject({ status: 'failed', error: 'plain string' });
  });

  it('keeps at most 200 jobs, dropping the oldest finished ones', async () => {
    const store = createJobStore();
    const first = store.start({ n: 0 }, async () => ({}));
    await first.promise;
    for (let i = 1; i <= 205; i++) {
      await store.start({ n: i }, async () => ({})).promise;
    }
    const list = store.list();
    expect(list).toHaveLength(200);
    expect(store.get(first.id)).toBeNull();
    expect(list.some((job) => job.n === 205)).toBe(true);
  });
});

describe('report', () => {
  it('quotes commas, quotes and line breaks', () => {
    expect(toCsvField('plain')).toBe('plain');
    expect(toCsvField('a,b')).toBe('"a,b"');
    expect(toCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(toCsvField('two\nlines')).toBe('"two\nlines"');
    expect(toCsvField('cr\rhere')).toBe('"cr\rhere"');
    expect(toCsvField(null)).toBe('');
    expect(toCsvField(0)).toBe('0');
    expect(toCsv([{ a: 'x', b: 'y,z', c: 'ignored' }], ['a', 'b'])).toBe('a,b\nx,"y,z"\n');
    expect(toCsv([], ['a'])).toBe('a\n');
    expect(toCsv(null, ['a'])).toBe('a\n');
  });

  it('neutralizes formulas only when asked (CLI output stays like the original)', () => {
    expect(['=1+1', '+1', '-1', '@x', '\tx', 'a=b', 'user@x.com', '', null].map(neutralizeFormula)).toEqual(["'=1+1", "'+1", "'-1", "'@x", "'\tx", 'a=b', 'user@x.com', '', '']);
    expect(toCsv([{ a: '=1,2' }], ['a'])).toBe('a\n"=1,2"\n');
    expect(toCsv([{ a: '=1,2' }], ['a'], { spreadsheetSafe: true })).toBe('a\n"\'=1,2"\n');
  });
});

describe('errors.extractError', () => {
  it('matches the original script for every i2c error shape', () => {
    expect(extractError({ response: { data: { message: 'boom' } } })).toBe('boom');
    expect(extractError({ response: { data: { error: 'REDEEM_01' } } })).toBe('REDEEM_01');
    expect(extractError({ response: { data: { errorKey: 'KEY' } } })).toBe('KEY');
    expect(extractError({ response: { data: { error: { error: 'REDEEM_02', message: 'Code expired' } } } })).toBe('REDEEM_02: Code expired');
    expect(extractError({ response: { data: { error: { errorKey: 'K' } } } })).toBe('K');
    expect(extractError({ response: { data: { error: { other: 1 } } } })).toBe('{"other":1}');
    expect(extractError({ response: { data: { status: 'fail' } } })).toBe('{"status":"fail"}');
    expect(extractError({ response: { data: 'Internal Server Error' } })).toBe('"Internal Server Error"');
    expect(extractError({ response: { data: '' }, message: 'Request failed with status code 502' })).toBe('Request failed with status code 502');
    expect(extractError(new Error('timeout of 1000ms exceeded'))).toBe('timeout of 1000ms exceeded');
    expect(extractError('weird')).toBe('weird');
    expect(stringifyReason(undefined)).toBe('');
  });
});

describe('adminAuth.resolveAdminToken', () => {
  const axios = {
    calls: [],
    async post(url, body) {
      this.calls.push([url, body]);
      return { data: { data: { token: 'fresh-jwt' } } };
    }
  };

  beforeEach(() => {
    axios.calls = [];
  });

  it('prefers ADMIN_TOKEN without calling i2c', async () => {
    expect(await resolveAdminToken({ axios, config: loadConfig({ ADMIN_TOKEN: 'fixed', ADMIN_EMAIL: 'a', ADMIN_PASSWORD: 'b' }) })).toBe('fixed');
    expect(axios.calls).toEqual([]);
  });

  it('logs in with ADMIN_EMAIL/ADMIN_PASSWORD against BASE_URL (trailing slash tolerated)', async () => {
    expect(await resolveAdminToken({ axios, config: loadConfig({ ADMIN_EMAIL: 'admin@x', ADMIN_PASSWORD: 'pw', BASE_URL: 'http://i2c.test/' }) })).toBe('fresh-jwt');
    expect(axios.calls).toEqual([['http://i2c.test/login', { email: 'admin@x', password: 'pw' }]]);
  });

  it('fails clearly without credentials or without a token in the answer', async () => {
    await expect(resolveAdminToken({ axios, config: loadConfig({ ADMIN_EMAIL: 'only-email' }) })).rejects.toThrow(/ADMIN_TOKEN/);
    await expect(resolveAdminToken({ axios: { post: async () => ({ data: {} }) }, config: loadConfig({ ADMIN_EMAIL: 'a', ADMIN_PASSWORD: 'b' }) })).rejects.toThrow('login returned no token');
  });
});

describe('config.loadConfig', () => {
  it('applies defaults and clamps numbers', () => {
    const defaults = loadConfig({});
    expect(defaults).toMatchObject({ port: 3000, baseUrl: 'https://lyl.oneclick.es', concurrency: 1, httpTimeoutMs: 60000, maxUploadBytes: 5 * 1024 * 1024, defaultChangePassword: 1, allowNoAuth: false, appUsers: {} });
    expect(loadConfig({ IMPORT_CONCURRENCY: 'abc', HTTP_TIMEOUT_SECONDS: '0', MAX_UPLOAD_MB: '-3', CHANGE_PASSWORD: '0', PORT: '8080', ALLOW_NO_AUTH: 'true' })).toMatchObject({
      concurrency: 1,
      httpTimeoutMs: 1000,
      maxUploadBytes: 1024 * 1024,
      defaultChangePassword: 0,
      port: 8080,
      allowNoAuth: false
    });
    expect(loadConfig({ IMPORT_CONCURRENCY: '4', CHANGE_PASSWORD: 'no' })).toMatchObject({ concurrency: 4, defaultChangePassword: 1 });
  });
});
