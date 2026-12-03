const { runVerify, STATUS } = require('../../lib/verifyRunner');

const CSV = ['correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña', 'a@x.com,Ann,Lee,Estudiante,G1,L1,pw', 'b@x.com,Bob,Ray,Estudiante,G1,L2,pw'].join('\n');

function client() {
  return {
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
  };
}

describe('verifyRunner.runVerify', () => {
  it('reports ok and missing users and computes allOk', async () => {
    const out = await runVerify({ client: client(), csvString: CSV, schoolMap: { G1: 'S1' } });
    expect(out.counts).toEqual({ [STATUS.OK]: 1, [STATUS.USER_MISSING]: 1 });
    expect(out.allOk).toBe(false);
  });
});
