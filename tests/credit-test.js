// Credit-mode tests: the merciful mint rule (creditGrant), the local day key,
// legacy-state migration + normalization of the new fields, and the spend cost
// source (effectiveFor, extracted from main.js the same way the other suites do).
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..');
const { creditGrant, localDayKey, loadState, saveState, DEFAULTS } = require(path.join(APP, 'state.js'));

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

// --- 1. creditGrant: the merciful step function (returns SECONDS) -------------
// Full completion earns 100%, an early exit at/after halfway earns a FLAT 50%,
// and before halfway earns nothing. rate 0.5, 10 min → full 300s (5 min).
const g = (o) => creditGrant({ earnRate: 0.5, dailyCap: 0, earnedToday: 0, medMinutes: 10, ...o });

check('completed → full (10min*60*0.5 = 300s)', g({ completed: true, fraction: 1 }) === 300);
// the exact bug the user hit: a 1-min sit at 0.5 must bank 30s, not floor to 0
check('1-min completed sit banks 30s (not floored to 0)', creditGrant({ completed: true, fraction: 1, medMinutes: 1, earnRate: 0.5, dailyCap: 0, earnedToday: 0 }) === 30);
check('early exit before half → 0', g({ completed: false, fraction: 0.49 }) === 0);
check('early exit exactly at half → 150s', g({ completed: false, fraction: 0.5 }) === 150);
check('early exit at 95% → still 150s (flat, no gain past half)', g({ completed: false, fraction: 0.95 }) === 150);
check('the 50–100% dead zone is flat', g({ completed: false, fraction: 0.5 }) === g({ completed: false, fraction: 0.99 }));
check('finishing beats a halfway bail-out', g({ completed: true, fraction: 1 }) > g({ completed: false, fraction: 0.9 }));

// rounds to whole seconds
check('full at rate 0.3 (10min → 180s)', creditGrant({ completed: true, fraction: 1, medMinutes: 10, earnRate: 0.3, dailyCap: 0, earnedToday: 0 }) === 180);
check('half at rate 0.3, f0.6 (→ 90s)', creditGrant({ completed: false, fraction: 0.6, medMinutes: 10, earnRate: 0.3, dailyCap: 0, earnedToday: 0 }) === 90);

// --- 2. creditGrant: the daily cap throttles earning (cap is MINUTES) ---------
check('cap 0 = unlimited (full 300s despite huge earnedToday)', g({ completed: true, fraction: 1, dailyCap: 0, earnedToday: 999999 }) === 300);
check('cap limits to remaining room (cap 60min=3600s, earned 3400s → 200s)', creditGrant({ completed: true, fraction: 1, medMinutes: 10, earnRate: 0.5, dailyCap: 60, earnedToday: 3400 }) === 200);
check('cap already reached → 0', creditGrant({ completed: true, fraction: 1, medMinutes: 10, earnRate: 0.5, dailyCap: 60, earnedToday: 3600 }) === 0);
check('never negative when over cap', creditGrant({ completed: true, fraction: 1, medMinutes: 10, earnRate: 0.5, dailyCap: 60, earnedToday: 999999 }) === 0);

// --- 3. localDayKey: local calendar day, YYYY-MM-DD ---------------------------
check('day key shape is YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(localDayKey()));
check('day key is local, zero-padded', localDayKey(new Date(2026, 7, 9)) === '2026-08-09'); // month is 0-based

// --- 4. legacy state (no credit fields) loads with defaults ------------------
const DIR = path.join(__dirname, 'credit-dir');
fs.mkdirSync(DIR, { recursive: true });
const legacy = {
  sites: [{ host: 'youtube.com', stareSeconds: null, unlockMinutes: null, enabled: true }],
  schedules: [],
  unlocks: {},
  settings: { requiredSeconds: 20, unlockMinutes: 15, hardLock: false }, // predates credit mode
};
fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(legacy, null, 2));
let s = loadState(DIR);
check('legacy: mode defaults to classic', s.settings.mode === 'classic');
check('legacy: earn rate defaults to 0.5', s.settings.creditEarnRate === DEFAULTS.settings.creditEarnRate);
check('legacy: daily cap defaults to 60', s.settings.creditDailyCap === DEFAULTS.settings.creditDailyCap);
check('legacy: spend-minutes defaults to 15', s.settings.creditSpendMinutes === DEFAULTS.settings.creditSpendMinutes);
check('legacy: balance defaults to 0', s.creditBalance === 0);
check('legacy: earnedToday defaults to 0', s.creditEarnedToday === 0);
check('legacy: creditDay defaults to empty', s.creditDay === '');
check('legacy: sites still load losslessly', s.sites.length === 1 && s.sites[0].host === 'youtube.com');

// --- 5. normalization guards a garbled file ----------------------------------
const junk = {
  creditBalance: -40, creditEarnedToday: -3, creditDay: 'not-a-date',
  settings: { mode: 'sideways', creditEarnRate: 999, creditDailyCap: -5, creditSpendMinutes: 0 },
};
fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(junk, null, 2));
s = loadState(DIR);
check('junk: negative balance clamps to 0', s.creditBalance === 0);
check('junk: negative earnedToday clamps to 0', s.creditEarnedToday === 0);
check('junk: bad day key becomes empty', s.creditDay === '');
check('junk: unknown mode falls back to classic', s.settings.mode === 'classic');
check('junk: absurd earn rate is clamped to the max (10)', s.settings.creditEarnRate === 10);
check('junk: negative cap falls back to default', s.settings.creditDailyCap === DEFAULTS.settings.creditDailyCap);
check('junk: below-min spend-minutes falls back to default', s.settings.creditSpendMinutes === DEFAULTS.settings.creditSpendMinutes);

// a valid non-default balance/rate/mode must survive untouched
fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify({
  creditBalance: 42, creditEarnedToday: 7, creditDay: '2026-08-29',
  settings: { mode: 'credit', creditEarnRate: 0.75, creditDailyCap: 90, creditSpendMinutes: 30 },
}, null, 2));
s = loadState(DIR);
check('valid: balance preserved', s.creditBalance === 42);
check('valid: credit mode preserved', s.settings.mode === 'credit');
check('valid: earn rate preserved', s.settings.creditEarnRate === 0.75);
check('valid: cap preserved', s.settings.creditDailyCap === 90);
check('valid: spend-minutes preserved', s.settings.creditSpendMinutes === 30);

// --- 6. effectiveFor is TIMER-mode only — credit spend must NOT read it -------
// (credit mode buys settings.creditSpendMinutes, decoupled from these per-site
// timer limits; this just confirms effectiveFor still resolves timer durations)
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
const mod = { exports: {} };
new Function('module', 'state', `
  ${extractFunction('effectiveFor')}
  module.exports = { effectiveFor };
`)(mod, {
  sites: [
    { host: 'youtube.com', stareSeconds: null, unlockMinutes: null, enabled: true },
    { host: 'x.com', stareSeconds: null, unlockMinutes: 5, enabled: true },
  ],
  settings: { requiredSeconds: 20, unlockMinutes: 15 },
});
check('timer unlock falls back to the global default (15)', mod.exports.effectiveFor('youtube.com').unlockMinutes === 15);
check('timer unlock uses a per-site override (5)', mod.exports.effectiveFor('x.com').unlockMinutes === 5);

console.log(failures === 0 ? '\nALL PASS — credit minting, migration and cost source are healthy' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
