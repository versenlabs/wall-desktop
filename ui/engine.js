// Shared presence-detection engine (ported from the Wall web app via
// wall-blocker). This is the SINGLE copy inside wall-desktop — both the unlock
// gate (gate.js) and the meditation view (meditate.js) import it, so a fix here
// reaches both. It is still a sibling copy of stare/index.html's canonical
// engine; keep the two in sync.
//
// Module state (base / prevYaw / prevPitch) is per-realm: each BrowserWindow
// loads its own module instance, so the gate and a meditation session never
// share detection state even though they share this code.

function blendVal(cats, name) { const c = cats.find(c => c.categoryName === name); return c ? c.score : 0; }

// Pull SIGNED gaze + head signals from one detection. Positive eyeX = looking
// to your right; positive eyeY = looking up. yaw/pitch are head angles (rad).
export function signals(result) {
  if (!result.faceBlendshapes || !result.faceBlendshapes.length) return null;
  const cats = result.faceBlendshapes[0].categories;
  const blink = blendVal(cats, 'eyeBlinkLeft') > 0.5 || blendVal(cats, 'eyeBlinkRight') > 0.5;
  const right = (blendVal(cats, 'eyeLookOutRight') + blendVal(cats, 'eyeLookInLeft')) / 2;
  const left = (blendVal(cats, 'eyeLookOutLeft') + blendVal(cats, 'eyeLookInRight')) / 2;
  const up = (blendVal(cats, 'eyeLookUpLeft') + blendVal(cats, 'eyeLookUpRight')) / 2;
  const down = (blendVal(cats, 'eyeLookDownLeft') + blendVal(cats, 'eyeLookDownRight')) / 2;
  let yaw = 0, pitch = 0;
  if (result.facialTransformationMatrixes && result.facialTransformationMatrixes.length) {
    const m = result.facialTransformationMatrixes[0].data;
    yaw = Math.atan2(m[8], m[10]); pitch = Math.atan2(-m[9], Math.hypot(m[8], m[10]));
  }
  return { blink, eyeX: right - left, eyeY: up - down, yaw, pitch };
}

// `base` = the "looking at the screen" reference, captured fresh each session
// during the settle window, then held FIXED (no drift = no oscillation when you
// move closer/farther). Head pose (yaw/pitch) is distance-invariant.
let base = null;
export function getBase() { return base; }
export function resetEngine() { base = null; prevYaw = null; prevPitch = null; }

const cone = (cfg) => 0.60 - 0.35 * cfg.sens;      // facing half-angle (rad ~34°→14°)
const gazeMax = (cfg) => 0.75 - 0.40 * cfg.sens;   // gross-gaze tolerance

export function captureBase(s) {                    // called each settle frame
  if (!base) base = { yaw0: s.yaw, pitch0: s.pitch, eyeX0: s.eyeX, eyeY0: s.eyeY };
  else {
    const a = 0.25;
    base.yaw0 += a * (s.yaw - base.yaw0);
    base.pitch0 += a * (s.pitch - base.pitch0);
    base.eyeX0 += a * (s.eyeX - base.eyeX0);
    base.eyeY0 += a * (s.eyeY - base.eyeY0);
  }
}

// VERTICAL limits are tighter because head-pitch and eye-up read WEAKER than
// their horizontal counterparts — that's the up/down blind spot.
const V_HEAD = 0.6, V_EYE = 0.42;
export function awayness(s, cfg) {
  const b = base || { yaw0: s.yaw, pitch0: s.pitch, eyeX0: s.eyeX, eyeY0: s.eyeY };
  const cH = cone(cfg), cV = cone(cfg) * V_HEAD, gH = gazeMax(cfg), gV = gazeMax(cfg) * V_EYE;
  return {
    headH: Math.abs(s.yaw - b.yaw0) / cH,
    headV: Math.abs(s.pitch - b.pitch0) / cV,
    eyeH: Math.abs(s.eyeX - b.eyeX0) / gH,
    eyeV: Math.abs(s.eyeY - b.eyeY0) / gV,
  };
}

// Contact = a face, facing the screen, eyes not grossly turned away.
export function hasContact(result, cfg) {
  const s = signals(result); if (!s) return false;
  const a = awayness(s, cfg);
  if (a.headH > 1 || a.headV > 1) return false;   // not facing
  if (s.blink) return !cfg.hard;                  // eyes shut but facing: allow
  if (a.eyeH > 1 || a.eyeV > 1) return false;     // eyes grossly away
  return true;
}

// Head-only facing test — decides whether motion is a forgivable wobble.
export function isFacing(s, cfg) { const a = awayness(s, cfg); return a.headH <= 1 && a.headV <= 1; }

// Phones/heads shake; while the head-pose is moving we forgive breaks (a
// transient wobble isn't "looking away").
let prevYaw = null, prevPitch = null;
export function headVelocity(s) {
  if (prevYaw === null) { prevYaw = s.yaw; prevPitch = s.pitch; return 0; }
  const v = Math.abs(s.yaw - prevYaw) + Math.abs(s.pitch - prevPitch);
  prevYaw = s.yaw; prevPitch = s.pitch; return v;
}
export const motionThreshold = (cfg) => 0.05 * (1 - 0.9 * cfg.shake);
