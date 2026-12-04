const { runVerify, STATUS } = require('../../lib/verifyRunner');
const { withSchools } = require('../helpers/schools');

// What i2c answers to GET /schools-groups for each group code.
const SCHOOLS = { G1: 'S1', G2: 'S1', GONE: 'S1' };

const CSV = ['correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña', 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw', 'b@x.com,Bob,Ray,Estudiante,G1,L2,pw'].join('\n');

function client() {
  return withSchools({
    async findSchoolUser(school, role, email) {
      return email === 'a@x.com' ? { guid: 'pa' } : null;
    },
    async getGroupByCode() {
      return { guid: 'grp-1' };
    },
    async getUserGroups() {
      return [{ group_guid: 'grp-1' }];
    },
    async getLicenseByCode(code) {
      return { code, users: [{ person_guid: 'pa' }] };
    }
  }, SCHOOLS);
}

describe('verifyRunner.runVerify', () => {
  it('reports ok and missing users and computes allOk', async () => {
    const out = await runVerify({ client: client(), csvString: CSV });
    expect(out.counts).toEqual({ [STATUS.OK]: 1, [STATUS.USER_MISSING]: 1 });
    expect(out.allOk).toBe(false);
  });

  const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';

  function recordingClient(overrides) {
    const calls = [];
    const base = {
      calls,
      async findSchoolUser(school, role, email) {
        calls.push(['findSchoolUser', school, role, email]);
        return { guid: 'p-' + email };
      },
      async getGroupByCode(school, code) {
        calls.push(['getGroupByCode', school, code]);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return code === 'GONE' ? null : { guid: 'grp-' + code };
      },
      async getUserGroups(school, role, guid) {
        calls.push(['getUserGroups', school, role, guid]);
        return [{ group_guid: 'grp-G1' }];
      },
      async getLicenseByCode(code) {
        calls.push(['getLicenseByCode', code]);
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (code === 'NOPE') return null;
        return { code, users: code === 'OTHER' ? [{ person_guid: 'someone-else' }] : [{ person_guid: 'p-a@x.com' }, { person_guid: 'p-t@x.com' }] };
      }
    };
    return withSchools(Object.assign(base, overrides || {}), SCHOOLS);
  }

  it('uses the same statuses and details as the original script', async () => {
    const csv = [
      HEADER,
      'a@x.com,Ann,Lee,Estudiante,G1,L1,pw',
      't@x.com,Tea,Cher,Docente,G1,L1,pw',
      'A@X.COM,Dup,Lee,Estudiante,G1,L1,pw',
      'm@x.com,Mis,Match,Estudiante,"G1,G2,GONE",OTHER,pw',
      'n@x.com,No,License,Estudiante,G1,NOPE,pw',
      'e@x.com,Emp,Lic,Estudiante,G1,,pw',
      'r@x.com,Bad,Role,Conserje,G1,L1,pw',
      'z@x.com,No,School,Estudiante,ZZ,L1,pw',
      'short@x.com,Sh,Ort'
    ].join('\n');
    const client = recordingClient();
    const progress = [];
    const out = await runVerify({ client, csvString: csv, onProgress: (p) => progress.push(p) });

    expect(out.mode).toBe('verify');
    expect(out.totalRows).toBe(9);
    expect(out.results).toEqual([
      { email: 'A@X.COM', name: 'Dup', status: STATUS.SKIPPED_DUPLICATE, detail: 'duplicate-in-file' },
      { email: 'a@x.com', name: 'Ann', status: STATUS.OK, detail: 'user(p-a@x.com); groups-linked(G1); license-redeemed(L1)' },
      { email: 't@x.com', name: 'Tea', status: STATUS.OK, detail: 'user(p-t@x.com); groups-linked(G1); license-redeemed(L1)' },
      { email: 'm@x.com', name: 'Mis', status: STATUS.MISMATCH, detail: 'group-not-linked(G2); group-code-not-found(GONE); license-not-redeemed(OTHER)' },
      { email: 'n@x.com', name: 'No', status: STATUS.MISMATCH, detail: 'license-not-found(NOPE)' },
      // No license code in the CSV: nothing to check, so no license lookup either.
      { email: 'e@x.com', name: 'Emp', status: STATUS.OK, detail: 'user(p-e@x.com); groups-linked(G1)' },
      { email: 'r@x.com', name: 'Bad', status: STATUS.SKIPPED_UNKNOWN_ROLE, detail: 'unknown-role' },
      { email: 'z@x.com', name: 'No', status: STATUS.SCHOOL_NOT_MAPPED, detail: 'no-school-for-group(ZZ: group-code-not-found-in-i2c)' },
      { email: 'short@x.com', name: 'Sh', status: STATUS.SKIPPED_INVALID, detail: 'invalid-field-count' }
    ]);
    expect(out.allOk).toBe(false);
    expect(progress[progress.length - 1]).toEqual({ processed: 8, total: 8 });
    // The lookup comes first: one request for the distinct codes of the valid rows, with an event before and after it.
    expect(client.lookupRequests).toEqual([['G1', 'G2', 'GONE', 'ZZ']]);
    expect(progress.slice(0, 2)).toEqual([0, 4].map((processed) => ({ phase: 'school-lookup', processed, total: 4 })));
    expect(progress[2]).toEqual({ processed: 0, total: 8 });
    expect(out.schoolLookup).toEqual({ codes: 4, requests: 1, found: 3, notFound: 1, noSchool: 0, ambiguous: 0, invalid: 0, tooMany: 0, cancelled: false });
    // Students vs teachers resource is picked from the role guid.
    expect(client.calls).toContainEqual(['findSchoolUser', 'S1', 'R01', 'a@x.com']);
    expect(client.calls).toContainEqual(['findSchoolUser', 'S1', 'R02', 't@x.com']);
    // Lookups are cached per school+group and per license code.
    expect(client.calls.filter((c) => c[0] === 'getGroupByCode').map((c) => c[2])).toEqual(['G1', 'G2', 'GONE']);
    expect(client.calls.filter((c) => c[0] === 'getLicenseByCode').map((c) => c[1])).toEqual(['L1', 'OTHER', 'NOPE']);
  });

  it('is allOk when every row is ok or intentionally skipped', async () => {
    const csv = [HEADER, 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw', 'A@x.com,Dup,Lee,Estudiante,G1,L1,pw', 'r@x.com,Bad,Role,Conserje,G1,L1,pw'].join('\n');
    const out = await runVerify({ client: recordingClient(), csvString: csv });
    expect(out.counts).toEqual({ [STATUS.OK]: 1, [STATUS.SKIPPED_DUPLICATE]: 1, [STATUS.SKIPPED_UNKNOWN_ROLE]: 1 });
    expect(out.allOk).toBe(true);
  });

  it('does not repeat cached lookups when rows run in parallel, and keeps row order', async () => {
    const lines = [HEADER];
    for (let i = 0; i < 12; i++) {
      lines.push(`u${i}@x.com,N${i},L,Estudiante,G1,L1,pw`);
    }
    const client = recordingClient();
    const out = await runVerify({ client, csvString: lines.join('\n'), concurrency: 6 });

    expect(out.results.map((r) => r.email)).toEqual(lines.slice(1).map((line) => line.split(',')[0]));
    expect(client.calls.filter((c) => c[0] === 'getGroupByCode')).toHaveLength(1);
    expect(client.calls.filter((c) => c[0] === 'getLicenseByCode')).toHaveLength(1);
  });

  it('records lookup errors per row without caching the failure', async () => {
    let attempts = 0;
    const client = recordingClient({
      async getGroupByCode() {
        attempts++;
        if (attempts === 1) {
          const err = new Error('Request failed with status code 500');
          err.response = { data: { errorKey: 'SRV_ERR' } };
          throw err;
        }
        return { guid: 'grp-G1' };
      }
    });
    const csv = [HEADER, 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw', 't@x.com,Tea,Cher,Estudiante,G1,L1,pw'].join('\n');
    const out = await runVerify({ client, csvString: csv });

    expect(out.results.map((r) => [r.status, r.detail])).toEqual([
      [STATUS.ERROR, 'SRV_ERR'],
      [STATUS.OK, 'user(p-t@x.com); groups-linked(G1); license-redeemed(L1)']
    ]);
    expect(attempts).toBe(2);
    expect(out.allOk).toBe(false);
  });

  it('rejects, checking no row, when the school lookup fails', async () => {
    const client = recordingClient({
      async findSchoolGroupsByCodes() {
        const err = new Error('Request failed with status code 404');
        err.response = { status: 404, data: 'Cannot GET /schools-groups' };
        throw err;
      }
    });
    await expect(runVerify({ client, csvString: CSV })).rejects.toThrow(/colegio (del grupo G1|de los grupos G1(, \w+)*) \(GET \/schools-groups\).*No se ha procesado ninguna fila/);
    expect(client.calls).toEqual([]);
  });

  it('a row whose codes are in different schools is school-not-mapped', async () => {
    const client = recordingClient({ findSchoolGroupsByCodes: async (codes) => codes.map((code) => ({ code, school_guid: code === 'G1' ? 'S1' : 'S2' })) });
    const csv = [HEADER, 'a@x.com,Ann,Lee,Estudiante,"G1,G2",L1,pw'].join('\n');
    const out = await runVerify({ client, csvString: csv });
    expect(out.results).toEqual([{ email: 'a@x.com', name: 'Ann', status: STATUS.SCHOOL_NOT_MAPPED, detail: 'groups-in-several-schools(G1: S1; G2: S2)' }]);
    expect(client.calls).toEqual([]);
  });
});
