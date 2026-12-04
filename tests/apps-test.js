// Tests for held apps: which files can be held, how a state.json carries them,
// reading reg.exe's output, the hook planner, a real round trip through reg.exe
// (under HKCU, which needs no elevation — never the live IFEO key), and the
// blocking functions extracted from main.js the way the other suites do.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const APP = path.join(__dirname, '..');
const apps = require(path.join(APP, 'apps.js'));
const { loadState } = require(path.join(APP, 'state.js'));

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

// --- 1. appEntryFromPath ------------------------------------------------------
const env = { systemRoot: 'C:\\Windows', wallDir: 'C:\\Program Files\\The Wall' };
let e = apps.appEntryFromPath('C:\\Tools\\ADB_AppControl\\ADBAppControl.exe', env);
check('ADB AppControl can be held', e.exe === 'adbappcontrol.exe' && e.name === 'ADBAppControl' &&
  e.path === 'C:\\Tools\\ADB_AppControl\\ADBAppControl.exe');
check('a non-program is refused', !!apps.appEntryFromPath('D:\\notes.txt', env).error);
check('a shortcut is refused (the picker resolves them first)', !!apps.appEntryFromPath('C:\\x\\ADB AppControl.lnk', env).error);
check('anything inside Windows is refused', !!apps.appEntryFromPath('C:\\Windows\\System32\\notepad.exe', env).error);
check('Windows check is case-blind', !!apps.appEntryFromPath('c:\\windows\\regedit.exe', env).error);
check('a folder that merely starts like Windows is fine', !apps.appEntryFromPath('C:\\WindowsApps2\\tool.exe', env).error);
check('The Wall cannot hold itself', !!apps.appEntryFromPath('C:\\Program Files\\The Wall\\node_modules\\electron\\dist\\x.exe', env).error);
check('powershell is refused anywhere (the hook runs through it)', !!apps.appEntryFromPath('D:\\pwsh\\powershell.exe', env).error);
check('electron is refused anywhere', !!apps.appEntryFromPath('D:\\other\\electron.exe', env).error);

// --- 2. state.json carries apps ------------------------------------------------
const DIR = path.join(__dirname, 'apps-dir');
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
const write = (obj) => fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(obj));

write({ sites: ['youtube.com'] });
let st = loadState(DIR);
check('legacy state: no apps, no app unlocks', Array.isArray(st.apps) && st.apps.length === 0 &&
  JSON.stringify(st.appUnlocks) === '{}');

write({
  apps: [
    { exe: 'ADBAppControl.exe', path: 'C:\\Tools\\ADB_AppControl\\ADBAppControl.exe', name: 'ADB AppControl' },
    { exe: 'adbappcontrol.exe', path: 'D:\\elsewhere\\ADBAppControl.exe', name: 'dupe' },
    { exe: 'notes.txt' }, 'steam.exe', null,
    { exe: 'steam.exe', path: 5 },
  ],
  appUnlocks: [1, 2],
});
st = loadState(DIR);
check('names are lowercased, the first of a name wins', st.apps.length === 2 && st.apps[0].exe === 'adbappcontrol.exe' &&
  st.apps[0].name === 'ADB AppControl' && st.apps[0].path.startsWith('C:\\Tools'));
check('junk entries are dropped', st.apps.every((a) => a.exe.endsWith('.exe')));
check('a missing name falls back to the file name, a bad path to empty', st.apps[1].name === 'steam' && st.apps[1].path === '');
check('garbled appUnlocks → {}', JSON.stringify(st.appUnlocks) === '{}');
fs.rmSync(DIR, { recursive: true, force: true });

// --- 3. reading reg.exe ----------------------------------------------------------
const ownedOut = [
  '',
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\ADBAppControl.exe',
  '    TheWall    REG_SZ    1',
  '',
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\steam.exe',
  '    TheWall    REG_SZ    1',
  '',
  'Fin de la recherche : 2 correspondance(s) trouvée(s).',
].join('\r\n');
const owned = apps.parseOwned(ownedOut);
check('owned keys are read by leaf, lowercased', owned.size === 2 && owned.has('adbappcontrol.exe') && owned.has('steam.exe'));
check('no output → nothing owned', apps.parseOwned('').size === 0);
const cmd = apps.debuggerCommand('C:\\Program Files\\The Wall\\app-gate.ps1', 8737);
check('the debugger value is read back whole, quotes and spaces included',
  apps.parseDebugger(`\r\nHKEY_LOCAL_MACHINE\\x\\a.exe\r\n    Debugger    REG_SZ    ${cmd}\r\n\r\n`) === cmd);
check('no Debugger value → null', apps.parseDebugger('Erreur : introuvable') === null);

// --- 4. the planner --------------------------------------------------------------
const plan = (o, d, des) => apps.planIfeo({ owned: new Set(o), debuggers: new Map(d), desired: new Set(des), command: cmd });
let p = plan([], [], ['adbappcontrol.exe']);
check('a new hold is written', p.set.join() === 'adbappcontrol.exe' && p.clear.length === 0);
p = plan(['adbappcontrol.exe'], [['adbappcontrol.exe', cmd]], ['adbappcontrol.exe']);
check('an intact hold is left alone', p.set.length === 0 && p.clear.length === 0);
p = plan(['adbappcontrol.exe'], [['adbappcontrol.exe', null]], ['adbappcontrol.exe']);
check('a deleted Debugger is written back', p.set.join() === 'adbappcontrol.exe');
p = plan(['adbappcontrol.exe'], [['adbappcontrol.exe', 'notepad.exe']], ['adbappcontrol.exe']);
check('an edited Debugger is written back', p.set.join() === 'adbappcontrol.exe');
p = plan([], [['adbappcontrol.exe', cmd]], ['adbappcontrol.exe']);
check('a hook without our marker is rewritten (so it is ours to clear later)', p.set.join() === 'adbappcontrol.exe');
p = plan(['adbappcontrol.exe', 'steam.exe'], [], []);
check('unlocked or no longer held → ours are cleared', p.clear.sort().join() === 'adbappcontrol.exe,steam.exe' && p.set.length === 0);

// --- 5. a real round trip through reg.exe, under HKCU -----------------------------
const BASE = 'HKCU\\Software\\TheWallAppsTest';
const wipe = () => { for (const v of ['/reg:64', '/reg:32']) spawnSync('reg', ['delete', BASE, '/f', v], { windowsHide: true }); };
const debuggerIn = (exe, view) => apps.parseDebugger(spawnSync('reg', ['query', `${BASE}\\${exe}`, '/v', 'Debugger', '/reg:' + view], { encoding: 'utf8' }).stdout);
wipe();
let errs = apps.applyIfeo(['adbappcontrol.exe'], cmd, BASE);
check('holding writes without errors', errs.length === 0);
check('the hook reads back exactly, in the 64-bit view', debuggerIn('adbappcontrol.exe', '64') === cmd);
check('and in the 32-bit view', debuggerIn('adbappcontrol.exe', '32') === cmd);
spawnSync('reg', ['delete', `${BASE}\\adbappcontrol.exe`, '/v', 'Debugger', '/f', '/reg:64'], { windowsHide: true });
apps.applyIfeo(['adbappcontrol.exe'], cmd, BASE);
check('a hook deleted by hand comes back on the next pass', debuggerIn('adbappcontrol.exe', '64') === cmd);
spawnSync('reg', ['add', `${BASE}\\adbappcontrol.exe`, '/v', 'GlobalFlag', '/t', 'REG_SZ', '/d', 'keep', '/f', '/reg:64'], { windowsHide: true });
errs = apps.applyIfeo([], cmd, BASE);
check('releasing clears without errors', errs.length === 0);
check('released: no Debugger left in either view', debuggerIn('adbappcontrol.exe', '64') === null && debuggerIn('adbappcontrol.exe', '32') === null);
const rest = spawnSync('reg', ['query', `${BASE}\\adbappcontrol.exe`, '/reg:64'], { encoding: 'utf8' }).stdout;
// (the marker as a VALUE line — the test key's own path contains "TheWall")
check("released: another tool's value on the same key survives", /GlobalFlag/.test(rest) && !/^\s+TheWall\s/m.test(rest));
wipe();

// --- 6. the second prong: window titles -------------------------------------------
check('a title is trimmed and its spaces collapsed', apps.normalizeTitle('  ADB   AppControl ') === 'ADB AppControl');
check('one character is too loose to be a title', apps.normalizeTitle('A') === null);
check('a quote or a wildcard is refused (tasklist filter)', apps.normalizeTitle('ADB "x"') === null && apps.normalizeTitle('ADB*') === null);
check('over 60 characters is refused', apps.normalizeTitle('x'.repeat(61)) === null);
check('the query is starts-with, through tasklist itself',
  apps.titleQueryArgs('ADB AppControl').join('|') === '/FI|WINDOWTITLE eq ADB AppControl*|/FO|CSV|/NH');

const csv = [
  '"ADBAppControl.exe","14976","Console","1","101 628 Ko"',
  '"adb2.exe","2210","Console","1","99 000 Ko"',
  '"brave.exe","11452","Console","1","300 000 Ko"',
  '"explorer.exe","900","Console","1","80 000 Ko"',
  '"electron.exe","777","Console","1","80 000 Ko"',
].join('\r\n');
const found = apps.parseTasklistCsv(csv);
check('tasklist CSV is read as name + pid', found.length === 5 && found[0].exe === 'adbappcontrol.exe' && found[0].pid === 14976);
check("tasklist's localized \"no tasks\" line reads as nothing",
  apps.parseTasklistCsv('INFO : aucune tâche en service ne correspond aux critères spécifiés.').length === 0);
const targets = apps.titleTargets(found, 'adbappcontrol.exe');
check('a renamed copy is a target', targets.some((t) => t.exe === 'adb2.exe' && t.pid === 2210));
check('browsers, the shell and The Wall are spared', !targets.some((t) => ['brave.exe', 'explorer.exe', 'electron.exe'].includes(t.exe)));
check('the held exe under its own name is left to the name prong', !targets.some((t) => t.exe === 'adbappcontrol.exe'));

fs.mkdirSync(DIR, { recursive: true });
write({ apps: [
  { exe: 'a.exe', name: 'A app', title: 'ADB AppControl' },
  { exe: 'b.exe', name: 'B app', title: '' },
  { exe: 'c.exe', name: 'C app' },
  { exe: 'd.exe', name: 'D app', title: 'bad*' },
] });
st = loadState(DIR);
check('a title survives a load', st.apps[0].title === 'ADB AppControl');
check("an empty title stays off (it's how the prong is switched off)", st.apps[1].title === '');
check('a missing title falls back to the name', st.apps[2].title === 'C app');
check('an unusable title falls back to the name', st.apps[3].title === 'D app');
fs.rmSync(DIR, { recursive: true, force: true });

const ADB = 'C:\\Tools\\ADB_AppControl\\ADBAppControl.exe';
if (fs.existsSync(ADB)) {
  check("the default title comes from the program's own name", apps.productName(ADB) === 'ADB AppControl');
} else {
  console.log('SKIP — ADB AppControl not installed here');
}
check('no version info → empty product name', apps.productName('D:\\nowhere\\none.exe') === '');

// --- 7. the blocking functions, extracted from main.js -----------------------------
const SRC = fs.readFileSync(path.join(APP, 'main.js'), 'utf8');
function extractFunction(name) {
  const start = SRC.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`function ${name} not found`);
  let i = SRC.indexOf('{', start), depth = 0;
  for (; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return SRC.slice(start, i);
}
function extractConst(name) {
  const m = SRC.match(new RegExp(`const ${name} = .*;`));
  if (!m) throw new Error(`const ${name} not found`);
  return m[0];
}
const code = `
  ${extractConst('hostsOf')}
  ${extractConst('disabledHostSet')}
  ${extractFunction('parseHM')}
  ${extractFunction('activeScheduleSites')}
  ${extractFunction('walledSet')}
  ${extractFunction('desiredBlockedApps')}
  ${extractFunction('filterActive')}
  ${extractFunction('hardLockActive')}
  module.exports = { desiredBlockedApps, hardLockActive };
`;
const build = (state) => {
  const mod = { exports: {} };
  new Function('module', 'state', code)(mod, state);
  return mod.exports;
};
const NOW = Date.now();
const base = () => ({
  sites: [], schedules: [], unlocks: {}, keywords: [], openUntil: 0, settingsUntil: 0,
  apps: [{ exe: 'adbappcontrol.exe', path: 'D:\\x\\ADBAppControl.exe', name: 'ADBAppControl' }],
  appUnlocks: {},
  settings: { hardLock: true, adultFilter: false },
});

let m = build(base());
check('a held app is blocked', m.desiredBlockedApps(NOW).has('adbappcontrol.exe'));
check('a held app alone arms hard lock (it is something blocked)', m.hardLockActive() === true);

let s = base();
s.appUnlocks = { 'adbappcontrol.exe': NOW + 60000 };
m = build(s);
check('a stare opens it', m.desiredBlockedApps(NOW).size === 0);
check('an open app keeps hard lock active (no removing it meanwhile)', m.hardLockActive() === true);
check('the opening ends on time', m.desiredBlockedApps(NOW + 60000).has('adbappcontrol.exe'));

s = base();
s.openUntil = NOW + 30 * 60000;
m = build(s);
check("the door's opening opens apps too", m.desiredBlockedApps(NOW).size === 0 && m.hardLockActive() === true);

s = base();
s.settingsUntil = NOW + 60000;
m = build(s);
check('the settings window lifts the lock but opens no app', m.hardLockActive() === false && m.desiredBlockedApps(NOW).size === 1);

s = base();
s.apps = [];
m = build(s);
check('no apps, no walls, no filter → hard lock holds nothing', m.hardLockActive() === false);

s = base();
delete s.apps; delete s.appUnlocks;
m = build(s);
check('a state without apps blocks no app', m.desiredBlockedApps(NOW).size === 0);

console.log(failures === 0 ? '\nALL PASS — a held app opens only through a stare' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
