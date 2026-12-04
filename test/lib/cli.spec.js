/*
 * The command-line entry points (npm run import / verify), run as real child
 * processes against the in-process fake i2c.
 */
const FS = require('fs');
const OS = require('os');
const PATH = require('path');
const { spawn } = require('child_process');
const { createMockI2c } = require('../helpers/mockI2c');
const { schoolGroupsFrom } = require('../helpers/schools');

const BIN = PATH.join(__dirname, '..', '..', 'bin');
const HEADER = 'correo,Nombre,Apellido,Rol,grupo ID,Codigo de licencia,contraseña';

function run(script, args, env, cwd) {
  return new Promise((resolve) => {
    const cleanEnv = Object.assign({}, process.env, { ADMIN_TOKEN: '', ADMIN_EMAIL: '', ADMIN_PASSWORD: '', IMPORT_CONCURRENCY: '', CHANGE_PASSWORD: '', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }, env);
    const child = spawn(process.execPath, [PATH.join(BIN, script)].concat(args), { cwd, env: cleanEnv });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stdout += chunk));
    child.on('close', (code) => resolve({ code, stdout }));
  });
}

describe('CLI', () => {
  let mock;
  let baseUrl;
  let dir;
  let env;

  beforeEach(async () => {
    mock = createMockI2c();
    mock.state.schoolGroups = schoolGroupsFrom({ G1: 'SCHOOL-1' });
    baseUrl = await mock.start();
    dir = FS.mkdtempSync(PATH.join(OS.tmpdir(), 'lyl-cli-'));
    FS.writeFileSync(PATH.join(dir, 'users.csv'), [HEADER, 'ana@x.com,Ana,Pérez,Estudiante,G1,LIC1,pw', 'ANA@x.com,Dup,P,Estudiante,G1,LIC1,pw', '"=cmd@x.com",Eq,Q,Profesor,G1,LIC2,'].join('\n'));
    env = { BASE_URL: baseUrl, ADMIN_EMAIL: 'admin@mock', ADMIN_PASSWORD: 'good' };
  });

  afterEach(async () => {
    await mock.stop();
    FS.rmSync(dir, { recursive: true, force: true });
  });

  const reports = (prefix) => FS.readdirSync(dir).filter((name) => name.startsWith(prefix));

  it('prints usage and exits 1 without a CSV path', async () => {
    const out = await run('import-librosylibros.js', [], env, dir);
    expect(out.code).toBe(1);
    expect(out.stdout).toMatch(/^Usage: /);
    expect(mock.calls).toEqual([]);
  });

  it('exits 1 with i2c\'s reason when the admin login fails', async () => {
    const out = await run('import-librosylibros.js', ['users.csv', '--live'], Object.assign({}, env, { ADMIN_PASSWORD: 'bad' }), dir);
    expect(out.code).toBe(1);
    expect(out.stdout).toContain('Admin auth failed: Invalid credentials');
    expect(mock.calls.map((call) => call.url)).toEqual(['/login']);
  });

  it('dry-runs by default, imports with --live and verifies, writing the original report files', async () => {
    const dry = await run('import-librosylibros.js', ['users.csv'], env, dir);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain('=== Summary (DRY-RUN) ===\ntotal rows processed: 3\ndry-run: 2\nskipped-duplicate: 1\n');
    // Besides the login, a dry-run only asks i2c the school of each group code.
    expect(mock.calls.map((call) => `${call.method} ${call.url.split('?')[0]}`)).toEqual(['POST /login', 'GET /schools-groups']);
    expect(dry.stdout).toContain('Schools: asked to i2c (GET /schools-groups)');
    expect(dry.stdout).toContain('Group codes in i2c: 1 found of 1 (not found 0, in several schools 0, invalid 0, too many results 0)');
    expect(reports('migration_report_')).toHaveLength(1);
    expect(reports('skipped_duplicates_')).toHaveLength(1);

    const notYet = await run('verify-librosylibros.js', ['users.csv'], env, dir);
    expect(notYet.code).toBe(1);
    expect(notYet.stdout).toContain('user-missing: 2');

    FS.readdirSync(dir).filter((name) => name.includes('report')).forEach((name) => FS.unlinkSync(PATH.join(dir, name)));
    const live = await run('import-librosylibros.js', ['--live', 'users.csv'], Object.assign({}, env, { CHANGE_PASSWORD: '0' }), dir);
    expect(live.code).toBe(0);
    expect(live.stdout).toContain('=== Summary (LIVE) ===\ntotal rows processed: 3\ncreated: 2\nskipped-duplicate: 1\n');
    expect(Object.values(mock.state.users).map((user) => [user.email, user.resource, user.password, user.changePassword])).toEqual([
      ['ana@x.com', 'students', 'pw', 0],
      ['=cmd@x.com', 'teachers', 'Inicio.01', 0]
    ]);
    // Same file format as the original script: no BOM, no formula prefix.
    expect(FS.readFileSync(PATH.join(dir, reports('migration_report_')[0]), 'utf8')).toBe(
      ['email,name,status,detail', 'ANA@x.com,Dup,skipped-duplicate,duplicate-in-file', 'ana@x.com,Ana,created,created+linked-groups(G1); redeemed(LIC1)', '=cmd@x.com,Eq,created,created+linked-groups(G1); redeemed(LIC2)', ''].join('\n')
    );

    const verified = await run('verify-librosylibros.js', ['users.csv'], env, dir);
    expect(verified.code).toBe(0);
    expect(verified.stdout).toContain('=== Summary (verification) ===\ntotal rows processed: 3\nok: 2\nskipped-duplicate: 1\n');
    expect(reports('verification_report_')).toHaveLength(1);
  }, 30000);

  it.each([['import-librosylibros.js'], ['verify-librosylibros.js']])('%s exits 1 without writing or reporting anything when the school lookup fails', async (script) => {
    mock.state.schoolsGroupsMode = 'broken';
    const out = await run(script, ['users.csv', '--live'], env, dir);
    expect(out.code).toBe(1);
    expect(out.stdout).toMatch(/No se pudo consultar en i2c el colegio del grupo G1 \(GET \/schools-groups\)/);
    expect(mock.calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual(['/login']);
    expect(FS.readdirSync(dir)).toEqual(['users.csv']);
  }, 30000);
});
