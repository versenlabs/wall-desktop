// Tests for the per-site "off" toggle: a disabled site keeps its host and
// overrides in state.sites but must never appear in a blocked set — whether
// it got there via the plain sites list or via an active schedule window.
// Extracts the real functions from main.js (which has Electron-only top-level
// side effects, so it can't be require()'d directly) and runs them against a
// stubbed `state`, exactly like tests/enforcement-test.js does.
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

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
  module.exports = { desiredBlockedSet, hardLockActive, activeScheduleSites };
`;

function build(state) {
  const mod = { exports: {} };
  new Function('module', 'state', code)(mod, state);
  return mod.exports;
}

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

// today, pinned to a fixed hour so an "active right now" schedule is stable
// regardless of when the suite runs
const today = new Date();
today.setHours(10, 0, 0, 0);
const DAY = today.getDay();
const NOW = today.getTime();

// --- 1. a disabled site never enters the blocked set -------------------------
let m = build({
  sites: [
    { host: 'youtube.com', stareSeconds: null, unlockMinutes: null, enabled: true },
    { host: 'reddit.com', stareSeconds: null, unlockMinutes: null, enabled: false },
  ],
  schedules: [],
  unlocks: {},
  settings: { hardLock: false },
});
let blocked = m.desiredBlockedSet(NOW);
check('enabled site is blocked', blocked.has('youtube.com'));
check('disabled site is never blocked', !blocked.has('reddit.com'));

// --- 2. disabled beats an active schedule's "all sites" fallback -------------
m = build({
  sites: [
    { host: 'youtube.com', stareSeconds: null, unlockMinutes: null, enabled: true },
    { host: 'reddit.com', stareSeconds: null, unlockMinutes: null, enabled: false },
  ],
  schedules: [{ id: 'a', days: [DAY], start: '00:00', end: '23:59', sites: null }],
  unlocks: {},
  settings: { hardLock: false },
});
blocked = m.desiredBlockedSet(NOW);
check('schedule fallback still respects off', !blocked.has('reddit.com'));
check('schedule fallback still blocks enabled sites', blocked.has('youtube.com'));

// --- 3. disabled beats an EXPLICIT schedule site list -------------------------
m = build({
  sites: [{ host: 'reddit.com', stareSeconds: null, unlockMinutes: null, enabled: false }],
  schedules: [{ id: 'a', days: [DAY], start: '00:00', end: '23:59', sites: ['reddit.com'] }],
  unlocks: {},
  settings: { hardLock: false },
});
blocked = m.desiredBlockedSet(NOW);
check('explicit schedule entry still respects off', !blocked.has('reddit.com'));

// --- 4. re-enabling restores blocking -----------------------------------------
m = build({
  sites: [{ host: 'reddit.com', stareSeconds: null, unlockMinutes: null, enabled: true }],
  schedules: [],
  unlocks: {},
  settings: { hardLock: false },
});
blocked = m.desiredBlockedSet(NOW);
check('turning back on restores the block', blocked.has('reddit.com'));

// --- 5. hard lock only counts what is actually blocked ------------------------
m = build({
  sites: [{ host: 'reddit.com', stareSeconds: null, unlockMinutes: null, enabled: false }],
  schedules: [],
  unlocks: {},
  settings: { hardLock: true },
});
check('hard lock is not active when every site is off', m.hardLockActive() === false);

m = build({
  sites: [{ host: 'reddit.com', stareSeconds: null, unlockMinutes: null, enabled: true }],
  schedules: [],
  unlocks: {},
  settings: { hardLock: true },
});
check('hard lock is active once a site is actually blocked', m.hardLockActive() === true);

console.log(failures === 0 ? '\nALL PASS — the off toggle never leaks a disabled site into a blocked set' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
