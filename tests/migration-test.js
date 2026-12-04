// Migration + override tests for the staged state.js (legacy string sites ->
// per-site objects). Runs entirely in a temp dir; never touches real state.
const fs = require('node:fs');
const path = require('node:path');

const MOD = path.join(__dirname, '..', 'state.js');
const { loadState, saveState, normalizeSites, DEFAULTS } = require(MOD);

const DIR = path.join(__dirname, 'migration-dir');
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

// --- 1. legacy file exactly like the user's real one -------------------------
const legacy = {
  sites: ['youtube.com', 'reddit.com'],
  schedules: [{ id: 'a', days: [1, 2], start: '09:00', end: '18:00', sites: null }],
  unlocks: { 'youtube.com': 1789000000000 },
  settings: { requiredSeconds: 20, unlockMinutes: 15, sens: 0.4, recover: 4, softGrace: 2, ready: 1.5, shake: 0.6, hard: false, hardLock: true },
};
fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(legacy, null, 2));

const s = loadState(DIR);
check('no load error', loadState.lastError === null);
check('legacy strings became objects', s.sites.length === 2 && typeof s.sites[0] === 'object');
check('hosts preserved in order', s.sites.map((x) => x.host).join() === 'youtube.com,reddit.com');
check('overrides start null (inherit)', s.sites.every((x) => x.stareSeconds === null && x.unlockMinutes === null));
check('legacy strings default to enabled', s.sites.every((x) => x.enabled === true));
check('schedules untouched', JSON.stringify(s.schedules) === JSON.stringify(legacy.schedules));
check('unlocks untouched', s.unlocks['youtube.com'] === 1789000000000);
check('existing settings preserved', s.settings.hardLock === true && s.settings.requiredSeconds === 20);
check('new settings defaulted', s.settings.disarmSeconds === 60 && s.settings.companionEnforcement === false && s.settings.companionGraceSeconds === 60);

// --- 2. round-trip: migrated shape saves and reloads identically -------------
s.sites[0].stareSeconds = 45;
s.sites[0].unlockMinutes = 2;
s.sites[1].enabled = false; // toggled off, not removed
saveState(DIR, s);
const s2 = loadState(DIR);
check('override persists', s2.sites[0].stareSeconds === 45 && s2.sites[0].unlockMinutes === 2);
check('sibling still inherits', s2.sites[1].stareSeconds === null);
check('off flag persists', s2.sites[1].enabled === false);
check('untouched entry stays enabled', s2.sites[0].enabled === true);
check('reload is stable (idempotent)', JSON.stringify(s2.sites) === JSON.stringify(s.sites));

// --- 3. normalizeSites edge cases -------------------------------------------
const messy = normalizeSites([
  'YouTube.com ', { host: ' Reddit.com' }, { host: 'x.com', stareSeconds: '30', unlockMinutes: 0 },
  { host: 'y.com', stareSeconds: -5, unlockMinutes: 'abc' }, { host: 'youtube.com' }, { host: '' }, null, 42,
  { host: 'off.com', enabled: false }, { host: 'junk.com', enabled: 'nope' }, { host: 'noflag.com' },
]);
check('case/whitespace normalized', messy[0].host === 'youtube.com' && messy[1].host === 'reddit.com');
check('numeric string override kept', messy[2].stareSeconds === 30);
check('zero override -> inherit', messy[2].unlockMinutes === null);
check('negative/NaN -> inherit', messy[3].stareSeconds === null && messy[3].unlockMinutes === null);
check('duplicate host dropped', messy.filter((m) => m.host === 'youtube.com').length === 1);
check('empty/invalid entries dropped', messy.length === 7);
check('non-array -> []', normalizeSites('nope').length === 0 && normalizeSites(undefined).length === 0);
check('explicit false turns off', messy.find((m) => m.host === 'off.com').enabled === false);
check('only a literal false turns off (junk stays on)', messy.find((m) => m.host === 'junk.com').enabled === true);
check('missing enabled defaults on', messy.find((m) => m.host === 'noflag.com').enabled === true);

// --- 4. corrupt file still reports the error (load-bearing behavior) ---------
fs.writeFileSync(path.join(DIR, 'state.json'), '{ broken');
const s3 = loadState(DIR);
check('corrupt file surfaces lastError', typeof loadState.lastError === 'string' && loadState.lastError.length > 0);
check('corrupt file yields defaults', s3.sites.length === 0);

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
