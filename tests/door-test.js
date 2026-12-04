// Tests for hard lock's two doors: the openings-per-day count, the settings
// request's stages, migration of a state.json that predates the doors, and the
// blocking functions extracted from main.js (the same way the other suites do):
// an opening empties the blocked set while hard lock stays active, the settings
// window lifts the lock, and a full set of unlocks no longer reads as "nothing
// blocked". Runs in a temp dir; never touches real state.
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..');
const { opensLeft, disarmStage, normalizeDisarmRequest, loadState, DEFAULTS, DOOR } = require(path.join(APP, 'state.js'));

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

// --- 1. opensLeft: the count belongs to its day ------------------------------
check('fresh day, one per day → 1 left', opensLeft({ day: '', used: 0, perDay: 1 }, '2026-10-10') === 1);
check('used today → 0 left', opensLeft({ day: '2026-10-10', used: 1, perDay: 1 }, '2026-10-10') === 0);
check('used yesterday → resets to 1', opensLeft({ day: '2026-10-09', used: 1, perDay: 1 }, '2026-10-10') === 1);
check('two per day, one used → 1 left', opensLeft({ day: '2026-10-10', used: 1, perDay: 2 }, '2026-10-10') === 1);
check('zero per day → never opens', opensLeft({ day: '', used: 0, perDay: 0 }, '2026-10-10') === 0);
check('overspent never goes negative', opensLeft({ day: '2026-10-10', used: 5, perDay: 1 }, '2026-10-10') === 0);

// --- 2. disarmStage: pending → ready → expired, edges exact ------------------
const req = { requestedAt: 1000, ripeAt: 5000, expiresAt: 9000 };
check('no request → none', disarmStage(null, 1) === 'none');
check('before ripe → pending', disarmStage(req, 4999) === 'pending');
check('at ripe → ready', disarmStage(req, 5000) === 'ready');
check('just before expiry → ready', disarmStage(req, 8999) === 'ready');
check('at expiry → expired', disarmStage(req, 9000) === 'expired');

// --- 3. a stored request survives only whole and in order ---------------------
check('a sound request survives', JSON.stringify(normalizeDisarmRequest(req)) === JSON.stringify(req));
check('junk → null', normalizeDisarmRequest('soon') === null);
check('missing ripeAt → null (never ripe early)', normalizeDisarmRequest({ requestedAt: 1000, expiresAt: 9000 }) === null);
check('ripe before requested → null', normalizeDisarmRequest({ requestedAt: 5000, ripeAt: 1000, expiresAt: 9000 }) === null);
check('expires before ripe → null', normalizeDisarmRequest({ requestedAt: 1000, ripeAt: 5000, expiresAt: 4000 }) === null);

// --- 4. loadState: a state.json from before the doors -------------------------
const DIR = path.join(__dirname, 'door-dir');
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
const write = (obj) => fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(obj));

write({ sites: ['youtube.com'], settings: { hardLock: true, disarmSeconds: 500 } });
let st = loadState(DIR);
check('legacy: closed, no request, nothing used', st.openUntil === 0 && st.settingsUntil === 0 && st.disarmRequest === null && st.opensToday === 0 && st.openDay === '');
check('legacy: door settings take their defaults', st.settings.waitMinutes === 20 && st.settings.openMinutes === 30 &&
  st.settings.opensPerDay === 1 && st.settings.disarmDelayHours === 24);
check('legacy: the old disarm stare length is kept as the door stare', st.settings.disarmSeconds === 500);
check('legacy: hard lock stays armed', st.settings.hardLock === true);

write({ openUntil: -5, openDay: 'tuesday', opensToday: 'x', settingsUntil: 'later', disarmRequest: { ripeAt: 1 },
  settings: { waitMinutes: 0, openMinutes: 9999, opensPerDay: -1, disarmDelayHours: 'a day' } });
st = loadState(DIR);
check('garbled door fields fall back to closed / none', st.openUntil === 0 && st.openDay === '' &&
  st.opensToday === 0 && st.settingsUntil === 0 && st.disarmRequest === null);
check('waitMinutes clamps up to its floor', st.settings.waitMinutes === DOOR.range.waitMinutes[0]);
check('openMinutes clamps down to its ceiling', st.settings.openMinutes === DOOR.range.openMinutes[1]);
check('opensPerDay clamps to 0, not negative', st.settings.opensPerDay === 0);
check('unparseable notice hours → default', st.settings.disarmDelayHours === DEFAULTS.settings.disarmDelayHours);

write({ openUntil: 1789000000000, openDay: '2026-10-10', opensToday: 1, settingsUntil: 1789000600000, disarmRequest: req });
st = loadState(DIR);
check('a sound door state round-trips', st.openUntil === 1789000000000 && st.openDay === '2026-10-10' &&
  st.opensToday === 1 && st.settingsUntil === 1789000600000 && st.disarmRequest.ripeAt === 5000);
fs.rmSync(DIR, { recursive: true, force: true });

// --- 5. the blocking functions, extracted from main.js ------------------------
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
  ${extractFunction('desiredBlockedSet')}
  ${extractFunction('filterActive')}
  ${extractFunction('hardLockActive')}
  module.exports = { desiredBlockedSet, hardLockActive, walledSet };
`;
const build = (state) => {
  const mod = { exports: {} };
  new Function('module', 'state', code)(mod, state);
  return mod.exports;
};
const NOW = Date.now();
const base = () => ({
  sites: [
    { host: 'youtube.com', stareSeconds: null, unlockMinutes: null, enabled: true },
    { host: 'substack.com', stareSeconds: null, unlockMinutes: null, enabled: true },
  ],
  schedules: [],
  unlocks: {},
  keywords: [],
  openUntil: 0,
  settingsUntil: 0,
  settings: { hardLock: true, adultFilter: false },
});

let m = build(base());
check('armed with walls → hard lock active', m.hardLockActive() === true);
check('nothing open → both walls blocked', m.desiredBlockedSet(NOW).size === 2);

let s = base();
s.openUntil = NOW + 30 * 60000;
m = build(s);
check('during an opening nothing is blocked', m.desiredBlockedSet(NOW).size === 0);
check('during an opening hard lock is STILL active (no editing the blocks away)', m.hardLockActive() === true);
check('the opening ends on time', m.desiredBlockedSet(s.openUntil).size === 2);

s = base();
s.unlocks = { 'youtube.com': NOW + 60000, 'substack.com': NOW + 60000 };
m = build(s);
check('every site unlocked → nothing blocked', m.desiredBlockedSet(NOW).size === 0);
check('every site unlocked → hard lock still active (the old hole is closed)', m.hardLockActive() === true);

s = base();
s.settingsUntil = NOW + 10 * 60000;
m = build(s);
check('the settings window lifts hard lock', m.hardLockActive() === false);
check('the settings window opens no walls', m.desiredBlockedSet(NOW).size === 2);

s = base();
s.settingsUntil = NOW - 1;
m = build(s);
check('a finished settings window re-arms by itself', m.hardLockActive() === true);

s = base();
s.sites.forEach((x) => { x.enabled = false; });
m = build(s);
check('every wall switched off → hard lock holds nothing', m.hardLockActive() === false);

s = base();
delete s.openUntil; delete s.settingsUntil;
m = build(s);
check('a state without the door fields blocks as before', m.desiredBlockedSet(NOW).size === 2 && m.hardLockActive() === true);

console.log(failures === 0 ? '\nALL PASS — the doors open access, never the blocks' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
