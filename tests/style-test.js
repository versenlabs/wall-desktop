// Tests for normalizeStyle() in state.js — the one place the meditation style
// is validated. The rule that matters: anything unknown falls back, never
// through. A session must always open onto something it can draw, and the
// worst a bad value can do is give you the void.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeStyle, MEDITATION_STYLES, DEFAULTS, loadState } = require('../state');

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

// --- 1. the known styles pass ------------------------------------------------
check('void is a style', normalizeStyle('void') === 'void');
check('chladni is a style', normalizeStyle('chladni') === 'chladni');
check('every listed style passes itself', MEDITATION_STYLES.every((s) => normalizeStyle(s) === s));
check('case and padding are forgiven', normalizeStyle('  Chladni ') === 'chladni');

// --- 2. junk keeps the current one -------------------------------------------
check('an unknown style keeps the current one', normalizeStyle('lava lamp', 'chladni') === 'chladni');
check('a number keeps the current one', normalizeStyle(7, 'chladni') === 'chladni');
check('null keeps the current one', normalizeStyle(null, 'chladni') === 'chladni');
check('undefined keeps the current one', normalizeStyle(undefined, 'chladni') === 'chladni');

// --- 3. and if the current one is junk too, the void -------------------------
check('junk on junk is the void', normalizeStyle('lava lamp', 'also junk') === 'void');
check('null on junk is the void', normalizeStyle(null, 'also junk') === 'void');
check('no current at all is the void', normalizeStyle('lava lamp') === 'void');

// --- 4. defaults and loading -------------------------------------------------
check('the default is the void', DEFAULTS.settings.meditationStyle === 'void');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-style-'));
const write = (settings) => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ settings }));
try {
  write({});
  check('a state.json from before styles loads as the void', loadState(dir).settings.meditationStyle === 'void');
  write({ meditationStyle: 'chladni' });
  check('a saved style survives a reload', loadState(dir).settings.meditationStyle === 'chladni');
  write({ meditationStyle: 'lava lamp' });
  check('a garbled saved style loads as the void', loadState(dir).settings.meditationStyle === 'void');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
