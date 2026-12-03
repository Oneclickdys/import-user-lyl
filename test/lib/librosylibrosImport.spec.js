const {
  EXPECTED_FIELDS,
  COLUMN,
  parseCsv,
  mapRole,
  parseGroupCodes,
  validateRow,
  dedupeRows,
  parseSchoolMap,
  summarize
} = require('../../lib/librosylibrosImport');

// Role guids come from api/helpers/users/users-ftd (getStudentGuid/getTeacherGuid).
const STUDENT_GUID = 'R01';
const TEACHER_GUID = 'R02';

// A canonical, well-formed 7-field student data row used across several cases.
const VALID_STUDENT_ROW = [
  'alice@example.com',
  'Alice',
  'Smith',
  'Estudiante',
  'GRP-1',
  'LIC-1',
  'pass123'
];

describe('librosylibrosImport', () => {
  describe('module constants', () => {
    it('should expose EXPECTED_FIELDS as 7', () => {
      expect(EXPECTED_FIELDS).toBe(7);
    });

    it('should map COLUMN names to their positional indices', () => {
      expect(COLUMN).toEqual({
        EMAIL: 0,
        NAME: 1,
        LASTNAME: 2,
        ROLE: 3,
        GROUP_CODE: 4,
        LICENSE_CODE: 5,
        PASSWORD: 6
      });
    });
  });

  describe('parseCsv', () => {
    it('should drop the header row and return only data rows', () => {
      const csv = [
        'email,name,lastname,role,group,license,password',
        'a@x.com,Ann,Lee,Estudiante,G1,L1,pw1',
        'b@x.com,Bob,Roe,Profesor,G2,L2,pw2'
      ].join('\n');

      const rows = parseCsv(csv);

      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual(['a@x.com', 'Ann', 'Lee', 'Estudiante', 'G1', 'L1', 'pw1']);
      expect(rows[1]).toEqual(['b@x.com', 'Bob', 'Roe', 'Profesor', 'G2', 'L2', 'pw2']);
    });

    it('should return [] for an empty string', () => {
      expect(parseCsv('')).toEqual([]);
    });

    it('should return [] when only a header row is present', () => {
      expect(parseCsv('email,name,lastname,role,group,license,password')).toEqual([]);
    });

    it('should strip a leading BOM from the first cell', () => {
      const csv = '﻿email,name,lastname,role,group,license,password\n' +
        'a@x.com,Ann,Lee,Estudiante,G1,L1,pw1';

      const rows = parseCsv(csv);

      expect(rows).toHaveLength(1);
      // The first data cell must not retain the BOM character.
      expect(rows[0][COLUMN.EMAIL]).toBe('a@x.com');
    });

    it('should skip empty lines between data rows', () => {
      const csv = [
        'email,name,lastname,role,group,license,password',
        'a@x.com,Ann,Lee,Estudiante,G1,L1,pw1',
        '',
        'b@x.com,Bob,Roe,Profesor,G2,L2,pw2',
        ''
      ].join('\n');

      const rows = parseCsv(csv);

      expect(rows).toHaveLength(2);
      expect(rows[1][COLUMN.EMAIL]).toBe('b@x.com');
    });

    it('should tolerate rows with a different column count (relax_column_count on)', () => {
      const csv = [
        'email,name,lastname,role,group,license,password',
        'a@x.com,Ann,Lee,Estudiante,G1,L1,pw1',
        'short@x.com,Sam,Tan,Profesor',
        'long@x.com,Liz,Vo,Estudiante,G3,L3,pw3,extra'
      ].join('\n');

      const rows = parseCsv(csv);

      expect(rows).toHaveLength(3);
      expect(rows[1]).toHaveLength(4);
      expect(rows[2]).toHaveLength(8);
    });

    it('should round-trip a normal 7-column row by index', () => {
      const csv = [
        'email,name,lastname,role,group,license,password',
        'alice@example.com,Alice,Smith,Estudiante,GRP-1,LIC-1,pass123'
      ].join('\n');

      const [row] = parseCsv(csv);

      expect(row).toHaveLength(EXPECTED_FIELDS);
      expect(row[COLUMN.EMAIL]).toBe('alice@example.com');
      expect(row[COLUMN.NAME]).toBe('Alice');
      expect(row[COLUMN.LASTNAME]).toBe('Smith');
      expect(row[COLUMN.ROLE]).toBe('Estudiante');
      expect(row[COLUMN.GROUP_CODE]).toBe('GRP-1');
      expect(row[COLUMN.LICENSE_CODE]).toBe('LIC-1');
      expect(row[COLUMN.PASSWORD]).toBe('pass123');
    });
  });

  describe('mapRole', () => {
    it('should map "Estudiante" to the student guid', () => {
      expect(mapRole('Estudiante')).toBe(STUDENT_GUID);
    });

    it('should map "Profesor" to the teacher guid', () => {
      expect(mapRole('Profesor')).toBe(TEACHER_GUID);
    });

    it('should map "Docente" to the teacher guid', () => {
      expect(mapRole('Docente')).toBe(TEACHER_GUID);
    });

    it('should be case-insensitive and trim surrounding whitespace', () => {
      expect(mapRole('  estudiante ')).toBe(STUDENT_GUID);
      expect(mapRole('PROFESOR')).toBe(TEACHER_GUID);
      expect(mapRole(' DOCENTE ')).toBe(TEACHER_GUID);
    });

    it('should return null for an unknown role string', () => {
      expect(mapRole('Administrador')).toBeNull();
      expect(mapRole('')).toBeNull();
    });

    it('should return null for non-string inputs', () => {
      expect(mapRole(null)).toBeNull();
      expect(mapRole(undefined)).toBeNull();
      expect(mapRole(42)).toBeNull();
    });
  });

  describe('validateRow', () => {
    it('should accept a valid 7-field student row and build a user payload', () => {
      const result = validateRow(VALID_STUDENT_ROW);

      expect(result).toEqual({
        valid: true,
        user: {
          email: 'alice@example.com',
          name: 'Alice',
          lastname: 'Smith',
          roleGuid: STUDENT_GUID,
          groupCode: 'GRP-1',
          groupCodes: ['GRP-1'],
          licenseCode: 'LIC-1',
          password: 'pass123'
        }
      });
    });

    it('should parse a comma-separated "grupo ID" into multiple group codes', () => {
      const row = ['multi@example.com', 'Mia', 'Vega', 'Estudiante', 'GRP-1, GRP-2 ,GRP-3', 'LIC-1', 'pw'];

      const result = validateRow(row);

      expect(result.valid).toBe(true);
      // Raw string kept intact (the batch endpoint splits it server-side)...
      expect(result.user.groupCode).toBe('GRP-1, GRP-2 ,GRP-3');
      // ...and a parsed, trimmed list is exposed for school resolution.
      expect(result.user.groupCodes).toEqual(['GRP-1', 'GRP-2', 'GRP-3']);
    });

    it('should map a teacher row to the teacher guid', () => {
      const row = ['bob@example.com', 'Bob', 'Roe', 'Profesor', 'G2', 'L2', 'pw2'];

      const result = validateRow(row);

      expect(result.valid).toBe(true);
      expect(result.user.roleGuid).toBe(TEACHER_GUID);
    });

    it('should reject a row with too few fields', () => {
      const row = ['a@x.com', 'Ann', 'Lee', 'Estudiante', 'G1', 'L1'];

      expect(validateRow(row)).toEqual({ valid: false, reason: 'invalid-field-count' });
    });

    it('should reject a row with too many fields', () => {
      const row = ['a@x.com', 'Ann', 'Lee', 'Estudiante', 'G1', 'L1', 'pw1', 'extra'];

      expect(validateRow(row)).toEqual({ valid: false, reason: 'invalid-field-count' });
    });

    it('should reject a non-array input as invalid-field-count', () => {
      expect(validateRow(null)).toEqual({ valid: false, reason: 'invalid-field-count' });
    });

    it('should reject an empty email', () => {
      const row = ['', 'Ann', 'Lee', 'Estudiante', 'G1', 'L1', 'pw1'];

      expect(validateRow(row)).toEqual({ valid: false, reason: 'empty-email' });
    });

    it('should reject a whitespace-only email', () => {
      const row = ['   ', 'Ann', 'Lee', 'Estudiante', 'G1', 'L1', 'pw1'];

      expect(validateRow(row)).toEqual({ valid: false, reason: 'empty-email' });
    });

    it('should reject an unknown role', () => {
      const row = ['a@x.com', 'Ann', 'Lee', 'Administrador', 'G1', 'L1', 'pw1'];

      expect(validateRow(row)).toEqual({ valid: false, reason: 'unknown-role' });
    });

    it('should trim the produced user fields', () => {
      const row = [
        '  alice@example.com ',
        '  Alice ',
        '  Smith ',
        '  Estudiante ',
        '  GRP-1 ',
        '  LIC-1 ',
        'pass123'
      ];

      const result = validateRow(row);

      expect(result.valid).toBe(true);
      expect(result.user).toEqual({
        email: 'alice@example.com',
        name: 'Alice',
        lastname: 'Smith',
        roleGuid: STUDENT_GUID,
        groupCode: 'GRP-1',
        groupCodes: ['GRP-1'],
        licenseCode: 'LIC-1',
        password: 'pass123'
      });
    });
  });

  describe('parseGroupCodes', () => {
    it('should return a single-element list for one code', () => {
      expect(parseGroupCodes('GRP-1')).toEqual(['GRP-1']);
    });

    it('should split a comma-separated list and trim each code', () => {
      expect(parseGroupCodes('GRP-1, GRP-2 ,GRP-3')).toEqual(['GRP-1', 'GRP-2', 'GRP-3']);
    });

    it('should drop empty segments from a trailing/double comma', () => {
      expect(parseGroupCodes('GRP-1,,GRP-2,')).toEqual(['GRP-1', 'GRP-2']);
    });

    it('should remove duplicate codes while preserving order', () => {
      expect(parseGroupCodes('GRP-1, GRP-2, GRP-1')).toEqual(['GRP-1', 'GRP-2']);
    });

    it('should return [] for empty, whitespace, or non-string input', () => {
      expect(parseGroupCodes('')).toEqual([]);
      expect(parseGroupCodes('   ')).toEqual([]);
      expect(parseGroupCodes(null)).toEqual([]);
      expect(parseGroupCodes(undefined)).toEqual([]);
    });
  });

  describe('dedupeRows', () => {
    it('should keep the first occurrence of an email and push later ones to duplicates', () => {
      const rows = [
        ['a@x.com', 'First', '', 'Estudiante', '', '', ''],
        ['a@x.com', 'Second', '', 'Estudiante', '', '', '']
      ];

      const { unique, duplicates } = dedupeRows(rows);

      expect(unique).toHaveLength(1);
      expect(unique[0][COLUMN.NAME]).toBe('First');
      expect(duplicates).toHaveLength(1);
      expect(duplicates[0][COLUMN.NAME]).toBe('Second');
    });

    it('should compare emails case-insensitively on the trimmed value', () => {
      const rows = [
        ['A@x.com', 'First', '', 'Estudiante', '', '', ''],
        ['a@x.com ', 'Second', '', 'Estudiante', '', '', '']
      ];

      const { unique, duplicates } = dedupeRows(rows);

      expect(unique).toHaveLength(1);
      expect(duplicates).toHaveLength(1);
    });

    it('should push empty-email rows to unique without colliding with each other', () => {
      const rows = [
        ['', 'A', '', 'Estudiante', '', '', ''],
        ['   ', 'B', '', 'Estudiante', '', '', '']
      ];

      const { unique, duplicates } = dedupeRows(rows);

      expect(unique).toHaveLength(2);
      expect(duplicates).toHaveLength(0);
    });

    it('should split real-world rows where rows 1 and 3 share an email', () => {
      const rows = [
        ['dup@x.com', 'One', '', 'Estudiante', '', '', ''],
        ['other@x.com', 'Two', '', 'Profesor', '', '', ''],
        ['dup@x.com', 'Three', '', 'Estudiante', '', '', '']
      ];

      const { unique, duplicates } = dedupeRows(rows);

      expect(unique).toHaveLength(2);
      expect(duplicates).toHaveLength(1);
      expect(duplicates[0][COLUMN.NAME]).toBe('Three');
    });
  });

  describe('summarize', () => {
    it('should count results grouped by their status field', () => {
      const results = [
        { status: 'created' },
        { status: 'created' },
        { status: 'skipped' },
        { status: 'error' },
        { status: 'created' }
      ];

      expect(summarize(results)).toEqual({ created: 3, skipped: 1, error: 1 });
    });

    it('should return {} for empty input', () => {
      expect(summarize([])).toEqual({});
    });

    it('should return {} for undefined input', () => {
      expect(summarize(undefined)).toEqual({});
    });

    it('should count results with a missing status under "unknown"', () => {
      const results = [{ status: 'created' }, {}, { status: undefined }];

      expect(summarize(results)).toEqual({ created: 1, unknown: 2 });
    });
  });

  describe('parseSchoolMap', () => {
    it('should map group codes to school guids, dropping the header', () => {
      const csv = 'grupo,escuela\nGRP-1,SCHOOL-A\nGRP-2,SCHOOL-B\n';

      expect(parseSchoolMap(csv)).toEqual({ 'GRP-1': 'SCHOOL-A', 'GRP-2': 'SCHOOL-B' });
    });

    it('should trim codes and guids', () => {
      const csv = 'grupo,escuela\n  GRP-1 , SCHOOL-A \n';

      expect(parseSchoolMap(csv)).toEqual({ 'GRP-1': 'SCHOOL-A' });
    });

    it('should skip rows missing a code or a guid', () => {
      const csv = 'grupo,escuela\nGRP-1,SCHOOL-A\n,SCHOOL-B\nGRP-3,\n';

      expect(parseSchoolMap(csv)).toEqual({ 'GRP-1': 'SCHOOL-A' });
    });

    it('should return {} for empty input', () => {
      expect(parseSchoolMap('')).toEqual({});
    });

    it('should return {} when only a header is present', () => {
      expect(parseSchoolMap('grupo,escuela\n')).toEqual({});
    });
  });
});
