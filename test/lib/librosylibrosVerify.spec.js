const { matchUserByEmail, findGroupByCode, findLicenseByCode, isLicenseRedeemedBy, evaluateChecks } = require('../../lib/librosylibrosVerify');

describe('librosylibrosVerify', () => {
  describe('matchUserByEmail', () => {
    const users = [
      { guid: 'U1', email: 'alice@example.com', username: 'alice@example.com' },
      { guid: 'U2', email: 'bob@example.com', username: 'bob.username' }
    ];

    it('should match by exact email, case-insensitively', () => {
      expect(matchUserByEmail(users, 'ALICE@example.com')).toEqual(users[0]);
    });

    it('should match by exact username', () => {
      expect(matchUserByEmail(users, 'bob.username')).toEqual(users[1]);
    });

    it('should not match partial emails', () => {
      expect(matchUserByEmail(users, 'alice')).toBeNull();
    });

    it('should return null for empty email or missing list', () => {
      expect(matchUserByEmail(users, '')).toBeNull();
      expect(matchUserByEmail(null, 'alice@example.com')).toBeNull();
    });
  });

  describe('findGroupByCode', () => {
    const groups = [
      { guid: 'G1', code: 'ABC-1' },
      { guid: 'G2', code: 'ABC-12' }
    ];

    it('should match the exact code only', () => {
      expect(findGroupByCode(groups, 'ABC-1')).toEqual(groups[0]);
      expect(findGroupByCode(groups, 'ABC-12')).toEqual(groups[1]);
      expect(findGroupByCode(groups, 'ABC')).toBeNull();
    });

    it('should trim the needle and the group code', () => {
      expect(findGroupByCode([{ guid: 'G3', code: ' XYZ ' }], 'XYZ')).toEqual({ guid: 'G3', code: ' XYZ ' });
    });

    it('should be exact: a code that differs only in case does not match', () => {
      expect(findGroupByCode(groups, 'abc-1')).toBeNull();
      expect(findGroupByCode([{ guid: 'G4', code: 'abc-1' }], 'ABC-1')).toBeNull();
      // Both exist: each needle gets its own group, whatever the order.
      const both = [{ guid: 'G5', code: 'abc-1' }, { guid: 'G1', code: 'ABC-1' }];
      expect(findGroupByCode(both, 'ABC-1')).toEqual(both[1]);
      expect(findGroupByCode(both, 'abc-1')).toEqual(both[0]);
    });

    it('should be exact: a code that differs only in accents does not match', () => {
      expect(findGroupByCode([{ guid: 'G6', code: 'ESO-1Ñ' }], 'ESO-1N')).toBeNull();
      expect(findGroupByCode([{ guid: 'G6', code: 'ESO-1Ñ' }], 'ESO-1Ñ')).toEqual({ guid: 'G6', code: 'ESO-1Ñ' });
    });

    it('should ignore surrounding spaces on both sides, not inner ones', () => {
      expect(findGroupByCode(groups, '  ABC-1\t')).toEqual(groups[0]);
      expect(findGroupByCode([{ guid: 'G7', code: ' ABC-1 ' }], ' ABC-1')).toEqual({ guid: 'G7', code: ' ABC-1 ' });
      expect(findGroupByCode(groups, 'ABC -1')).toBeNull();
    });

    it('should return null for empty code or missing list', () => {
      expect(findGroupByCode(groups, '')).toBeNull();
      expect(findGroupByCode(undefined, 'ABC-1')).toBeNull();
    });
  });

  describe('findLicenseByCode', () => {
    const licenses = [
      { guid: 'L1', code: 'LIC-1' },
      { guid: 'L2', code: 'LIC-10' }
    ];

    it('should match the exact code only (endpoint filters by prefix)', () => {
      expect(findLicenseByCode(licenses, 'LIC-1')).toEqual(licenses[0]);
      expect(findLicenseByCode(licenses, 'LIC-10')).toEqual(licenses[1]);
      expect(findLicenseByCode(licenses, 'LIC')).toBeNull();
    });
  });

  describe('isLicenseRedeemedBy', () => {
    const license = { code: 'LIC-1', users: [{ person_guid: 'U1' }, { person_guid: 'U2' }] };

    it('should return true when the person is linked', () => {
      expect(isLicenseRedeemedBy(license, 'U1')).toBe(true);
    });

    it('should return false when the person is not linked', () => {
      expect(isLicenseRedeemedBy(license, 'U9')).toBe(false);
    });

    it('should return false for missing license, users or guid', () => {
      expect(isLicenseRedeemedBy(null, 'U1')).toBe(false);
      expect(isLicenseRedeemedBy({ code: 'LIC-1' }, 'U1')).toBe(false);
      expect(isLicenseRedeemedBy(license, '')).toBe(false);
    });
  });

  describe('evaluateChecks', () => {
    const BASE = {
      userFound: true,
      expectedGroupCodes: ['G-A', 'G-B'],
      codeToGuid: { 'G-A': 'GUID-A', 'G-B': 'GUID-B' },
      actualGroupGuids: ['GUID-A', 'GUID-B'],
      licenseCode: 'LIC-1',
      license: { code: 'LIC-1', users: [{ person_guid: 'U1' }] },
      personGuid: 'U1'
    };

    it('should return ok when everything matches', () => {
      expect(evaluateChecks(BASE)).toEqual({ status: 'ok', issues: [] });
    });

    it('should return user-missing without evaluating the rest', () => {
      expect(evaluateChecks({ ...BASE, userFound: false })).toEqual({ status: 'user-missing', issues: ['user-not-found'] });
    });

    it('should flag group codes that did not resolve', () => {
      const result = evaluateChecks({ ...BASE, codeToGuid: { 'G-A': 'GUID-A', 'G-B': null } });
      expect(result.status).toBe('mismatch');
      expect(result.issues).toEqual(['group-code-not-found(G-B)']);
    });

    it('should flag groups the user is not linked to', () => {
      const result = evaluateChecks({ ...BASE, actualGroupGuids: ['GUID-A'] });
      expect(result.status).toBe('mismatch');
      expect(result.issues).toEqual(['group-not-linked(G-B)']);
    });

    it('should flag a license that does not exist', () => {
      const result = evaluateChecks({ ...BASE, license: null });
      expect(result.status).toBe('mismatch');
      expect(result.issues).toEqual(['license-not-found(LIC-1)']);
    });

    it('should flag a license not redeemed by the user', () => {
      const result = evaluateChecks({ ...BASE, license: { code: 'LIC-1', users: [{ person_guid: 'OTHER' }] } });
      expect(result.status).toBe('mismatch');
      expect(result.issues).toEqual(['license-not-redeemed(LIC-1)']);
    });

    it('should skip the license check when the row has no license code', () => {
      const result = evaluateChecks({ ...BASE, licenseCode: '', license: null });
      expect(result).toEqual({ status: 'ok', issues: [] });
    });

    it('should accumulate every issue for the report detail', () => {
      const result = evaluateChecks({
        ...BASE,
        codeToGuid: { 'G-A': null, 'G-B': 'GUID-B' },
        actualGroupGuids: [],
        license: null
      });
      expect(result.status).toBe('mismatch');
      expect(result.issues).toEqual(['group-code-not-found(G-A)', 'group-not-linked(G-B)', 'license-not-found(LIC-1)']);
    });
  });
});
