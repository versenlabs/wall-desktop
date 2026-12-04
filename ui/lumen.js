// The light switch — shared by the gate and the meditation view.
//
// Both views run face detection off the webcam, and in a dark room there is
// often not enough light on your face for MediaPipe to find it at all. The fix
// is the screen itself: flood it white and it becomes a soft fill light aimed
// straight at you. So: DARK by day (the void, as designed), LIT at night (a
// lamp you happen to be staring into).
//
// Modes: 'auto' | 'light' | 'dark'. 'light'/'dark' are the manual switch and
// are obeyed literally — auto never runs. Auto reads the mean luma of the
// camera frame, centre-weighted, because the light that matters is the light
// on the face in the middle of the frame, not the lamp behind you.
//
// The feedback loop is the whole difficulty here: lighting the screen RAISES
// the measured luma, which naively reads as "the room got bright" and flips it
// straight back — a strobe, in a dark room, aimed at someone's face. Three
// things prevent that:
//   * asymmetric thresholds — `darkExit` sits far above anything the screen
//     alone can put on you, so only real room light can turn it back off;
//   * a dwell floor that is long in the lit state and short in the dark one,
//     so it responds fast when you need light and reluctantly when you don't;
//   * a blackout after every flip (the camera's auto-exposure needs seconds to
//     re-settle, and readings taken mid-adjust are meaningless), during which
//     the EMA is discarded rather than carried across the change.

export const MODES = ['auto', 'light', 'dark'];

export const LUMEN = {
  sampleMs: 400,      // how often a frame is measured
  alpha: 0.3,         // EMA weight per sample (~1.5s time constant)
  darkEnter: 0.22,    // dark view + luma at/below this -> light the screen
  darkExit: 0.55,     // lit view + luma at/above this -> the room is lit, go dark
  blindLuma: 0.42,    // dim-but-not-black, and the model can't find a face...
  blindMs: 6000,      // ...for this long -> light up anyway; that IS the point
  minDarkMs: 5000,    // dwell before leaving dark (responsive)
  minLitMs: 20000,    // dwell before leaving lit (reluctant — see above)
  settleMs: 2200,     // post-flip blackout: auto-exposure re-settling
};

// The whole auto decision, as a pure function so it can be tested without a
// camera. `prev.sinceMs` is time in the current state; `prev.decided` is false
// until auto has ruled once, so the FIRST call is never held back by dwell —
// arriving in a dark room and waiting 5s for light is exactly the failure this
// feature exists to remove.
export function decideLit(prev, obs, t = LUMEN) {
  const dwell = prev.lit ? t.minLitMs : t.minDarkMs;
  if (prev.decided && prev.sinceMs < dwell) return prev.lit;
  if (prev.lit) return !(obs.luma >= t.darkExit);
  if (obs.luma <= t.darkEnter) return true;
  return obs.faceMs >= t.blindMs && obs.luma <= t.blindLuma;
}

// Mean luma of one video frame, 0..1, weighted towards the centre.
export function frameLuma(video, canvas, ctx) {
  if (!video || !video.videoWidth || !video.videoHeight) return null;
  const w = canvas.width, h = canvas.height;
  let data;
  try {
    ctx.drawImage(video, 0, 0, w, h);
    data = ctx.getImageData(0, 0, w, h).data;
  } catch {
    return null;                       // frame not ready / tainted — skip it
  }
  let sum = 0, weight = 0;
  for (let y = 0; y < h; y++) {
    const dy = Math.abs(y / (h - 1) - 0.5);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const l = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
      const dx = Math.abs(x / (w - 1) - 0.5);
      const wt = (dx < 0.25 && dy < 0.3) ? 1 : 0.35;   // centre band = where a face is
      sum += l * wt;
      weight += wt;
    }
  }
  return weight ? sum / weight : null;
}

// Creates the switch for one window. `apply(lit)` toggles `body.lit`, which is
// all the theming hangs off; `onChange` is for the caller's own UI (a label, a
// log line). Call `tick(now, faceSeen)` from the existing detection loop — it
// rate-limits itself, so calling it every frame is free.
export function createLumen({ video, mode = 'auto', onChange = null, tuning = {} } = {}) {
  const t = { ...LUMEN, ...tuning };
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 24;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  let requested = MODES.includes(mode) ? mode : 'auto';
  let lit = requested === 'light';
  let decided = requested !== 'auto';
  let luma = null;
  let lastSample = 0;
  let changedAt = 0;      // performance.now() of the last flip (0 = never)
  let lastFaceT = 0;

  // The class goes on <html>, not <body>: the root element's background is what
  // paints the page canvas, so theming body alone leaves a dark frame around
  // the edges. Body gets it too, purely so `body.lit` selectors also work.
  function paint() {
    document.documentElement.classList.toggle('lit', lit);
    document.body.classList.toggle('lit', lit);
  }

  function apply(next, now) {
    if (next === lit) return;
    lit = next;
    changedAt = now;
    luma = null;          // exposure is about to move; old readings are void
    paint();
    if (onChange) onChange(lit, requested);
  }

  function tick(now, faceSeen) {
    if (faceSeen) lastFaceT = now;
    if (requested !== 'auto') return lit;
    // Blackout: right after a flip (and during camera warmup, when changedAt is
    // still 0 and `now` is small) nothing measured is trustworthy.
    if (now - changedAt < t.settleMs) return lit;
    if (now - lastSample < t.sampleMs) return lit;
    lastSample = now;

    const sample = frameLuma(video, canvas, ctx);
    if (sample === null) return lit;
    luma = luma === null ? sample : luma + t.alpha * (sample - luma);

    const next = decideLit(
      { lit, decided, sinceMs: now - changedAt },
      { luma, faceMs: lastFaceT ? now - lastFaceT : Infinity },
      t,
    );
    decided = true;
    apply(next, now);
    return lit;
  }

  // The manual switch. 'auto' hands control back and lets it re-decide at once
  // (dwell is waived by clearing `decided`) rather than sitting on whatever the
  // manual choice left behind.
  function setMode(next, now = performance.now()) {
    requested = MODES.includes(next) ? next : 'auto';
    if (requested === 'light') apply(true, now);
    else if (requested === 'dark') apply(false, now);
    else { decided = false; luma = null; lastSample = 0; }
    if (onChange) onChange(lit, requested);
    return requested;
  }

  function cycle(now = performance.now()) {
    return setMode(MODES[(MODES.indexOf(requested) + 1) % MODES.length], now);
  }

  paint();

  return {
    tick,
    setMode,
    cycle,
    getMode: () => requested,
    isLit: () => lit,
    getLuma: () => luma,
    // True while a flip is still washing through — the picture is changing
    // brightness under the detector, so callers should not punish a brief loss
    // of contact during it.
    isSettling: (now = performance.now()) => changedAt > 0 && now - changedAt < t.settleMs,
  };
}
