// Bug 1 check: does a settings change survive a save/reload round-trip?
// Runs against a COPY of the user's real state.json in a temp dir, so the live
// app's config is never touched.
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..');
const { loadState, saveState } = require(path.join(APP, 'state.js'));

if (!fs.existsSync(path.join(APP, 'state.json'))) {
  console.log('SKIP — no state.json in the app folder (fresh clone)');
  process.exit(0);
}

const DIR = path.join(__dirname, 'persist-dir');
fs.mkdirSync(DIR, { recursive: true });
fs.copyFileSync(path.join(APP, 'state.json'), path.join(DIR, 'state.json'));

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

const first = loadState(DIR);
check('loads the real file (sites present)', first.sites.length > 0);
check('no load error', loadState.lastError === null);

first.settings.requiredSeconds = 45;
first.settings.unlockMinutes = 3;
saveState(DIR, first);

const second = loadState(DIR);
check('requiredSeconds persisted (45)', second.settings.requiredSeconds === 45);
check('unlockMinutes persisted (3)', second.settings.unlockMinutes === 3);
check('other settings intact (hardLock)', second.settings.hardLock === first.settings.hardLock);
check('sites intact after save', JSON.stringify(second.sites) === JSON.stringify(first.sites));
check('backup written', fs.existsSync(path.join(DIR, 'state.json.bak')));

const bak = JSON.parse(fs.readFileSync(path.join(DIR, 'state.json.bak'), 'utf8'));
check('backup holds the PREVIOUS values', bak.settings.requiredSeconds !== 45);

console.log(failures === 0 ? '\nALL PASS — persistence round-trip is healthy' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
