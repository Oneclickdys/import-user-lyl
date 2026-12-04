'use strict';

/*
 * TAN-8589 - HTTP client for the Libros y Libros migration.
 *
 * Thin wrapper around the three i2c endpoints the migration orchestrates on
 * the remote server (https://lyl.oneclick.es). No DB access: every operation
 * is an HTTP call.
 *
 * - postBatch: POST /front/school-admin/{schoolGuid}/users
 *     Creates the user (user_persons + user_logins) and links it to the group
 *     by code. Auth: admin JWT (Bearer). Returns the per-user array; a failed
 *     user carries an `error` field instead of a guid.
 * - redeem: POST /users/{guid}/redeem  with the admin JWT. Redeems on behalf
 *     of the given user (the endpoint requires admin/owner), so no per-student
 *     login is needed.
 *
 * Verification (read-only, admin JWT):
 * - findSchoolUser: GET /front/school-admin/{schoolGuid}/students|teachers
 *     Searches by email and returns the exact match (or null).
 * - getGroupByCode: GET /front/school-admin/{schoolGuid}/groups
 *     Searches by code and returns the exact match (or null).
 * - getUserGroups: GET /front/school-admin/{schoolGuid}/students|teachers/{guid}/groups
 *     Returns the school groups the user is linked to.
 * - getLicenseByCode: GET /licenses/personals?code=...
 *     Returns the personal license (with its linked users) or null.
 *
 * School lookup (read-only, admin JWT):
 * - findSchoolGroupsByCodes: GET /schools-groups?code=A,B,C
 *     Groups of every school whose code is one of the given ones (with school_guid).
 */

const HELPER_ROLES = require('./roles');
const VERIFY_LIB = require('./librosylibrosVerify');

const DEFAULT_BASE_URL = 'https://lyl.oneclick.es';

/**
 * Build an HTTP client bound to a base URL and an axios-like instance.
 * The axios instance is injected so tests can pass a stub.
 * @param {Object} options client options
 * @param {Object} options.axios axios-compatible instance (post/get)
 * @param {string} [options.baseUrl] server base url
 * @param {string} [options.adminToken] admin JWT for postBatch
 * @param {number} [options.changePassword] 1 (default) forces a password
 *   change on first login; 0 keeps the imported password as-is
 * @return {Object} client with postBatch/login/redeem methods
 */
function createClient(options) {
  const opts = options || {};
  const http = opts.axios;
  if (!http || typeof http.post !== 'function') {
    throw new Error('createClient requires an axios-compatible instance');
  }
  const baseUrl = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const adminToken = opts.adminToken || '';
  // Numeric 0/1: MODELS.users.put only writes change_password when it is
  // strictly the number 0 or 1, so a string would be silently ignored on the
  // update branch of postBatch.
  const changePassword = opts.changePassword === 0 ? 0 : 1;

  function url(path) {
    return baseUrl + path;
  }

  function adminHeaders() {
    // This i2c server's ensureAuth reads the raw Authorization header as the
    // token (no 'Bearer ' prefix, no split). Sending 'Bearer <jwt>' makes
    // JWT.decode choke on the prefix and report a bogus "expired JWT".
    return { Authorization: adminToken };
  }

  /**
   * Create a single user and link it to its group via the batch endpoint.
   * One user per call keeps per-row reporting simple.
   * @param {string} schoolGuid school the user belongs to
   * @param {Object} user normalized user payload
   * @return {Promise<Object>} the per-user object returned by the server
   */
  async function postBatch(schoolGuid, user) {
    const body = {
      users: [
        {
          email: user.email,
          name: user.name,
          lastname: user.lastname,
          username: user.email,
          password: user.password,
          // Force a password change on first login for every migrated user.
          // Set CHANGE_PASSWORD=0 to load a school whose users keep the
          // password from the CSV (no forced change on first login).
          change_password: changePassword,
          // When the user already exists in the school, the batch endpoint
          // skips it (no guid, no error) unless update:1 is set. We send it so
          // existing users are re-processed and their guid is returned, which
          // the redeem step needs. The server links the group/course before
          // stripping them for the update, so group membership is preserved.
          update: 1,
          role: roleParam(user.roleGuid),
          group: user.groupCode
        }
      ]
    };

    const res = await http.post(url('/front/school-admin/' + encodeURIComponent(schoolGuid) + '/users'), body, { headers: Object.assign({ 'Content-Type': 'application/json' }, adminHeaders()) });
    const data = res && res.data ? res.data.data : null;
    const created = Array.isArray(data) ? data[0] : null;
    if (created && created.error) {
      const err = new Error('postBatch user error');
      err.userError = created.error;
      throw err;
    }
    return created;
  }

  /**
   * Authenticate as a user and return its session JWT.
   * @param {string} email username/email
   * @param {string} password plaintext password
   * @return {Promise<string>} JWT token
   */
  async function login(email, password) {
    const res = await http.post(url('/login'), { email: email, password: password });
    const token = res && res.data && res.data.data ? res.data.data.token : null;
    if (!token) {
      throw new Error('login returned no token');
    }
    return token;
  }

  /**
   * Redeem a personal license for a user, using the admin token. The
   * /users/{guid}/redeem endpoint redeems on behalf of the given user (it
   * requires admin/owner), so we no longer need to log in as the student.
   * @param {string} userGuid the guid of the user to redeem for
   * @param {string} code license code
   * @return {Promise<Object>} server response data
   */
  async function redeem(userGuid, code) {
    const res = await http.post(url('/users/' + encodeURIComponent(userGuid) + '/redeem'), { code: code }, { headers: adminHeaders() });
    return res && res.data ? res.data.data : null;
  }

  /**
   * GET helper with admin auth. Returns the unwrapped `data` payload.
   * @param {string} path url path
   * @param {Object} [params] query params
   * @return {Promise<*>} the response `data.data` payload
   */
  async function adminGet(path, params) {
    const res = await http.get(url(path), { headers: adminHeaders(), params: params || {} });
    return res && res.data ? res.data.data : null;
  }

  /**
   * Map a role guid to the school-admin resource path segment.
   * @param {string} roleGuid internal role guid
   * @return {string} 'teachers' or 'students'
   */
  function rolePath(roleGuid) {
    return roleGuid === HELPER_ROLES.getTeacherGuid() ? 'teachers' : 'students';
  }

  /**
   * Find a school user (student or teacher) by exact email/username match.
   * @param {string} schoolGuid school to search in
   * @param {string} roleGuid internal role guid (picks students vs teachers)
   * @param {string} email email to search for
   * @return {Promise<Object|null>} the matching user, or null
   */
  async function findSchoolUser(schoolGuid, roleGuid, email) {
    const resource = rolePath(roleGuid);
    const data = await adminGet('/front/school-admin/' + encodeURIComponent(schoolGuid) + '/' + resource, { search: email, pageSize: '50' });
    const users = data ? data.students || data.teachers : null;
    return VERIFY_LIB.matchUserByEmail(users, email);
  }

  /**
   * Find a school group by exact code match.
   * @param {string} schoolGuid school to search in
   * @param {string} code group code
   * @return {Promise<Object|null>} the matching group, or null
   */
  async function getGroupByCode(schoolGuid, code) {
    const data = await adminGet('/front/school-admin/' + encodeURIComponent(schoolGuid) + '/groups', { search: code, pageSize: '50' });
    const groups = data ? data.schoolGroups : null;
    return VERIFY_LIB.findGroupByCode(groups, code);
  }

  /**
   * Find the groups with any of the given codes across every school (admin
   * only), in one request: GET /schools-groups?code=A,B,C (exact match, see
   * i2c_v2 PR 964). Codes must not contain commas (group codes never do:
   * postBatch splits the `group` field by commas).
   *
   * Only groups whose code is one of the requested ones are kept (compared
   * like i2c does: exact, trimmed; the column is utf8_bin). Pages through the
   * results while i2c reports more (`left`), up to maxPages; past that it
   * rejects with err.tooManyResults. A group repeated across pages (same
   * guid) is kept once.
   * @param {Array<string>} codes group codes
   * @param {Object} [opts] options
   * @param {number} [opts.pageSize] page size (default 500)
   * @param {number} [opts.maxPages] page limit (default 20)
   * @return {Promise<Array<Object>>} groups (school_guid, school_name, guid, name, code)
   */
  async function findSchoolGroupsByCodes(codes, opts) {
    const pageSize = (opts && opts.pageSize) || 500;
    const maxPages = (opts && opts.maxPages) || 20;
    const wanted = new Set(codes.map(comparableCode));
    const matches = [];
    const seenGuids = new Set();
    let offset = 0;
    for (let page = 0; page < maxPages; page++) {
      const data = await adminGet('/schools-groups', { code: codes.join(','), pageSize: String(pageSize), offset: String(offset) });
      if (!data || !Array.isArray(data.schoolGroups)) {
        const err = new Error('respuesta inesperada de GET /schools-groups (sin schoolGroups)');
        err.userError = err.message;
        throw err;
      }
      data.schoolGroups.forEach((group) => {
        if (!group || !wanted.has(comparableCode(group.code))) {
          return;
        }
        if (group.guid) {
          if (seenGuids.has(group.guid)) {
            return;
          }
          seenGuids.add(group.guid);
        }
        matches.push(group);
      });
      // Without a numeric `left`, a full page may not be the last one.
      const left = parseInt(data.left, 10);
      const more = Number.isFinite(left) ? left > 0 : data.schoolGroups.length >= pageSize;
      if (data.schoolGroups.length === 0 || !more) {
        return matches;
      }
      offset += data.schoolGroups.length;
    }
    const err = new Error(`demasiados resultados en GET /schools-groups para ${codes.length} códigos`);
    err.tooManyResults = true;
    throw err;
  }

  /**
   * Get the school groups a user is linked to.
   * @param {string} schoolGuid school the user belongs to
   * @param {string} roleGuid internal role guid (picks students vs teachers)
   * @param {string} personGuid the user's guid
   * @return {Promise<Array<Object>>} rows with group_guid/group_name
   */
  async function getUserGroups(schoolGuid, roleGuid, personGuid) {
    const resource = rolePath(roleGuid);
    const data = await adminGet('/front/school-admin/' + encodeURIComponent(schoolGuid) + '/' + resource + '/' + encodeURIComponent(personGuid) + '/groups');
    return Array.isArray(data) ? data : [];
  }

  /**
   * Find a personal license by exact code match. The returned license carries
   * the license_personals_x_persons rows in `users`, so redemption can be
   * checked without logging in as the student.
   * @param {string} code license code
   * @return {Promise<Object|null>} the matching license, or null
   */
  async function getLicenseByCode(code) {
    const data = await adminGet('/licenses/personals', { code: code, pageSize: 50 });
    const licenses = data ? data.personalLicenses : null;
    return VERIFY_LIB.findLicenseByCode(licenses, code);
  }

  return {
    postBatch: postBatch,
    login: login,
    redeem: redeem,
    findSchoolUser: findSchoolUser,
    getGroupByCode: getGroupByCode,
    getUserGroups: getUserGroups,
    getLicenseByCode: getLicenseByCode,
    findSchoolGroupsByCodes: findSchoolGroupsByCodes,
    baseUrl: baseUrl
  };
}

/**
 * Group code as i2c compares it: school_groups.code is utf8_bin, so the match
 * is exact (case and accents count); only surrounding spaces are ignored.
 * @param {*} code group code
 * @return {string} comparable form
 */
function comparableCode(code) {
  return String(code || '').trim();
}

/**
 * Map an internal role guid to the `role` string postBatch expects.
 * Teachers must be sent as 'teacher'; students are the default (undefined).
 * @param {string} roleGuid internal role guid
 * @return {string|undefined} 'teacher' or undefined for students
 */
function roleParam(roleGuid) {
  if (roleGuid === HELPER_ROLES.getTeacherGuid()) {
    return 'teacher';
  }
  return undefined;
}

module.exports = {
  DEFAULT_BASE_URL,
  comparableCode,
  createClient,
  roleParam
};
