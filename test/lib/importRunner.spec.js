const { runImport, STATUS } = require('../../lib/importRunner');

const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';
const SCHOOL_MAP = { G1: 'SCHOOL-1', G2: 'SCHOOL-1' };

function fakeClient(overrides) {
  const calls = [];
  return Object.assign(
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
    const out = await runImport({ client, csvString: csv, schoolMap: SCHOOL_MAP, onProgress: (p) => progress.push(p) });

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
  });

  it('live creates, links and redeems, defaulting empty passwords', async () => {
    const client = fakeClient();
    const out = await runImport({ client, csvString: csv, schoolMap: SCHOOL_MAP, live: true });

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
    const out = await runImport({ client, csvString: csv, schoolMap: SCHOOL_MAP, live: true });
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
    const out = await runImport({ client, csvString: csv, schoolMap: SCHOOL_MAP, live: true, concurrency: 4 });
    expect(out.results.slice(1).map((r) => r.email)).toEqual(['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com']);
  });

  it('accepts semicolon-separated files and trailing empty columns', async () => {
    const semi = [HEADER.replace(/,/g, ';') + ';;', 'a@x.com;Ann;Lee;Estudiante;G1,G2;L1;pw1;;'].join('\r\n');
    const out = await runImport({ client: fakeClient(), csvString: semi, schoolMap: SCHOOL_MAP });
    expect(out.counts).toEqual({ [STATUS.DRY_RUN]: 1 });
    expect(out.results[0].detail).toContain('G1,G2');
  });

  it('reports progress up to the total with concurrency and counts every input row', async () => {
    const progress = [];
    const out = await runImport({ client: fakeClient(), csvString: csv, schoolMap: SCHOOL_MAP, live: true, concurrency: 3, onProgress: (p) => progress.push(p) });

    expect(progress[0]).toEqual({ processed: 0, total: 5 });
    expect(progress.map((p) => p.processed)).toEqual([0, 1, 2, 3, 4, 5]);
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
    const out = await runImport({ client, csvString: [HEADER, 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw1'].join('\n'), schoolMap: SCHOOL_MAP, live: true });

    expect(out.results).toEqual([{ email: 'a@x.com', name: 'Ann', status: STATUS.REDEEM_FAILED, detail: 'created+linked-groups(G1); redeem-failed(code=L1; postBatch returned no user guid)' }]);
    expect(client.calls).toEqual([]);
  });

  it('treats a non-true live flag as dry-run', async () => {
    for (const live of [undefined, false, 'true', 1]) {
      const client = fakeClient();
      const out = await runImport({ client, csvString: csv, schoolMap: SCHOOL_MAP, live });
      expect(out.mode).toBe('dry-run');
      expect(client.calls).toEqual([]);
    }
  });

  it('skips blank lines, keeps empty-email rows and dedupes case-insensitively on the trimmed email', async () => {
    const messy = [HEADER, '', 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw', ' A@X.com ,Dup,Lee,Estudiante,G1,L1,pw', '', ',No,Mail,Estudiante,G1,L1,pw', ',No,Mail2,Estudiante,G1,L1,pw', ''].join('\r\n');
    const out = await runImport({ client: fakeClient(), csvString: '\ufeff' + messy, schoolMap: SCHOOL_MAP });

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

  it('does not resolve schools from Object.prototype keys', () => {
    const { resolveSchoolGuid } = require('../../lib/librosylibrosImport');
    expect(resolveSchoolGuid({}, ['constructor', 'toString'])).toBeUndefined();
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
    const out = await runImport({ client, csvString: csv2, schoolMap: SCHOOL_MAP, live: true });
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
    const out = await runImport({ client, csvString: csv2, schoolMap: SCHOOL_MAP, live: true });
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
    const out = await runImport({ client, csvString: csv2, schoolMap: SCHOOL_MAP, live: true, isCancelled: () => cancelled });
    expect(out.results.map((r) => r.status)).toEqual([STATUS.CREATED, STATUS.NOT_PROCESSED]);
    expect(out.cancelled).toBe(true);
  });
});
