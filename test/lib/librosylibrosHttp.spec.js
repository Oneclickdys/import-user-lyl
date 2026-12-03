const { createClient, roleParam, DEFAULT_BASE_URL } = require('../../lib/librosylibrosHttp');

const STUDENT_GUID = 'R01';
const TEACHER_GUID = 'R02';

function makeAxiosStub() {
  const calls = [];
  const queue = [];
  return {
    calls,
    // queue a response (or an Error to reject) for the next post()
    push(responseOrError) {
      queue.push(responseOrError);
    },
    post(url, body, config) {
      calls.push({ method: 'post', url, body, config });
      const next = queue.shift();
      if (next instanceof Error) {
        return Promise.reject(next);
      }
      return Promise.resolve(next);
    },
    get(url, config) {
      calls.push({ method: 'get', url, config });
      const next = queue.shift();
      if (next instanceof Error) {
        return Promise.reject(next);
      }
      return Promise.resolve(next);
    }
  };
}

const STUDENT = {
  email: 'alice@example.com',
  name: 'Alice',
  lastname: 'Smith',
  password: 'pass123',
  roleGuid: STUDENT_GUID,
  groupCode: 'GRP-1',
  licenseCode: 'LIC-1'
};

describe('librosylibrosHttp', () => {
  describe('createClient', () => {
    it('should throw without an axios-compatible instance', () => {
      expect(() => createClient({})).toThrow();
      expect(() => createClient({ axios: {} })).toThrow();
    });

    it('should default the base url and strip trailing slashes', () => {
      const axios = makeAxiosStub();
      expect(createClient({ axios }).baseUrl).toBe(DEFAULT_BASE_URL);
      expect(createClient({ axios, baseUrl: 'https://x.test/' }).baseUrl).toBe('https://x.test');
    });
  });

  describe('roleParam', () => {
    it('should return "teacher" for the teacher guid', () => {
      expect(roleParam(TEACHER_GUID)).toBe('teacher');
    });

    it('should return undefined for students', () => {
      expect(roleParam(STUDENT_GUID)).toBeUndefined();
    });
  });

  describe('postBatch', () => {
    it('should POST a single-user batch with the raw admin token', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { status: 'success', data: [{ guid: 'new-guid' }] } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 'admintok' });

      const created = await client.postBatch('SCHOOL-A', STUDENT);

      expect(created).toEqual({ guid: 'new-guid' });
      const call = axios.calls[0];
      expect(call.url).toBe('https://x.test/front/school-admin/SCHOOL-A/users');
      // ensureAuth on this server reads the raw Authorization header (no 'Bearer ' prefix).
      expect(call.config.headers.Authorization).toBe('admintok');
      expect(call.body).toEqual({
        users: [
          {
            email: 'alice@example.com',
            name: 'Alice',
            lastname: 'Smith',
            username: 'alice@example.com',
            password: 'pass123',
            change_password: 1,
            update: 1,
            role: undefined,
            group: 'GRP-1'
          }
        ]
      });
    });

    it('should send change_password 0 when the client opts out of the forced change', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { status: 'success', data: [{ guid: 'new-guid' }] } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 'admintok', changePassword: 0 });

      await client.postBatch('SCHOOL-A', STUDENT);

      expect(axios.calls[0].body.users[0].change_password).toBe(0);
    });

    it('should force the password change for any changePassword value other than the number 0', async () => {
      // MODELS.users.put only writes change_password for a strict numeric 0/1,
      // so a string '0' must not be forwarded as an opt-out.
      const axios = makeAxiosStub();
      axios.push({ data: { status: 'success', data: [{ guid: 'g1' }] } });
      axios.push({ data: { status: 'success', data: [{ guid: 'g2' }] } });
      const stringClient = createClient({ axios, baseUrl: 'https://x.test', changePassword: '0' });
      const undefinedClient = createClient({ axios, baseUrl: 'https://x.test' });

      await stringClient.postBatch('SCHOOL-A', STUDENT);
      await undefinedClient.postBatch('SCHOOL-A', STUDENT);

      expect(axios.calls[0].body.users[0].change_password).toBe(1);
      expect(axios.calls[1].body.users[0].change_password).toBe(1);
    });

    it('should send role "teacher" for teachers', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: [{ guid: 'g' }] } });
      const client = createClient({ axios, adminToken: 't' });

      await client.postBatch('SCHOOL-A', { ...STUDENT, roleGuid: TEACHER_GUID });

      expect(axios.calls[0].body.users[0].role).toBe('teacher');
    });

    it('should throw when the server returns a per-user error', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: [{ error: 'USERNAME_EXIST' }] } });
      const client = createClient({ axios, adminToken: 't' });

      await expect(client.postBatch('SCHOOL-A', STUDENT)).rejects.toMatchObject({ userError: 'USERNAME_EXIST' });
    });

    it('should encode the school guid in the path', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: [{ guid: 'g' }] } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 't' });

      await client.postBatch('a/b c', STUDENT);

      expect(axios.calls[0].url).toBe('https://x.test/front/school-admin/a%2Fb%20c/users');
    });
  });

  describe('login', () => {
    it('should POST credentials and return the token', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: { token: 'jwt-123' } } });
      const client = createClient({ axios, baseUrl: 'https://x.test' });

      const token = await client.login('alice@example.com', 'pass123');

      expect(token).toBe('jwt-123');
      expect(axios.calls[0].url).toBe('https://x.test/login');
      expect(axios.calls[0].body).toEqual({ email: 'alice@example.com', password: 'pass123' });
    });

    it('should throw when no token is returned', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: {} } });
      const client = createClient({ axios });

      await expect(client.login('a', 'b')).rejects.toThrow('login returned no token');
    });
  });

  describe('redeem', () => {
    it('should POST the code to the user redeem endpoint with the admin token', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: { code: 'LIC-1' } } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 'admin-jwt' });

      const result = await client.redeem('USER-1', 'LIC-1');

      expect(result).toEqual({ code: 'LIC-1' });
      const call = axios.calls[0];
      expect(call.url).toBe('https://x.test/users/USER-1/redeem');
      expect(call.body).toEqual({ code: 'LIC-1' });
      expect(call.config.headers.Authorization).toBe('admin-jwt');
    });

    it('should url-encode the user guid in the path', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: {} } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 'admin-jwt' });

      await client.redeem('a/b c', 'LIC-1');

      expect(axios.calls[0].url).toBe('https://x.test/users/a%2Fb%20c/redeem');
    });
  });

  describe('findSchoolUser', () => {
    it('should GET the students list and return the exact email match', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: { students: [{ guid: 'U1', email: 'alice@example.com', username: 'alice@example.com' }, { guid: 'U2', email: 'alice@example.com.co' }] } } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 'admintok' });

      const user = await client.findSchoolUser('SCHOOL-A', STUDENT_GUID, 'alice@example.com');

      expect(user).toEqual({ guid: 'U1', email: 'alice@example.com', username: 'alice@example.com' });
      const call = axios.calls[0];
      expect(call.method).toBe('get');
      expect(call.url).toBe('https://x.test/front/school-admin/SCHOOL-A/students');
      expect(call.config.params).toEqual({ search: 'alice@example.com', pageSize: '50' });
    });

    it('should GET the teachers list for teachers', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: { teachers: [{ guid: 'T1', email: 'prof@example.com' }] } } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 't' });

      const user = await client.findSchoolUser('SCHOOL-A', TEACHER_GUID, 'prof@example.com');

      expect(user).toEqual({ guid: 'T1', email: 'prof@example.com' });
      expect(axios.calls[0].url).toBe('https://x.test/front/school-admin/SCHOOL-A/teachers');
    });

    it('should return null when no exact match exists', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: { students: [{ guid: 'U2', email: 'other@example.com' }] } } });
      const client = createClient({ axios, adminToken: 't' });

      expect(await client.findSchoolUser('SCHOOL-A', STUDENT_GUID, 'alice@example.com')).toBeNull();
    });
  });

  describe('getGroupByCode', () => {
    it('should GET the school groups and return the exact code match', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: { schoolGroups: [{ guid: 'G1', code: 'GRP-1' }, { guid: 'G2', code: 'GRP-12' }] } } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 't' });

      const group = await client.getGroupByCode('SCHOOL-A', 'GRP-1');

      expect(group).toEqual({ guid: 'G1', code: 'GRP-1' });
      const call = axios.calls[0];
      expect(call.url).toBe('https://x.test/front/school-admin/SCHOOL-A/groups');
      expect(call.config.params).toEqual({ search: 'GRP-1', pageSize: '50' });
    });

    it('should return null when the code does not exist', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: { schoolGroups: [] } } });
      const client = createClient({ axios, adminToken: 't' });

      expect(await client.getGroupByCode('SCHOOL-A', 'NOPE')).toBeNull();
    });
  });

  describe('getUserGroups', () => {
    it('should GET the groups of a student', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: [{ group_guid: 'G1', group_name: '1A' }] } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 't' });

      const groups = await client.getUserGroups('SCHOOL-A', STUDENT_GUID, 'U1');

      expect(groups).toEqual([{ group_guid: 'G1', group_name: '1A' }]);
      expect(axios.calls[0].url).toBe('https://x.test/front/school-admin/SCHOOL-A/students/U1/groups');
    });

    it('should use the teachers path for teachers and default to an empty array', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: null } });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 't' });

      const groups = await client.getUserGroups('SCHOOL-A', TEACHER_GUID, 'T1');

      expect(groups).toEqual([]);
      expect(axios.calls[0].url).toBe('https://x.test/front/school-admin/SCHOOL-A/teachers/T1/groups');
    });
  });

  describe('getLicenseByCode', () => {
    it('should GET personal licenses and return the exact code match with its users', async () => {
      const axios = makeAxiosStub();
      axios.push({
        data: {
          data: {
            personalLicenses: [
              { guid: 'L1', code: 'LIC-1', users: [{ person_guid: 'U1' }] },
              { guid: 'L2', code: 'LIC-10', users: [] }
            ]
          }
        }
      });
      const client = createClient({ axios, baseUrl: 'https://x.test', adminToken: 't' });

      const license = await client.getLicenseByCode('LIC-1');

      expect(license).toEqual({ guid: 'L1', code: 'LIC-1', users: [{ person_guid: 'U1' }] });
      const call = axios.calls[0];
      expect(call.url).toBe('https://x.test/licenses/personals');
      expect(call.config.params).toEqual({ code: 'LIC-1', pageSize: 50 });
    });

    it('should return null when the code does not exist', async () => {
      const axios = makeAxiosStub();
      axios.push({ data: { data: { personalLicenses: [] } } });
      const client = createClient({ axios, adminToken: 't' });

      expect(await client.getLicenseByCode('NOPE')).toBeNull();
    });
  });
});
