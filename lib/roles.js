'use strict';

/*
 * Role guids used by the i2c server. Mirrors the two values the import needs
 * from i2c_v2's api/helpers/users/users-ftd.js (STUDENT = R01, TEACHER = R02).
 */

const STUDENT = 'R01';
const TEACHER = 'R02';

function getStudentGuid() {
  return STUDENT;
}

function getTeacherGuid() {
  return TEACHER;
}

module.exports = {
  getStudentGuid,
  getTeacherGuid
};
