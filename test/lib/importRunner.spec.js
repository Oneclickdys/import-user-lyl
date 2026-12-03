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
    const semi = [HEADER.replace(/,/g, ';'), 'a@x.com;Ann;Lee;Estudiante;G1,G2;L1;pw1;;'].join('\r\n');
    const out = await runImport({ client: fakeClient(), csvString: semi, schoolMap: SCHOOL_MAP });
    expect(out.counts).toEqual({ [STATUS.DRY_RUN]: 1 });
    expect(out.results[0].detail).toContain('G1,G2');
  });
});
