import { FaceLandmarker, FilesetResolver } from '../lib/vision_bundle.mjs';
import {
  signals, captureBase, hasContact, isFacing,
  headVelocity, motionThreshold, getBase,
} from './engine.js';
import { createLumen } from './lumen.js';

// A locked, timed focus session. No dot, no ring, no timer — the void, and the
// red vignette as the only feedback when your gaze drifts. main.js owns the
// authoritative end-of-session timer and the window lock; this view just runs
// the detection loop and reacts to a 'complete' signal.

const DEFAULTS = {
  minutes: 10,
  sens: 0.4,
  recover: 4.0,
  softGrace: 2.0,
  ready: 1.5,
  shake: 0.6,
  backgroundMode: 'auto',
  kasinaOn: false,
  kasinaSize: 16,
  kasinaColor: '#e8e6e0',
  meditationStyle: 'void',
  recordSessions: false,
};

// The page each style loads into the style layer. The void has none: it is
// the absence of a page. Keys must match MEDITATION_STYLES in state.js.
const STYLE_PAGES = { chladni: 'chladni.html?embed' };

// Kasina bounds — must match KASINA in state.js, which is authoritative (the
// main process re-clamps everything we send).
const KASINA_MIN = 4;
const KASINA_MAX = 160;

async function loadConfig() {
  try {
    const res = await window.wall.meditationConfig();
    return { ...DEFAULTS, ...((res && res.ok && res.config) || {}) };
  } catch {
    return { ...DEFAULTS };
  }
}

const cam = document.getElementById('cam');
const vignette = document.getElementById('vignette');
const hint = document.getElementById('hint');
const bloom = document.getElementById('bloom');
const wordEl = document.getElementById('word');
const kasinaEl = document.getElementById('kasina');
const controlsEl = document.getElementById('controls');
const swatchesEl = document.getElementById('swatches');
const sizeEl = document.getElementById('kSize');
const toggleEl = document.getElementById('kToggle');
const statusEl = document.getElementById('status');
const statusStateEl = document.getElementById('statusState');
const statusTimeEl = document.getElementById('statusTime');
const statusRecEl = document.getElementById('statusRec');

const styleEl = document.getElementById('style');

// --- the style layer ---------------------------------------------------------
// Loaded once, at the start of the session, and faded in when it has drawn.
// A page that fails to load leaves the layer transparent, which is the void:
// a broken style degrades to the original session, never to a broken one.
let stylePage = null;
function loadStyle(style) {
  stylePage = STYLE_PAGES[style] || null;
  if (!stylePage) return;
  styleEl.addEventListener('load', () => styleEl.classList.add('on'), { once: true });
  styleEl.src = stylePage;
  document.getElementById('styleKeys').hidden = false;
}
function tellStyle(cmd) {
  if (!stylePage) return;
  try { styleEl.contentWindow.postMessage({ wall: 'style', cmd }, '*'); } catch { /* frame gone */ }
}

// --- the session log -----------------------------------------------------------
// Everything worth lining up afterwards goes to main, which stamps it on one
// clock and writes it to this session's file (see medLog in main.js). The view
// sends what only it can see: the noticing presses, the detection state, how
// deep each drift went, the keys, and whatever the style frame reports.
function logEvent(ev, data) {
  try { window.wall.meditationEvent({ ev, ...data }); } catch { /* no bridge in preview */ }
}

// The style frame reports its own events (tides, froth, figure changes); they
// are passed through unchanged. Only the frame this page loaded is listened to.
window.addEventListener('message', (e) => {
  const msg = e.data;
  if (!msg || msg.wall !== 'style-event' || e.source !== styleEl.contentWindow) return;
  const { wall: _w, ev, ...data } = msg;
  logEvent(ev, data);
});

let vignetteP = 0;   // the current drift glow, 0..1 — logged with every noticing
let driftPeak = 0;   // the deepest the glow went during the current drift

// Every detection-state change is logged, with how deep the drift got when
// one ends: a drift that was caught at 0.1 and one that ran to full red are
// very different events, and the glow itself may be what caught it.
function setPhase(next) {
  if (next === phase) return;
  const data = { from: phase, to: next };
  if (phase === 'drifting') data.peak = +driftPeak.toFixed(2);
  if (next === 'drifting') driftPeak = 0;
  phase = next;
  logEvent('phase', data);
}

function setVignette(p) {
  vignetteP = Math.min(Math.max(p, 0), 1);
  driftPeak = Math.max(driftPeak, vignetteP);
  vignette.style.opacity = String(vignetteP);
}
function setHint(p) { hint.style.opacity = p > 0.3 ? String(Math.min((p - 0.3) / 0.45, 1)) : '0'; }
function setWord(text) { wordEl.textContent = text; wordEl.style.opacity = text ? '1' : '0'; }

// --- the kasina disc ---------------------------------------------------------
// An optional object for the gaze at the centre of the void. It is adjustable
// mid-session on purpose (a disc that is the wrong size or colour is worse than
// no disc, and the window can't be left to go fix it), but the controls must
// cost nothing while you sit: they are hidden and inert until the mouse moves,
// and every one of them is also a key.

const PALETTE = ['#e8e6e0', '#ffd08a', '#ff8c42', '#d94141', '#5c7cfa', '#3fa796', '#9b6bd6'];

let kasina = { on: false, size: DEFAULTS.kasinaSize, color: DEFAULTS.kasinaColor };

// The halo is derived from the disc's own colour so any colour reads as one
// light rather than a coloured chip with a white glow behind it.
function halo(hex, size) {
  const n = parseInt(hex.slice(1), 16);
  const rgb = `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
  return `0 0 ${Math.round(size * 0.9)}px rgba(${rgb}, 0.4)`;
}

function paintKasina() {
  kasinaEl.style.width = kasina.size + 'px';
  kasinaEl.style.height = kasina.size + 'px';
  kasinaEl.style.background = kasina.color;
  kasinaEl.style.boxShadow = halo(kasina.color, kasina.size);
  kasinaEl.classList.toggle('on', kasina.on);
  document.body.classList.toggle('kasina', kasina.on); // steps the word out of the way
  toggleEl.classList.toggle('on', kasina.on);
  sizeEl.textContent = kasina.size + 'px';
  for (const btn of swatchesEl.children) {
    btn.classList.toggle('on', btn.dataset.color === kasina.color);
  }
}

// Session-local first, persisted second: a refusal from the main process (or no
// bridge at all) must not undo a change the user can already see.
function applyKasina(patch) {
  Object.assign(kasina, patch);
  paintKasina();
  try {
    Promise.resolve(window.wall.setKasina({
      kasinaOn: kasina.on, kasinaSize: kasina.size, kasinaColor: kasina.color,
    })).catch(() => {});
  } catch { /* session-local is enough */ }
}

// Small discs need fine steps, large ones don't — a flat step would take thirty
// presses to cross the range or overshoot the useful small sizes.
function stepSize(dir) {
  const step = kasina.size < 24 ? 2 : kasina.size < 60 ? 4 : 8;
  const next = Math.min(KASINA_MAX, Math.max(KASINA_MIN, kasina.size + dir * step));
  // Resizing an invisible disc is a dead end — bring it back at the new size.
  applyKasina({ size: next, on: true });
}

function cycleColor() {
  const i = PALETTE.indexOf(kasina.color);
  applyKasina({ color: PALETTE[(i + 1) % PALETTE.length], on: true });
}

function buildSwatches() {
  for (const color of PALETTE) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.color = color;
    btn.style.background = color;
    btn.title = color;
    btn.addEventListener('click', () => applyKasina({ color, on: true }));
    swatchesEl.appendChild(btn);
  }
}

// Hover to reveal: the strip and the cursor appear on movement and fade out
// again after a few still seconds. Clicking inside the strip keeps it up.
let revealTimer = null;
function reveal() {
  document.body.classList.add('reveal');
  if (revealTimer) clearTimeout(revealTimer);
  revealTimer = setTimeout(() => document.body.classList.remove('reveal'), 2800);
}
window.addEventListener('mousemove', reveal);
controlsEl.addEventListener('mousedown', reveal);

buildSwatches();
paintKasina();   // defaults until the real config lands, so the strip is never blank
toggleEl.addEventListener('click', () => applyKasina({ on: !kasina.on }));
document.getElementById('kSmaller').addEventListener('click', () => stepSize(-1));
document.getElementById('kBigger').addEventListener('click', () => stepSize(1));

let landmarker = null;
let lumen = null;
let cfg = DEFAULTS;
let rafId = null;
let lastVideoTime = -1;
let dt = 0, lastTick = 0, driftMs = 0, lastFacingMs = 0, firstFaceT = 0;
let ended = false;     // true once the session completes or aborts
let camStream = null;  // the raw webcam stream, kept for the recorder (see below)

// --- session recording (opt-in, settings.recordSessions) --------------------
// Reuses the same webcam stream the detector already opened — no second camera
// request. Saved as one local .webm file per session, written by main (see
// meditation:saveRecording in main.js; the renderer has no filesystem access).
let mediaRecorder = null;
let recChunks = [];
let recStartedAt = 0;

function startRecording() {
  if (!cfg.recordSessions || !camStream || typeof MediaRecorder === 'undefined') return;
  try {
    const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      .find((t) => MediaRecorder.isTypeSupported(t)) || '';
    mediaRecorder = new MediaRecorder(camStream, mimeType ? { mimeType } : undefined);
    recChunks = [];
    recStartedAt = Date.now();
    mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
    mediaRecorder.start(1000); // 1s timeslice — a crash loses at most the last second, not the whole sit
    statusRecEl.hidden = false;
  } catch (err) {
    console.error('recording start error', err);
    mediaRecorder = null;
  }
}

// Stops the recorder and hands the assembled footage to main to write to disk.
// Resolves once the save has been sent, so callers can wait for it before the
// window closes out from under an in-flight write.
function stopRecording() {
  statusRecEl.hidden = true;
  if (!mediaRecorder || mediaRecorder.state === 'inactive') return Promise.resolve();
  const rec = mediaRecorder;
  mediaRecorder = null;
  return new Promise((resolve) => {
    rec.onstop = async () => {
      try {
        const blob = new Blob(recChunks, { type: rec.mimeType || 'video/webm' });
        recChunks = [];
        if (blob.size > 0) await window.wall.saveRecording(await blob.arrayBuffer());
      } catch (err) {
        console.error('save recording error', err);
      }
      resolve();
    };
    try { rec.stop(); } catch { resolve(); }
  });
}

// The bottom-left liveness readout, and the countdown itself. The session is
// measured in HELD time — heldMs only advances while steady (see the loop) — so
// drift pauses the countdown, the same way the stare gate pauses. `phase` is the
// current detection state; the target comes from cfg.minutes.
let heldMs = 0;        // accumulated steady time; the session completes on this
let phase = 'settling';
let clockTimer = null;

function fmtClock(sec) {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return m + ':' + String(s).padStart(2, '0');
}

// Ticks on its own interval (not the rAF loop). Shows time LEFT (target minus
// held), reports held time to main — which owns completion, so it re-blocks the
// kiosk only once enough steady time is truly banked — and reflects the state so
// a session never feels like blind limbo.
function tickStatus() {
  const total = (cfg.minutes || DEFAULTS.minutes) * 60;
  const remain = Math.max(0, total - heldMs / 1000);
  statusTimeEl.textContent = fmtClock(remain);
  statusStateEl.textContent = phase;
  statusEl.classList.toggle('alert', phase === 'drifting' || phase === 'searching' || phase === 'camera off');
  try { window.wall.meditationHeld(heldMs / 1000); } catch { /* no bridge in preview */ }
}

function stopClock() { if (clockTimer) { clearInterval(clockTimer); clockTimer = null; } }

// "10m 30s" / "30s" — matches the panel's min+sec style for the banked readout.
function bankLabel(sec) {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return (m ? m + 'm ' : '') + s + 's';
}

// --- hidden emergency exit ---------------------------------------------------
// Deliberately undocumented in-UI so it doesn't undermine the lock: press Esc
// five times within 2.5s to abort (for a dead webcam, or genuine panic). The
// normal exit is simply waiting out the timer.
const escStamps = [];
const CONTROL_KEYS = new Set(['l', 'k', '[', ']', '-', '+', '=', 'c', 'a', 'd']);
window.addEventListener('keydown', (e) => {
  // Space is the noticing key: press it the moment you catch yourself having
  // wandered, as in Hasenkamp et al. (2012). Nothing on screen answers it, on
  // purpose — a confirmation would be one more thing to look at, and the press
  // is for the log, not for you. Held-down repeats are one press.
  if (e.code === 'Space' || e.key === ' ') {
    e.preventDefault();
    if (!e.repeat && !ended) {
      logEvent('notice', { phase, glow: +vignetteP.toFixed(2), held: +(heldMs / 1000).toFixed(1) });
    }
    return;
  }
  // Every other control is logged too, so a press of the wrong key can be
  // told apart from a noticing afterwards, and a sound or light change can be
  // lined up with what followed it.
  if (!e.repeat && CONTROL_KEYS.has(e.key.toLowerCase())) logEvent('control', { key: e.key.toLowerCase() });
  // L is the manual light switch (auto -> lit -> dark). There is no on-screen
  // control here on purpose — the void has no chrome — so it is a key only,
  // like the abort below.
  if (e.key === 'l' || e.key === 'L') {
    if (!lumen) return;
    const mode = lumen.cycle();
    // Refusals (hard lock) and rejections are both fine to swallow — the switch
    // has already taken effect for this session.
    try {
      Promise.resolve(window.wall.setSettings({ backgroundMode: mode })).catch(() => {});
    } catch { /* no bridge — session-local is enough */ }
    return;
  }
  // Kasina keys — the whole strip without the strip. No confirmation is shown
  // because the disc itself is the confirmation.
  if (e.key === 'k' || e.key === 'K') { applyKasina({ on: !kasina.on }); return; }
  if (e.key === '[' || e.key === '-') { stepSize(-1); return; }
  if (e.key === ']' || e.key === '+' || e.key === '=') { stepSize(1); return; }
  if (e.key === 'c' || e.key === 'C') { cycleColor(); return; }
  // The style's own sound, forwarded — the frame never has focus to hear them.
  if (e.key === 'a' || e.key === 'A') { tellStyle('audio'); return; }
  if (e.key === 'd' || e.key === 'D') { tellStyle('drone'); return; }
  if (e.key !== 'Escape') return;
  e.preventDefault();
  const now = performance.now();
  escStamps.push(now);
  while (escStamps.length && now - escStamps[0] > 2500) escStamps.shift();
  if (escStamps.length >= 5) abort();
});

async function init() {
  cfg = await loadConfig();
  // start the countdown now, before camera warmup, so time-left is live from the
  // first moment even while the detector is still coming up
  tickStatus();
  clockTimer = setInterval(tickStatus, 500);
  // Longer post-flip blackout than the gate: the fade here is 1.6s by design.
  lumen = createLumen({
    video: cam, mode: cfg.backgroundMode, tuning: { settleMs: 2600 },
    // A flip changes everything on screen at once, so it belongs in the log.
    onChange: (lit) => logEvent('light', { lit }),
  });
  kasina = { on: !!cfg.kasinaOn, size: cfg.kasinaSize, color: cfg.kasinaColor };
  paintKasina();
  loadStyle(cfg.meditationStyle);
  setWord(cfg.kasinaOn ? 'rest your eyes on the disc'
    : stylePage ? 'rest your eyes at the centre'
    : 'rest your eyes on the void');

  try {
    const fileset = await FilesetResolver.forVisionTasks('../lib/wasm');
    landmarker = await FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: '../lib/face_landmarker.task', delegate: 'GPU' },
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
      runningMode: 'VIDEO',
      numFaces: 1,
    });
  } catch (err) {
    console.error('FaceLandmarker init error', err);
    setWord('camera unavailable · press esc five times to exit');
    setPhase('camera off');
    return;
  }

  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } });
    cam.srcObject = camStream;
    await cam.play();
  } catch (err) {
    console.error('getUserMedia error', err);
    setWord('camera denied · press esc five times to exit');
    setPhase('camera off');
    return;
  }
  startRecording();

  lastTick = 0;
  rafId = requestAnimationFrame(loop);
}

function loop() {
  if (ended) return;
  rafId = requestAnimationFrame(loop);

  if (!(cam.readyState >= 2 && cam.currentTime !== lastVideoTime)) return;
  lastVideoTime = cam.currentTime;

  let result;
  try {
    result = landmarker.detectForVideo(cam, performance.now());
  } catch (err) {
    console.error('detect error', err);
    return;
  }

  const now = performance.now();
  dt = lastTick ? Math.min(now - lastTick, 200) : 0;
  lastTick = now;

  const s = signals(result);
  const facing = s ? isFacing(s, cfg) : false;
  if (facing) lastFacingMs = now;
  const moving = (s && !s.blink) ? headVelocity(s) > motionThreshold(cfg) : false;

  // Light switch, fed the same frames (see ui/lumen.js).
  if (lumen) lumen.tick(now, !!s);

  // Settle window — anchored to the FIRST FRAME WITH A FACE, not to init time
  // (the first detectForVideo() can outlast the whole window during WASM/GPU
  // warmup; anchored at init, `base` could stay null forever and awayness()
  // would recentre every frame — contact permanently true). See engine.js.
  if (s && !firstFaceT) firstFaceT = now;
  const sinceFace = firstFaceT ? (now - firstFaceT) / 1000 : 0;
  if (!getBase() || sinceFace < cfg.ready) {
    if (s && !s.blink) captureBase(s);
    setPhase(s ? 'settling' : 'searching'); // no face yet reads as searching, not a false calm
    setVignette(0);
    setHint(0);
    return;
  }

  // A background flip is washing through — the exposure is moving under the
  // detector. Hold everything where it is rather than redden at our own light.
  if (lumen && lumen.isSettling(now)) return;

  if (hasContact(result, cfg)) {
    driftMs = 0;
    setPhase('steady');
    heldMs += dt;          // only steady time counts toward the session
    setVignette(0);
    setHint(0);
    setWord('');           // once you're present, the void goes quiet
    return;
  }

  if (moving && facing) {  // wobble while still facing — forgiven, stay calm
    driftMs = 0;
    setPhase('steady');
    heldMs += dt;          // forgiven wobble still counts as holding
    setVignette(0);
    setHint(0);
    return;
  }

  // Drift. The vignette reddens over `recover` seconds and holds at full while
  // you're away — there is no failure state in meditation, only the reminder.
  // Your gaze returning fades it back down.
  driftMs += dt;
  const facingRecently = (now - lastFacingMs) < 350;
  const soft = facingRecently ? cfg.softGrace * 1000 : 0;
  const p = Math.min(Math.max(driftMs - soft, 0) / (cfg.recover * 1000), 1);
  setPhase(p > 0.05 ? 'drifting' : 'steady'); // still within the soft grace reads as steady
  setVignette(p);
  setHint(p);
}

// main signals the session is over (its authoritative timer fired). Ease out of
// the red, bloom warm for a moment, then let main close the window.
function complete(info) {
  if (ended) return;
  ended = true;
  if (rafId) cancelAnimationFrame(rafId);
  stopClock();
  // Stop capturing the instant the session actually ends, not after the 5s
  // bloom below — the save itself runs in the background during the bloom.
  const saved = stopRecording();
  setPhase('complete');
  statusStateEl.textContent = 'complete';
  statusTimeEl.textContent = '0:00';
  statusEl.classList.remove('alert');
  setVignette(0);
  setHint(0);
  // The object dissolves before the bloom — the disc is for the sitting, not
  // for the ending. Session-local only: the setting itself is untouched.
  kasinaEl.classList.remove('on');
  document.body.classList.remove('kasina');
  // The style goes the same way, sound and all.
  styleEl.classList.add('ending');
  tellStyle('end');
  bloom.style.opacity = '1';
  // In credit mode a full completion banked time; name it. `credited` is seconds.
  const credited = info && Number(info.credited);
  const banked = credited > 0 ? bankLabel(credited) : null;
  setWord(banked ? 'the session is complete · +' + banked + ' banked' : 'the session is complete');
  setTimeout(async () => {
    await saved; // by now the recording has almost certainly already finished saving
    try { window.wall.meditationDone(); } catch { /* main has an 8s backstop */ }
  }, 5000);
}

async function abort() {
  if (ended) return;
  ended = true;
  if (rafId) cancelAnimationFrame(rafId);
  stopClock();
  // Wait for the save to reach main BEFORE asking main to close the window —
  // an abort closes it immediately, with no 5s grace like complete() gets.
  await stopRecording();
  try { window.wall.meditationAbort(); } catch { /* main will not receive it; nothing else to do */ }
}

if (window.wall && window.wall.onMeditationComplete) {
  window.wall.onMeditationComplete((info) => complete(info));
}

init().catch((err) => {
  console.error('meditation init error', err);
  setWord('something went wrong · press esc five times to exit');
});
