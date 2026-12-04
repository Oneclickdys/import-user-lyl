'use strict';

/*
 * Helpers for the school lookup (GET /schools-groups): the school of each
 * group code always comes from i2c, so every fake needs to answer it.
 * Tests describe the groups i2c knows as a { code: schoolGuid } object.
 */

/**
 * state.schoolGroups for mockI2c from a { code: schoolGuid } object. The guid
 * carries the school too, so the same code in two schools (two calls) gives
 * two different groups: the client keeps a repeated guid only once.
 * @param {Object<string, string>} schools group code -> school guid
 * @return {Array<Object>} groups as GET /schools-groups returns them
 */
function schoolGroupsFrom(schools) {
  return Object.keys(schools).map((code) => ({ guid: 'sg-' + code + '-' + schools[code], school_guid: schools[code], school_name: 'Colegio ' + schools[code], name: 'Grupo ' + code, code }));
}

/**
 * Add findSchoolGroupsByCodes to a fake client (unless it already has one).
 * @param {Object} client fake client
 * @param {Object<string, string>} schools group code -> school guid
 * @return {Object} the same client, which records the asked codes in
 *   `lookups` (flat, in order) and each request's codes in `lookupRequests`
 */
function withSchools(client, schools) {
  client.lookups = client.lookups || [];
  client.lookupRequests = client.lookupRequests || [];
  if (!client.findSchoolGroupsByCodes) {
    client.findSchoolGroupsByCodes = async (codes) => {
      client.lookupRequests.push(codes.slice());
      codes.forEach((code) => client.lookups.push(code));
      return codes.filter((code) => Object.prototype.hasOwnProperty.call(schools, code)).map((code) => ({ code, school_guid: schools[code] }));
    };
  }
  return client;
}

/**
 * Answer of a stubbed axios.get for GET /schools-groups, or null for any
 * other url.
 * @param {Object<string, string>} schools group code -> school guid
 * @param {string} url requested url
 * @param {Object} [config] axios config (params.code, one code or several separated by commas)
 * @return {Object|null} axios-like response
 */
function schoolsGroupsResponse(schools, url, config) {
  if (!String(url).endsWith('/schools-groups')) {
    return null;
  }
  const codes = String((config && config.params && config.params.code) || '')
    .split(',')
    .map((code) => code.trim())
    .filter(Boolean);
  const list = schoolGroupsFrom(schools).filter((group) => codes.includes(group.code));
  return { data: { data: { length: list.length, left: 0, schoolGroups: list } } };
}

module.exports = { schoolGroupsFrom, withSchools, schoolsGroupsResponse };
