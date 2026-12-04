// Tests for the auto light switch (ui/lumen.js). decideLit() is pure, so the
// feedback loop that makes this feature dangerous — lighting the screen raises
// the measured luma, which naively reads as "the room got bright" — can be
// simulated here without a camera. The strobe case is the one that matters.
import { decideLit, LUMEN, frameLuma } from '../ui/lumen.js';

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

const dark = (over = {}) => ({ lit: false, decided: true, sinceMs: 999999, ...over });
const lit = (over = {}) => ({ lit: true, decided: true, sinceMs: 999999, ...over });
const obs = (luma, faceMs = 0) => ({ luma, faceMs });

// --- 1. the basic switch -----------------------------------------------------
check('dark room lights up', decideLit(dark(), obs(0.10)) === true);
check('lit room stays dark', decideLit(dark(), obs(0.62)) === false);
check('mid-light room stays dark', decideLit(dark(), obs(0.35)) === false);
check('exactly at darkEnter lights up', decideLit(dark(), obs(LUMEN.darkEnter)) === true);

// --- 2. no strobe ------------------------------------------------------------
// Once lit, the screen's own contribution must NOT read as room light. A face
// lit only by the screen lands well under darkExit, so it stays lit.
check('screen-lit face does not flip back', decideLit(lit(), obs(0.45)) === true);
check('screen-lit face, generously bright, still holds', decideLit(lit(), obs(0.54)) === true);
check('real room light does flip back', decideLit(lit(), obs(0.70)) === false);

// A full cycle: dark room -> lit -> the screen raises luma to 0.45 -> must
// remain lit forever, not oscillate.
let state = dark();
let flips = 0;
for (let i = 0; i < 50; i++) {
  const luma = state.lit ? 0.45 : 0.10;         // the screen's own contribution
  const next = decideLit(state, obs(luma));
  if (next !== state.lit) flips++;
  state = { lit: next, decided: true, sinceMs: 999999 };
}
check('a dark room settles after exactly one flip', flips === 1 && state.lit === true);

// --- 3. dwell ----------------------------------------------------------------
check('lit state ignores a bright reading before minLitMs',
  decideLit(lit({ sinceMs: LUMEN.minLitMs - 1 }), obs(0.9)) === true);
check('lit state honours it after minLitMs',
  decideLit(lit({ sinceMs: LUMEN.minLitMs + 1 }), obs(0.9)) === false);
check('dark state ignores a dark reading before minDarkMs',
  decideLit(dark({ sinceMs: LUMEN.minDarkMs - 1 }), obs(0.01)) === false);
check('dark leaves sooner than lit does', LUMEN.minDarkMs < LUMEN.minLitMs);

// The FIRST decision is never held back — arriving in a dark room and waiting
// out a dwell is exactly the failure this feature removes.
check('undecided lights up immediately',
  decideLit(dark({ decided: false, sinceMs: 0 }), obs(0.05)) === true);
check('undecided in a bright room stays dark',
  decideLit(dark({ decided: false, sinceMs: 0 }), obs(0.8)) === false);

// --- 4. the blind case -------------------------------------------------------
// Dim but not black, and the detector cannot find a face: light up anyway —
// that IS the reason this exists.
check('dim + no face for long enough lights up',
  decideLit(dark(), obs(0.35, LUMEN.blindMs + 1)) === true);
check('dim + a face present stays dark',
  decideLit(dark(), obs(0.35, 0)) === false);
check('bright + no face stays dark (the dark is not the problem)',
  decideLit(dark(), obs(0.75, 60000)) === false);
check('a face never seen at all counts as blind',
  decideLit(dark(), obs(0.35, Infinity)) === true);

// --- 5. thresholds are actually asymmetric -----------------------------------
check('darkExit sits well above darkEnter', LUMEN.darkExit - LUMEN.darkEnter >= 0.25);
check('blindLuma sits between them', LUMEN.blindLuma > LUMEN.darkEnter && LUMEN.blindLuma < LUMEN.darkExit);

// --- 6. frameLuma guards -----------------------------------------------------
// No stream yet must be "no reading", never 0 — a 0 would read as pitch black
// and light the screen on every startup.
check('frameLuma with no video dimensions returns null', frameLuma({ videoWidth: 0, videoHeight: 0 }, {}, {}) === null);
check('frameLuma with no video at all returns null', frameLuma(null, {}, {}) === null);
check('frameLuma survives a drawImage throw', frameLuma(
  { videoWidth: 640, videoHeight: 480 },
  { width: 4, height: 4 },
  { drawImage() { throw new Error('not ready'); }, getImageData() { return { data: [] }; } },
) === null);

// A synthetic mid-grey frame reads back as mid-grey.
const grey = (v) => ({
  drawImage() {},
  getImageData(_x, _y, w, h) { return { data: new Uint8ClampedArray(w * h * 4).fill(v) }; },
});
const g = frameLuma({ videoWidth: 640, videoHeight: 480 }, { width: 8, height: 8 }, grey(128));
check('a uniform 128 frame reads ~0.5', g !== null && Math.abs(g - 128 / 255) < 0.01);

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall lumen tests pass');
process.exit(failures ? 1 : 0);
