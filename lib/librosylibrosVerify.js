'use strict';

/*
 * TAN-8589 - Pure verification logic for the Libros y Libros migration.
 *
 * Given the data fetched over HTTP (school users, school groups, personal
 * licenses) these helpers decide, per CSV row, whether the migration left the
 * user correctly created, linked to its groups and with its license redeemed.
 * Everything here is pure / in-memory so it can be unit-tested without HTTP.
 */

/**
 * Find a school user by exact email or username match (case-insensitive).
 * The list endpoints search with LIKE, so the exact match is done here.
 * @param {Array<Object>} users users returned by the students/teachers list
 * @param {string} email the email to match
 * @return {Object|null} the matching user, or null
 */
function matchUserByEmail(users, email) {
  const needle = String(email || '').trim().toLowerCase();
  if (needle === '' || !Array.isArray(users)) {
    return null;
  }
  return (
    users.find((user) => {
      const userEmail = String(user.email || '').trim().toLowerCase();
      const username = String(user.username || '').trim().toLowerCase();
      return userEmail === needle || username === needle;
    }) || null
  );
}

/**
 * Find a school group by exact code match (trimmed).
 * The groups list endpoint searches with LIKE on the name too, so the exact
 * match on the code is done here.
 * @param {Array<Object>} groups groups returned by the school groups list
 * @param {string} code the group code to match
 * @return {Object|null} the matching group, or null
 */
function findGroupByCode(groups, code) {
  // Case- and accent-insensitive, like i2c (MySQL) when it links groups by code.
  const comparable = (value) =>
    String(value || '')
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  const needle = comparable(code);
  if (needle === '' || !Array.isArray(groups)) {
    return null;
  }
  return groups.find((group) => comparable(group.code) === needle) || null;
}

/**
 * Find a personal license by exact code match. The /licenses/personals
 * endpoint filters with LIKE 'code%', so the exact match is done here.
 * @param {Array<Object>} licenses licenses returned by GET /licenses/personals
 * @param {string} code the license code to match
 * @return {Object|null} the matching license, or null
 */
function findLicenseByCode(licenses, code) {
  const needle = String(code || '').trim();
  if (needle === '' || !Array.isArray(licenses)) {
    return null;
  }
  return licenses.find((license) => String(license.code || '').trim() === needle) || null;
}

/**
 * Check whether a personal license is redeemed by (linked to) a person.
 * The license object carries the license_personals_x_persons rows in `users`.
 * @param {Object|null} license license object with a users array
 * @param {string} personGuid the person guid to look for
 * @return {boolean} true when the person is linked to the license
 */
function isLicenseRedeemedBy(license, personGuid) {
  if (!license || !Array.isArray(license.users) || !personGuid) {
    return false;
  }
  return license.users.some((user) => user.person_guid === personGuid);
}

/**
 * Evaluate every check for a row and build its issue list.
 * @param {Object} input evaluation input
 * @param {boolean} input.userFound whether the user was found in the school
 * @param {Array<string>} input.expectedGroupCodes group codes from the CSV
 * @param {Object<string, string|null>} input.codeToGuid resolved code -> group guid (null when the code did not resolve)
 * @param {Array<string>} input.actualGroupGuids guids of the groups the user is actually linked to
 * @param {string} input.licenseCode license code from the CSV (may be empty)
 * @param {Object|null} input.license the fetched license (with users), or null
 * @param {string} input.personGuid the found user's guid
 * @return {{status: string, issues: Array<string>}} evaluation result
 */
function evaluateChecks(input) {
  if (!input.userFound) {
    return { status: 'user-missing', issues: ['user-not-found'] };
  }

  const issues = [];
  const codeToGuid = input.codeToGuid || {};
  const actualGuids = Array.isArray(input.actualGroupGuids) ? input.actualGroupGuids : [];

  (input.expectedGroupCodes || []).forEach((code) => {
    const guid = codeToGuid[code];
    if (!guid) {
      issues.push(`group-code-not-found(${code})`);
    } else if (actualGuids.indexOf(guid) === -1) {
      issues.push(`group-not-linked(${code})`);
    }
  });

  const licenseCode = String(input.licenseCode || '').trim();
  if (licenseCode !== '') {
    if (!input.license) {
      issues.push(`license-not-found(${licenseCode})`);
    } else if (!isLicenseRedeemedBy(input.license, input.personGuid)) {
      issues.push(`license-not-redeemed(${licenseCode})`);
    }
  }

  return { status: issues.length > 0 ? 'mismatch' : 'ok', issues };
}

module.exports = {
  matchUserByEmail,
  findGroupByCode,
  findLicenseByCode,
  isLicenseRedeemedBy,
  evaluateChecks
};
