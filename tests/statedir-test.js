// The installed Wall's state folder: where it is, and how it is locked before
// anything elevated reads from it. Real folders and a real junction in a temp
// dir; icacls and Get-Acl are faked, so this runs without admin.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { packagedStateDir, secureStateDir, SID } = require('../statedir');

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

check('lives in ProgramData', packagedStateDir({ ProgramData: 'C:\\ProgramData' }) === 'C:\\ProgramData\\The Wall');
check('defaults when ProgramData is unset', packagedStateDir({}) === path.join('C:\\ProgramData', 'The Wall'));

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-statedir-'));

function fakeRun(owner) {
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'powershell.exe') return { status: 0, stdout: owner + '\r\n' };
    return { status: 0, stdout: '' };
  };
  return { run, calls };
}

// 1. a fresh install: the folder is created, locked, nothing else touched
let dir = path.join(ROOT, 'fresh');
let f = fakeRun(SID.ADMINS);
let r = secureStateDir(dir, { run: f.run });
check('fresh: folder created', fs.statSync(dir).isDirectory());
check('fresh: ok', r.ok);
check('fresh: owner set to Administrators', f.calls.some((c) => c[0] === 'icacls' && c.includes('/setowner') && c.includes('*' + SID.ADMINS)));
const grant = f.calls.find((c) => c[0] === 'icacls' && c.includes('/grant:r'));
check('fresh: inheritance cut', !!grant && grant.includes('/inheritance:r'));
check('fresh: Users only read', !!grant && grant.includes(`*${SID.USERS}:(OI)(CI)RX`) && !grant.some((a) => a.startsWith(`*${SID.USERS}:`) && /F|M|W/.test(a.split(':')[1].replace(/\(OI\)|\(CI\)/g, ''))));
check('fresh: OWNER RIGHTS only read', !!grant && grant.includes(`*${SID.OWNER_RIGHTS}:(OI)(CI)RX`));
check('fresh: empty folder skips the child reset', !f.calls.some((c) => c.includes('/reset')));
check('fresh: owner not even asked', !f.calls.some((c) => c[0] === 'powershell.exe'));

// 2. our own folder from an earlier run: phone-tools kept, children reset
dir = path.join(ROOT, 'ours');
fs.mkdirSync(path.join(dir, 'phone-tools'), { recursive: true });
fs.writeFileSync(path.join(dir, 'phone-tools', 'wall-adb.exe'), 'ours');
f = fakeRun(SID.ADMINS);
r = secureStateDir(dir, { run: f.run });
check('ours: adb copy kept', fs.existsSync(path.join(dir, 'phone-tools', 'wall-adb.exe')));
check('ours: children reset to inherit', f.calls.some((c) => c[0] === 'icacls' && c.includes('/reset') && c[1] === path.join(dir, '*')));

// 3. a folder someone else made first: nothing in it survives
dir = path.join(ROOT, 'planted');
fs.mkdirSync(path.join(dir, 'phone-tools'), { recursive: true });
fs.writeFileSync(path.join(dir, 'phone-tools', 'wall-adb.exe'), 'evil');
fs.writeFileSync(path.join(dir, 'state.json'), '{"phone":{"adb":"C:\\\\evil.exe"}}');
f = fakeRun('S-1-5-21-1111-2222-3333-1001');
r = secureStateDir(dir, { run: f.run });
check('planted: phone-tools removed', !fs.existsSync(path.join(dir, 'phone-tools')));
check('planted: planted state.json removed too', !fs.existsSync(path.join(dir, 'state.json')));
check('planted: folder made again, empty', fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0);
check('planted: said why', r.steps.some((s) => s.includes('S-1-5-21-1111-2222-3333-1001')));

// 4. an unknown owner is treated as someone else's
dir = path.join(ROOT, 'unknown');
fs.mkdirSync(path.join(dir, 'phone-tools'), { recursive: true });
fs.writeFileSync(path.join(dir, 'state.json'), '{}');
f = fakeRun('');
secureStateDir(dir, { run: (cmd, args) => (cmd === 'powershell.exe' ? { status: 1, stdout: '' } : f.run(cmd, args)) });
check('unknown owner: everything removed', !fs.existsSync(path.join(dir, 'phone-tools')) && !fs.existsSync(path.join(dir, 'state.json')));

// 5. a junction planted at the path: removed, its target untouched
const target = path.join(ROOT, 'elsewhere');
fs.mkdirSync(target);
fs.writeFileSync(path.join(target, 'precious.txt'), 'keep me');
dir = path.join(ROOT, 'junction');
const mk = spawnSync('cmd', ['/c', 'mklink', '/J', dir, target], { encoding: 'utf8' });
if (mk.status === 0) {
  f = fakeRun(SID.ADMINS);
  r = secureStateDir(dir, { run: f.run });
  check('junction: replaced by a real folder', !fs.lstatSync(dir).isSymbolicLink() && fs.statSync(dir).isDirectory());
  check('junction: its target untouched', fs.readFileSync(path.join(target, 'precious.txt'), 'utf8') === 'keep me');
  check('junction: never locked the target', !f.calls.some((c) => c.includes(target)));
  check('junction: said so', r.steps.some((s) => s.includes('link')));
} else {
  console.log('SKIP — mklink /J unavailable here');
}

// 6. a file planted at the path
dir = path.join(ROOT, 'file');
fs.writeFileSync(dir, 'not a folder');
r = secureStateDir(dir, { run: fakeRun(SID.ADMINS).run });
check('file: replaced by a folder', fs.statSync(dir).isDirectory());

// 7. icacls failing is reported, never thrown
dir = path.join(ROOT, 'fails');
r = secureStateDir(dir, { run: (cmd) => ({ status: cmd === 'icacls' ? 5 : 0, stdout: '' }) });
check('icacls failure: not ok, with a reason', !r.ok && r.errors.some((e) => e.includes('icacls')));

fs.rmSync(ROOT, { recursive: true, force: true });
if (failures) { console.log(`${failures} FAILURES`); process.exit(1); }
console.log('ALL PASS — the installed state folder is only ever writable by admins');
