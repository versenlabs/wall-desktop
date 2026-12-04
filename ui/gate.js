import { FaceLandmarker, FilesetResolver } from '../lib/vision_bundle.mjs';
import {
  signals, captureBase, awayness, hasContact, isFacing,
  headVelocity, motionThreshold, getBase,
} from './engine.js';
import { createLumen } from './lumen.js';

const params = new URLSearchParams(location.search);
let site = params.get('site') || '';
// 'unlock' is a site's gate; 'open' and 'settings' are hard lock's two doors and
// 'phone' the Play Store window, all opened by main itself (see "the door" in main.js)
const purpose = ['open', 'settings', 'phone'].includes(params.get('purpose')) ? params.get('purpose') : 'unlock';
const isDoor = purpose !== 'unlock';
const DEBUG = params.has('debug');

const DEFAULTS = {
  requiredSeconds: 20,
  unlockMinutes: 15,
  sens: 0.4,
  recover: 4.0,
  softGrace: 2.0,
  ready: 1.5,
  shake: 0.6,
  hard: false,
  backgroundMode: 'auto',
};

// Config comes from the main process (per-site or disarm values), merged over
// DEFAULTS exactly like the old global-settings load — a failed call still
// yields a working gate.
async function loadConfig() {
  const res = await window.wall.gateConfig();
  return { ...DEFAULTS, ...((res.ok && res.config) || {}) };
}

// Detection engine lives in ./engine.js (shared with meditate.js).

const cam = document.getElementById('cam');
const ringFg = document.getElementById('ring-fg');
const vignette = document.getElementById('vignette');
const statusEl = document.getElementById('status');
const instruction = document.getElementById('instruction');
const notnow = document.getElementById('notnow');
const lightsEl = document.getElementById('lights');

// The doors say what they open, and for how long, once main's config is in.
function doorInstruction(c) {
  if (purpose === 'open') return `Hold your presence to open the wall${c ? ` for ${c.openMinutes} min` : ''}.`;
  if (purpose === 'phone') return `Hold your presence to bring the Play Store back${c ? ` for ${c.phoneMinutes} min` : ''}.`;
  return `Hold your presence to unlock settings${c ? ` for ${c.settingsMinutes} min` : ''}.`;
}

if (isDoor) {
  instruction.textContent = doorInstruction(null);
} else if (site) {
  instruction.textContent = `Hold your presence to open ${site}.`;
}

notnow.addEventListener('click', (e) => {
  e.preventDefault();
  window.wall.gateClose();
});

// --- the light switch --------------------------------------------------------
// `lumen` decides dark-vs-lit; the corner link and the L key are the manual
// override, cycling auto -> lit -> dark. The choice is written back to settings
// so it sticks for next time — but a refusal (hard lock freezes settings) is
// deliberately ignored: the switch must still work for THIS session, which is
// the moment the user is standing in the dark asking for light.
let lumen = null;

function renderLights() {
  if (!lumen || !lightsEl) return;
  const mode = lumen.getMode();
  lightsEl.textContent = mode === 'auto'
    ? `lights: auto (${lumen.isLit() ? 'lit' : 'dark'})`
    : `lights: ${mode === 'light' ? 'lit' : 'dark'}`;
}

function cycleLights() {
  if (!lumen) return;
  const mode = lumen.cycle();
  renderLights();
  // A refusal ({ok:false} under hard lock) and a rejected call are both fine to
  // swallow — the switch has already taken effect for this session.
  try {
    Promise.resolve(window.wall.setSettings({ backgroundMode: mode })).catch(() => {});
  } catch { /* no bridge (browser preview) — session-local is enough */ }
}

if (lightsEl) {
  lightsEl.addEventListener('click', (e) => { e.preventDefault(); cycleLights(); });
}
window.addEventListener('keydown', (e) => {
  if (e.key === 'l' || e.key === 'L') cycleLights();
});

function setProgress(p) {
  const c = Math.min(Math.max(p, 0), 1);
  ringFg.style.strokeDashoffset = String(1 - c);
}
function setVignette(p) {
  vignette.style.opacity = String(Math.min(Math.max(p, 0), 1));
}
function setStatus(text) {
  statusEl.textContent = text;
}

let landmarker = null;
let cfg = DEFAULTS;
let rafId = null;
let lastVideoTime = -1;

let heldMs = 0, lastTick = 0, driftMs = 0, lastFaceMs = 0, lastFacingMs = 0, startT = 0;
let firstFaceT = 0;
let done = false;

async function init() {
  cfg = await loadConfig();
  // main's config is authoritative for which site this gate serves
  if (isDoor) {
    instruction.textContent = doorInstruction(cfg);
  } else if (cfg.site) {
    site = cfg.site;
    // a held app's gate carries its name; a site's label is the site
    instruction.textContent = `Hold your presence to open ${cfg.label || site}.`;
  }
  // Created before the camera exists — frameLuma() just returns null until the
  // first frame lands, and a manual light/dark mode should apply instantly at
  // load rather than after the webcam has warmed up.
  lumen = createLumen({ video: cam, mode: cfg.backgroundMode, onChange: renderLights });
  renderLights();

  setProgress(0);
  setStatus('initializing…');

  try {
    const fileset = await FilesetResolver.forVisionTasks('../lib/wasm');
    const make = (delegate) => FaceLandmarker.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath: '../lib/face_landmarker.task',
        delegate,
      },
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
      runningMode: 'VIDEO',
      numFaces: 1,
    });
    // A phone's WebView may have no usable WebGL2; slower beats no gate at all.
    landmarker = await make('GPU').catch((err) => {
      console.warn('GPU delegate failed, using CPU', err);
      return make('CPU');
    });
  } catch (err) {
    setStatus('vision init failed');
    console.error('FaceLandmarker init error', err);
    return;
  }

  setStatus('requesting camera…');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } });
    cam.srcObject = stream;
    await cam.play();
  } catch (err) {
    setStatus('camera denied');
    console.error('getUserMedia error', err);
    return;
  }

  startT = performance.now();
  lastTick = 0;
  setStatus('settle…');
  rafId = requestAnimationFrame(loop);
}

function loop() {
  if (done) return;
  rafId = requestAnimationFrame(loop);

  // Only run detection + classification when a new video frame has actually
  // arrived — otherwise there's nothing new to read.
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
  const dt = lastTick ? Math.min(now - lastTick, 200) : 0;
  lastTick = now;

  const s = signals(result);
  if (s) lastFaceMs = now;
  const facing = s ? isFacing(s, cfg) : false;
  if (facing) lastFacingMs = now;
  const moving = (s && !s.blink) ? headVelocity(s) > motionThreshold(cfg) : false;

  // The light switch reads the same frames the detector just used — including
  // whether that frame had a face in it, which is half the signal: dim AND
  // unable to see you is the case the screen-as-lamp exists for.
  if (lumen) lumen.tick(now, !!s);

  if (DEBUG && (!loop._lastLog || now - loop._lastLog > 400)) {
    loop._lastLog = now;
    console.debug('[wall-desktop]', {
      sinceStart: ((now - startT) / 1000).toFixed(2),
      sinceFirstFace: firstFaceT ? ((now - firstFaceT) / 1000).toFixed(2) : 'no face yet',
      cfg: { sens: cfg.sens, ready: cfg.ready, recover: cfg.recover },
      base: getBase() ? { ...getBase() } : null,
      s,
      awayness: s ? awayness(s, cfg) : null,
    });
  }

  // Settle window — anchored to the FIRST FRAME WITH A FACE, not to init time.
  // The first detectForVideo() after page load can take longer than the whole
  // settle window (WASM/GPU warmup). Anchored at init, the settle could elapse
  // with zero face frames, leaving `base` null forever — and awayness()'s
  // fallback rebuilds the baseline from the current frame every frame, so
  // deviation reads 0 no matter where you look (contact permanently true).
  if (s && !firstFaceT) firstFaceT = now;
  const sinceFace = firstFaceT ? (now - firstFaceT) / 1000 : 0;
  if (!getBase() || sinceFace < cfg.ready) {
    if (s && !s.blink) captureBase(s);
    if (!firstFaceT) {
      setStatus('looking for you…');
    } else {
      setStatus(`settle ${Math.max(0, cfg.ready - sinceFace).toFixed(1)}s`);
    }
    setVignette(0);
    return;
  }

  // A background flip is still washing through: the exposure is moving under
  // the detector, so hold the verdict where it is. Losing you for a moment to
  // OUR OWN light change must not cost progress.
  if (lumen && lumen.isSettling(now)) {
    setStatus(lumen.isLit() ? 'lighting up…' : 'dimming…');
    return;
  }

  // hard-mode blink: drift-max event (reset, no navigation, not game-over)
  if (cfg.hard && s && s.blink) {
    heldMs = 0;
    driftMs = 0;
    setProgress(0);
    setVignette(1);
    setStatus('blink — reset');
    // fade red back
    setTimeout(() => setVignette(0), 120);
    return;
  }

  if (hasContact(result, cfg)) {
    heldMs += dt;
    driftMs = 0;
    setVignette(0);
    setProgress(heldMs / (cfg.requiredSeconds * 1000));
    const secs = Math.max(0, (cfg.requiredSeconds * 1000 - heldMs) / 1000);
    setStatus(`hold ${secs.toFixed(1)}s`);
    if (heldMs >= cfg.requiredSeconds * 1000) {
      succeed();
      return;
    }
    return;
  }

  if (moving && facing) {
    driftMs = 0;
    setVignette(0);
    setStatus('steady…');
    return;
  }

  // drift accumulation
  driftMs += dt;
  const facingRecently = (now - lastFacingMs) < 350;
  const soft = facingRecently ? cfg.softGrace * 1000 : 0;
  const p = Math.min(Math.max(driftMs - soft, 0) / (cfg.recover * 1000), 1);
  setVignette(p);
  setStatus('drifting…');

  if (p >= 1) {
    heldMs = 0;
    driftMs = 0;
    setProgress(0);
    setVignette(0); // fade red back to 0, continue loop
    setStatus('reset — re-engage');
  }
}

async function succeed() {
  if (done) return;
  done = true;
  if (rafId) cancelAnimationFrame(rafId);
  setProgress(1);
  if (isDoor) {
    // a door ends here: main opens the wall (or the settings window) and closes
    // this gate; no navigation
    setStatus('opening…');
    const res = await window.wall.gateDoor();
    if (!res.ok) setStatus(res.error || 'the door did not open');
    return;
  }
  setStatus('opening…');
  // main process records the unlock, re-writes hosts, opens the site in the
  // default browser, and closes this window
  const res = await window.wall.gateSuccess(site);
  if (!res.ok) setStatus(res.error || 'unlock failed');
}

init().catch((err) => {
  console.error('gate init error', err);
  setStatus('init error');
});
