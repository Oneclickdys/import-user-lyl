const { runImport, STATUS } = require('../../lib/importRunner');
const { withSchools } = require('../helpers/schools');

const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';
// What i2c answers to GET /schools-groups for each group code.
const SCHOOLS = { G1: 'SCHOOL-1', G2: 'SCHOOL-1' };

function fakeClient(overrides, schools) {
  const calls = [];
  const client = Object.assign(
    {
      calls,
      async postBatch(schoolGuid, user) {
        calls.push(['postBatch', schoolGuid, user.email, user.password, user.groupCode]);
        return { guid: 'guid-' + user.email };
      },
      async redeem(guid, code) {
        calls.push(['redeem', guid, code]);
        return {};
      }
    },
    overrides || {}
  );
  return withSchools(client, schools || SCHOOLS);
}

describe('importRunner.runImport', () => {
  const csv = [
    HEADER,
    'a@x.com,Ann,Lee,Estudiante,G1,L1,pw1',
    'b@x.com,Bob,Ray,Profesor,"G1,G2",L2,',
    'A@x.com,Dup,Dup,Estudiante,G1,L3,pw',
    'c@x.com,Cat,Moe,Conserje,G1,L4,pw',
    'd@x.com,Dan,Fox,Estudiante,ZZ,L5,pw',
    'e@x.com,Eve,Short,Estudiante,G1'
  ].join('\n');

  it('dry-run validates every row without calling the server', async () => {
    const client = fakeClient();
    const progress = [];
    const out = await runImport({ client, csvString: csv, onProgress: (p) => progress.push(p) });

    expect(out.mode).toBe('dry-run');
    expect(out.totalRows).toBe(6);
    expect(client.calls).toEqual([]);
    expect(out.counts).toEqual({
      [STATUS.DRY_RUN]: 2,
      [STATUS.SKIPPED_DUPLICATE]: 1,
      [STATUS.SKIPPED_UNKNOWN_ROLE]: 1,
      [STATUS.SCHOOL_NOT_MAPPED]: 1,
      [STATUS.SKIPPED_INVALID]: 1
    });
    expect(out.skippedDuplicates).toEqual([{ email: 'A@x.com', name: 'Dup', detail: 'duplicate-in-file' }]);
    expect(progress[progress.length - 1]).toEqual({ processed: 5, total: 5 });
    // The school of each code of the valid rows was asked to i2c, once, in one request.
    expect(client.lookups).toEqual(['G1', 'G2', 'ZZ']);
    expect(client.lookupRequests).toEqual([['G1', 'G2', 'ZZ']]);
    expect(out.schoolLookup).toEqual({ codes: 3, requests: 1, found: 2, notFound: 1, noSchool: 0, ambiguous: 0, invalid: 0, tooMany: 0, cancelled: false });
    expect(out.results.find((r) => r.email === 'd@x.com').detail).toBe('no-school-for-group(ZZ: group-code-not-found-in-i2c)');
  });

  it('live creates, links and redeems, defaulting empty passwords', async () => {
    const client = fakeClient();
    const out = await runImport({ client, csvString: csv, live: true });

    expect(out.mode).toBe('live');
    expect(out.counts[STATUS.CREATED]).toBe(2);
    expect(client.calls).toContainEqual(['postBatch', 'SCHOOL-1', 'b@x.com', 'Inicio.01', 'G1,G2']);
    expect(client.calls).toContainEqual(['redeem', 'guid-a@x.com', 'L1']);
  });

  it('records create and redeem failures per row and keeps going', async () => {
    const client = fakeClient({
      async postBatch(schoolGuid, user) {
        if (user.email === 'a@x.com') {
          const err = new Error('postBatch user error');
          err.userError = 'USERNAME_EXIST';
          throw err;
        }
        return { guid: 'g-' + user.email };
      },
      async redeem() {
        const err = new Error('Request failed');
        err.response = { data: { error: { error: 'REDEEM_02', message: 'Code expired' } } };
        throw err;
      }
    });
    const out = await runImport({ client, csvString: csv, live: true });
    const byEmail = Object.fromEntries(out.results.map((r) => [r.email, r]));

    expect(byEmail['a@x.com'].status).toBe(STATUS.CREATE_FAILED);
    expect(byEmail['a@x.com'].detail).toBe('create-failed(USERNAME_EXIST)');
    expect(byEmail['b@x.com'].status).toBe(STATUS.REDEEM_FAILED);
    expect(byEmail['b@x.com'].detail).toContain('REDEEM_02: Code expired');
  });

  it('keeps input order with concurrency > 1', async () => {
    const client = fakeClient({
      async postBatch(schoolGuid, user) {
        await new Promise((r) => setTimeout(r, user.email === 'a@x.com' ? 20 : 1));
        return { guid: 'g' };
      }
    });
    const out = await runImport({ client, csvString: csv, live: true, concurrency: 4 });
    expect(out.results.slice(1).map((r) => r.email)).toEqual(['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com']);
  });

  it('accepts semicolon-separated files and trailing empty columns', async () => {
    const semi = [HEADER.replace(/,/g, ';') + ';;', 'a@x.com;Ann;Lee;Estudiante;G1,G2;L1;pw1;;'].join('\r\n');
    const out = await runImport({ client: fakeClient(), csvString: semi });
    expect(out.counts).toEqual({ [STATUS.DRY_RUN]: 1 });
    expect(out.results[0].detail).toContain('G1,G2');
  });

  it('reports progress up to the total with concurrency and counts every input row', async () => {
    const progress = [];
    const out = await runImport({ client: fakeClient(), csvString: csv, live: true, concurrency: 3, onProgress: (p) => progress.push(p) });

    // First the school lookup (one event at the start and one per batch of group codes), then the rows.
    const lookup = progress.filter((p) => p.phase === 'school-lookup');
    const rows = progress.filter((p) => p.phase === undefined);
    expect(progress.slice(0, lookup.length)).toEqual(lookup);
    expect(lookup).toEqual([0, 3].map((processed) => ({ phase: 'school-lookup', processed, total: 3 })));
    expect(rows[0]).toEqual({ processed: 0, total: 5 });
    expect(rows.map((p) => p.processed)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(out.totalRows).toBe(6);
    expect(out.results).toHaveLength(6);
    expect(Object.values(out.counts).reduce((a, b) => a + b, 0)).toBe(6);
  });

  it('marks a row redeem-failed when the server returns no guid, like the original', async () => {
    const client = fakeClient({
      async postBatch() {
        return null;
      }
    });
    const out = await runImport({ client, csvString: [HEADER, 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw1'].join('\n'), live: true });

    expect(out.results).toEqual([{ email: 'a@x.com', name: 'Ann', status: STATUS.REDEEM_FAILED, detail: 'created+linked-groups(G1); redeem-failed(code=L1; postBatch returned no user guid)' }]);
    expect(client.calls).toEqual([]);
  });

  it('treats a non-true live flag as dry-run', async () => {
    for (const live of [undefined, false, 'true', 1]) {
      const client = fakeClient();
      const out = await runImport({ client, csvString: csv, live });
      expect(out.mode).toBe('dry-run');
      expect(client.calls).toEqual([]);
    }
  });

  it('skips blank lines, keeps empty-email rows and dedupes case-insensitively on the trimmed email', async () => {
    const messy = [HEADER, '', 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw', ' A@X.com ,Dup,Lee,Estudiante,G1,L1,pw', '', ',No,Mail,Estudiante,G1,L1,pw', ',No,Mail2,Estudiante,G1,L1,pw', ''].join('\r\n');
    const out = await runImport({ client: fakeClient(), csvString: '\ufeff' + messy });

    expect(out.results.map((r) => [r.email, r.name, r.status, r.detail])).toEqual([
      ['A@X.com', 'Dup', STATUS.SKIPPED_DUPLICATE, 'duplicate-in-file'],
      ['a@x.com', 'Ann', STATUS.DRY_RUN, 'would-create+link-groups(G1) in school(SCHOOL-1); would-redeem(L1)'],
      ['', 'No', STATUS.SKIPPED_INVALID, 'empty-email'],
      ['', 'No', STATUS.SKIPPED_INVALID, 'empty-email']
    ]);
  });
});

describe('parseCsv blank spreadsheet rows', () => {
  it('drops rows where every cell is empty', () => {
    const { parseCsv } = require('../../lib/librosylibrosImport');
    const csv = 'a;b;c;d;e;f;g\nx@y.com;N;L;Estudiante;G1;L1;pw\n;;;;;;\n ; ;;;;;\n';
    expect(parseCsv(csv)).toEqual([['x@y.com', 'N', 'L', 'Estudiante', 'G1', 'L1', 'pw']]);
  });
});

describe('parseCsv column shifts', () => {
  const { parseCsv, validateRow } = require('../../lib/librosylibrosImport');

  it('keeps an unquoted multi-group row with an empty password invalid', () => {
    // "G1,G2" unquoted shifts the license into the password column; the empty
    // last cell must not be trimmed into a valid-looking 7-column row.
    const [row] = parseCsv(HEADER + '\nshift@x.com,Ana,Perez,Estudiante,G1,G2,LIC1,\n');
    expect(validateRow(row)).toEqual({ valid: false, reason: 'invalid-field-count' });
  });

  it('only trims as many trailing empty cells as the header has', () => {
    const rows = parseCsv(HEADER + ',\na@x.com,A,B,Estudiante,G1,L1,pw,\nb@x.com,A,B,Estudiante,G1,L1,,,\n');
    expect(rows[0]).toHaveLength(7);
    expect(validateRow(rows[1])).toEqual({ valid: false, reason: 'invalid-field-count' });
  });

  it('detects tab-separated files', () => {
    const rows = parseCsv(HEADER.replace(/,/g, '\t') + '\na@x.com\tA\tB\tEstudiante\tG1,G2\tL1\tpw\n');
    expect(rows).toEqual([['a@x.com', 'A', 'B', 'Estudiante', 'G1,G2', 'L1', 'pw']]);
  });

  it('does not resolve schools from Object.prototype keys', async () => {
    const out = await runImport({ client: fakeClient(), csvString: [HEADER, 'p@x.com,A,B,Estudiante,"constructor,toString",L1,pw'].join('\n'), live: true });
    expect(out.results[0]).toMatchObject({ status: STATUS.SCHOOL_NOT_MAPPED });
  });
});

describe('importRunner school lookup', () => {
  const one = (group) => [HEADER, `a@x.com,Ann,Lee,Estudiante,${group},L1,pw1`].join('\n');

  it('imports a user with several codes only if every code is in the same school', async () => {
    const schools = { G1: 'SCHOOL-1', G2: 'SCHOOL-1', G3: 'SCHOOL-2' };
    const csv = [HEADER, 'ok@x.com,A,B,Estudiante,"G1,G2",L1,pw', 'part@x.com,A,B,Estudiante,"ZZ,G1",L2,pw', 'mix@x.com,A,B,Estudiante,"G1,G3",L3,pw'].join('\n');
    const client = fakeClient({}, schools);
    const out = await runImport({ client, csvString: csv, live: true });

    expect(out.results.map((r) => [r.email, r.status, r.detail])).toEqual([
      ['ok@x.com', STATUS.CREATED, 'created+linked-groups(G1,G2); redeemed(L1)'],
      ['part@x.com', STATUS.SCHOOL_NOT_MAPPED, 'no-school-for-group(ZZ: group-code-not-found-in-i2c)'],
      ['mix@x.com', STATUS.SCHOOL_NOT_MAPPED, 'groups-in-several-schools(G1: SCHOOL-1; G3: SCHOOL-2)']
    ]);
    expect(client.calls.filter((c) => c[0] === 'postBatch').map((c) => c[2])).toEqual(['ok@x.com']);
  });

  it('reports a code that i2c has in several schools, without guessing', async () => {
    const client = fakeClient({ findSchoolGroupsByCodes: async (codes) => codes.flatMap((code) => [{ code, school_guid: 'S1' }, { code, school_guid: 'S2' }]) });
    const out = await runImport({ client, csvString: one('G1'), live: true });
    expect(out.results[0]).toMatchObject({ status: STATUS.SCHOOL_NOT_MAPPED, detail: 'no-school-for-group(G1: group-code-in-several-schools(S1|S2))' });
    expect(out.schoolLookup).toMatchObject({ codes: 1, found: 0, ambiguous: 1 });
    expect(client.calls).toEqual([]);
  });

  it('rejects without writing anything when the lookup fails', async () => {
    const client = fakeClient({
      async findSchoolGroupsByCodes(codes) {
        if (codes.includes('G2')) {
          const err = new Error('Request failed with status code 500');
          err.response = { status: 500, data: { error: 'boom' } };
          throw err;
        }
        return codes.map((code) => ({ code, school_guid: 'SCHOOL-1' }));
      }
    });
    const csv = [HEADER, 'a@x.com,A,B,Estudiante,G1,L1,pw', 'b@x.com,A,B,Estudiante,G2,L2,pw'].join('\n');
    await expect(runImport({ client, csvString: csv, live: true })).rejects.toThrow(/colegio de los grupos G1, G2 \(GET \/schools-groups\).*No se ha procesado ninguna fila/);
    expect(client.calls).toEqual([]);
  });

  it('asks each code once across several sources, after dedupe', async () => {
    const client = fakeClient();
    const sources = [
      { name: 'a.csv', csvString: one('G1') },
      { name: 'b.csv', csvString: [HEADER, 'A@x.com,Dup,Lee,Estudiante,ZZ,L1,pw', 'b@x.com,Bob,Ray,Estudiante,"G2,G1",L2,pw'].join('\n') }
    ];
    const out = await runImport({ client, sources });
    // ZZ only appears in a duplicate row, which is not processed.
    expect(client.lookupRequests).toEqual([['G1', 'G2']]);
    expect(out.schoolLookup).toMatchObject({ codes: 2, requests: 1, found: 2 });
  });

  it('a cancel during the lookup leaves every row not-processed and writes nothing', async () => {
    // 150 codes are two requests: the cancel arrives during the first one.
    let cancelled = false;
    const requests = [];
    const client = fakeClient({
      async findSchoolGroupsByCodes(codes) {
        requests.push(codes.length);
        cancelled = true;
        return codes.map((code) => ({ code, school_guid: 'SCHOOL-1' }));
      }
    });
    const lines = [HEADER];
    for (let i = 0; i < 150; i++) {
      lines.push(`u${i}@x.com,A,B,Estudiante,G${i},L${i},pw`);
    }
    const out = await runImport({ client, csvString: lines.join('\n'), live: true, isCancelled: () => cancelled });
    expect(requests).toEqual([100]);
    expect(out.results.map((r) => r.status)).toEqual(Array(150).fill(STATUS.NOT_PROCESSED));
    expect(out.schoolLookup).toMatchObject({ requests: 1, found: 100, cancelled: true });
    expect(client.calls).toEqual([]);
  });

  it('a cancel during the only lookup request still leaves every row not-processed', async () => {
    let cancelled = false;
    const client = fakeClient({
      async findSchoolGroupsByCodes(codes) {
        cancelled = true;
        return codes.map((code) => ({ code, school_guid: 'SCHOOL-1' }));
      }
    });
    const csv = [HEADER, 'a@x.com,A,B,Estudiante,G1,L1,pw', 'b@x.com,A,B,Estudiante,G2,L2,pw'].join('\n');
    const out = await runImport({ client, csvString: csv, live: true, isCancelled: () => cancelled });
    expect(out.results.map((r) => r.status)).toEqual([STATUS.NOT_PROCESSED, STATUS.NOT_PROCESSED]);
    // The lookup itself was complete (one request), so it is not flagged as cut short.
    expect(out.schoolLookup).toMatchObject({ requests: 1, found: 2, cancelled: false });
    expect(client.calls).toEqual([]);
  });
});

describe('importRunner timeouts and cancel', () => {
  const csv2 = [HEADER, 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw1', 'b@x.com,Bob,Ray,Estudiante,G1,L2,pw'].join('\n');

  it('reports create-unknown when i2c does not answer', async () => {
    const client = fakeClient({
      async postBatch() {
        const err = new Error('timeout of 1000ms exceeded');
        err.code = 'ECONNABORTED';
        err.request = {};
        throw err;
      }
    });
    const out = await runImport({ client, csvString: csv2, live: true });
    expect(out.counts).toEqual({ [STATUS.CREATE_UNKNOWN]: 2 });
    expect(out.results[0].detail).toMatch(/create-no-response\(timeout of 1000ms exceeded\)/);
  });

  it('keeps create-failed for an answered error', async () => {
    const client = fakeClient({
      async postBatch() {
        const err = new Error('Request failed with status code 500');
        err.request = {};
        err.response = { data: { message: 'boom' } };
        throw err;
      }
    });
    const out = await runImport({ client, csvString: csv2, live: true });
    expect(out.results[0]).toMatchObject({ status: STATUS.CREATE_FAILED, detail: 'create-failed(boom)' });
  });

  it('stops processing rows once cancelled', async () => {
    let cancelled = false;
    const client = fakeClient({
      async postBatch(schoolGuid, user) {
        cancelled = true;
        return { guid: 'g-' + user.email };
      }
    });
    const out = await runImport({ client, csvString: csv2, live: true, isCancelled: () => cancelled });
    expect(out.results.map((r) => r.status)).toEqual([STATUS.CREATED, STATUS.NOT_PROCESSED]);
    expect(out.cancelled).toBe(true);
  });
});
