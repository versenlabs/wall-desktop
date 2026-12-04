// Persistent app state — one JSON file in Electron's userData dir.
const fs = require('node:fs');
const path = require('node:path');
const { EXE_RE, normalizeTitle } = require('./apps');
const { SERIAL_RE } = require('./phone');

const DEFAULTS = {
  sites: [],   // entries: { host: "youtube.com", stareSeconds: null, unlockMinutes: null, enabled: true }  (null override = inherit the global; enabled: false = kept in the list but never blocked)
  schedules: [],   // [{ id, days: [0..6], start: "09:00", end: "18:00", sites: null }] — sites null = all
  keywords: [],    // content filter: lowercase words the browser companion matches against a URL's hostname and query values — never its path. No way through; see normalizeKeywords
  unlocks: {},     // { "youtube.com": expiryEpochMs } — earned by staring (classic) OR spending credits (credit mode)
  apps: [],        // held apps: { exe: "adbappcontrol.exe", path, name, title } — won't start without a stare; title catches a renamed copy (see apps.js)
  appUnlocks: {},  // { "adbappcontrol.exe": expiryEpochMs } — earned by staring, in either mode
  // --- credit mode (an access-minute bank earned by meditating) ---
  // The balance PERSISTS across days; only the earning is throttled, by
  // creditDailyCap. creditEarnedToday counts access-minutes banked since
  // creditDay (a local YYYY-MM-DD), and rolls to 0 on the first read/earn of a
  // new day. See creditGrant() for the mint rule.
  creditBalance: 0,       // banked access-SECONDS, spendable in credit mode (seconds so a sub-minute earn — a 1-min sit at 0.5 = 30s — isn't floored to nothing)
  creditEarnedToday: 0,   // access-seconds earned since creditDay
  creditDay: '',          // local date key the earned-today counter belongs to ('' = unset)
  // --- hard lock's two doors (see "the door" and "settings access" in main.js) ---
  openUntil: 0,           // epoch ms the door's opening ends; while it runs every wall stands open (0 = closed)
  openDay: '',            // local date key opensToday belongs to ('' = unset)
  opensToday: 0,          // door openings used on openDay
  settingsUntil: 0,       // epoch ms the settings window ends; hard lock is lifted for edits until then (0 = none)
  disarmRequest: null,    // a pending settings-access request: { requestedAt, ripeAt, expiresAt } (epoch ms)
  // --- the phone (see phone.js): the Play Store is kept off a paired phone except in a window ---
  phone: { serial: '', adb: '', model: '', companion: false, storeMode: 'remove', backup: null }, // the paired device; serial '' = no phone is managed. adb = the adb.exe the Wall's private copy was made from. See normalizePhone for the rest
  phoneUntil: 0,          // epoch ms the Play Store window ends (0 = closed)
  phoneDay: '',           // local date key phonesToday belongs to ('' = unset)
  phonesToday: 0,         // windows opened on phoneDay
  settings: {
    requiredSeconds: 20,         // global DEFAULT stare seconds
    unlockMinutes: 15,           // global DEFAULT unlock minutes (also the credit-mode price/duration)
    disarmSeconds: 60,           // stare length at either hard-lock door (after the wait, and to unlock settings)
    waitMinutes: 20,             // the door: how long the locked wait room holds before "still want in?"
    openMinutes: 30,             // the door: how long the wall stays open after the wait and the stare
    opensPerDay: 1,              // the door: openings allowed per local day (0 = the door never opens)
    disarmDelayHours: 24,        // settings access: notice between the request and the stare that unlocks settings
    phoneMinutes: 10,            // the phone: how long the Play Store stays on the phone after the wait and the stare
    phoneOpensPerDay: 0,         // the phone: windows allowed per local day (0 = no limit, for testing; 1 or more brings the cap back)
    meditationMinutes: 10,      // default locked meditation-session length
    mode: 'classic',             // 'classic' (stare to unlock) | 'credit' (meditate to bank, spend to unlock)
    creditEarnRate: 0.5,         // access-minutes earned per minute meditated (2:1 by default: 10 min sit -> 5 min)
    creditDailyCap: 60,          // max access-minutes EARNABLE per day; 0 = unlimited (the balance still persists)
    creditSpendMinutes: 15,      // DEFAULT minutes bought per unlock in credit mode — chosen/adjustable, and deliberately SEPARATE from the timer-mode unlockMinutes so buying 10 min really means 10 min
    kasinaOn: false,             // meditation only: a disc at the centre to rest the gaze on
    kasinaSize: 16,              // its diameter in px (see KASINA below for the range)
    kasinaColor: '#e8e6e0',      // #rrggbb, lowercase
    meditationStyle: 'void',     // meditation only: what fills the screen — see MEDITATION_STYLES
    recordSessions: false,       // meditation only: save a local webcam recording of each session (opt-in — off by default)
    adultFilter: false,          // content filter: the companion asks AdGuard's family resolver whether each new host is adult
    autostart: false,            // start at login + relaunch if killed (scheduled tasks — see autostart.js)
    companionEnforcement: false, // opt-in browser shutdown when the companion goes silent
    companionGraceSeconds: 60,
    backgroundMode: 'auto',      // 'auto' | 'light' | 'dark' — screen-as-fill-light (ui/lumen.js)
    sens: 0.4,
    recover: 4.0,
    softGrace: 2.0,
    ready: 1.5,
    shake: 0.6,
    hard: false,     // hard mode: a blink resets gate progress
    hardLock: false, // hard lock: no removals/easing while anything is blocked
  },
};

function statePath(userDataDir) {
  return path.join(userDataDir, 'state.json');
}

// An override survives only as a positive finite number, rounded to an integer.
// null, undefined, '', 0, negatives, NaN and unparseable strings all become null.
function cleanOverride(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

// Coerces any sites value (legacy string arrays, current object arrays, junk)
// into a clean array of site objects. A null stareSeconds/unlockMinutes means
// "inherit the global default" — that convention is what lets a single global
// settings change move every site that hasn't been explicitly overridden.
function normalizeSites(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of arr) {
    let site = null;
    if (typeof entry === 'string') {
      site = { host: entry.trim().toLowerCase(), stareSeconds: null, unlockMinutes: null, enabled: true };
    } else if (entry && typeof entry === 'object') {
      site = {
        host: String(entry.host ?? '').trim().toLowerCase(),
        stareSeconds: cleanOverride(entry.stareSeconds),
        unlockMinutes: cleanOverride(entry.unlockMinutes),
        enabled: entry.enabled !== false, // only a literal false turns it off; missing/junk stays on
      };
    }
    if (!site || !site.host || seen.has(site.host)) continue; // first occurrence wins
    seen.add(site.host);
    out.push(site);
  }
  return out;
}

// Held apps. Keyed by lowercase file name, since that is what Windows' launch
// hook matches; first occurrence wins, junk dropped.
function normalizeApps(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const entry of arr) {
    if (!entry || typeof entry !== 'object') continue;
    const exe = String(entry.exe ?? '').trim().toLowerCase();
    if (!EXE_RE.test(exe) || out.some((a) => a.exe === exe)) continue;
    const p = typeof entry.path === 'string' ? entry.path : '';
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : exe.replace(/\.exe$/, '');
    // the window-title pattern: '' turns that prong off for this app; a
    // missing or unusable one falls back to the app's name
    const title = entry.title === '' ? '' : (normalizeTitle(entry.title) || normalizeTitle(name) || '');
    out.push({ exe, path: p, name, title });
  }
  return out;
}

// The paired phone. A serial that doesn't look like one means no phone at all,
// never a phone the Wall will talk to; the rest is cosmetic or a path.
// companion = the phone app was asked for, so it's installed and repaired when
// plugged in. storeMode 'remove' uninstalls the store over USB; 'companion' leaves
// it on while the app reports it's holding it. Anything else reads as 'remove',
// the stricter one. backup = what the app last reported holding, for a reinstall.
const PHONE_BACKUP_MAX = 64 * 1024;
function normalizePhone(p) {
  if (!p || typeof p !== 'object') return { serial: '', adb: '', model: '', companion: false, storeMode: 'remove', backup: null };
  const serial = typeof p.serial === 'string' && SERIAL_RE.test(p.serial) ? p.serial : '';
  let backup = serial && p.backup && typeof p.backup === 'object' && !Array.isArray(p.backup) ? p.backup : null;
  if (backup && JSON.stringify(backup).length > PHONE_BACKUP_MAX) backup = null;
  return {
    serial,
    adb: serial && typeof p.adb === 'string' ? p.adb : '',
    model: serial && typeof p.model === 'string' ? p.model.slice(0, 60) : '',
    companion: !!serial && p.companion === true,
    storeMode: serial && p.storeMode === 'companion' ? 'companion' : 'remove',
    backup,
  };
}

// Content-filter keywords. Lowercase, trimmed, inner whitespace collapsed,
// 2–40 chars, first occurrence wins, junk dropped. A single letter would match
// nearly every hostname, so it is refused rather than honoured.
const KEYWORD = { minLen: 2, maxLen: 40 }; // mirrored in ui/index.html's input

function normalizeKeyword(value) {
  if (typeof value !== 'string') return null;
  const w = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return w.length >= KEYWORD.minLen && w.length <= KEYWORD.maxLen ? w : null;
}

function normalizeKeywords(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const entry of arr) {
    const w = normalizeKeyword(entry);
    if (w && !out.includes(w)) out.push(w);
  }
  return out;
}

// The kasina disc. Two surfaces write these — the control panel before a
// session and the meditation view during one — so the rules live in one pure
// function instead of being restated on either side.
//
// Every field is applied independently and anything unusable is DROPPED rather
// than defaulted: a garbled colour from a stale renderer must leave the dot
// exactly as it was, never blank it mid-session. Absent keys are untouched, so
// a patch of one field is a patch of one field.
const KASINA = { minSize: 4, maxSize: 160 }; // mirrored in ui/index.html's inputs

function normalizeKasina(patch, current) {
  const p = patch || {};
  const out = {
    kasinaOn: !!current.kasinaOn,
    kasinaSize: current.kasinaSize,
    kasinaColor: current.kasinaColor,
  };
  // null/undefined mean "not in this patch" for every field. Spelling that out
  // matters twice over: `{ kasinaOn: undefined }` from a half-filled patch must
  // not read as "off", and Number(null) is 0 — which would quietly clamp a
  // 40px disc down to the minimum instead of leaving it alone.
  if (p.kasinaOn != null) out.kasinaOn = !!p.kasinaOn;
  if (p.kasinaSize != null && p.kasinaSize !== '') {
    const n = Number(p.kasinaSize);
    if (Number.isFinite(n)) {
      out.kasinaSize = Math.round(Math.min(KASINA.maxSize, Math.max(KASINA.minSize, n)));
    }
  }
  if (p.kasinaColor != null) {
    const c = String(p.kasinaColor).trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(c)) out.kasinaColor = c;
  }
  return out;
}

// What fills the meditation screen. 'void' is the original: nothing at all.
// Every other style is a page in ui/ that the session loads behind its own
// layers (see STYLE_PAGES in ui/meditate.js). An unknown value — a typo in
// state.json, or a style a newer build added and an older one is reading —
// falls back to the void rather than to a blank or broken session.
const MEDITATION_STYLES = ['void', 'chladni'];

function normalizeStyle(value, current = 'void') {
  if (value == null) return MEDITATION_STYLES.includes(current) ? current : 'void';
  const v = String(value).trim().toLowerCase();
  if (MEDITATION_STYLES.includes(v)) return v;
  return MEDITATION_STYLES.includes(current) ? current : 'void';
}

// --- credit mode helpers -----------------------------------------------------
// Kept here (pure, no Electron) so both the main process and the tests share one
// definition of the mint rule and the day key.

const CREDIT = { minRate: 0.05, maxRate: 10, maxCap: 1440 }; // mirrored in main.js's clamps

// Local calendar day, YYYY-MM-DD. The earned-today counter is keyed on this so
// the daily cap resets at local midnight, not UTC.
function localDayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// How many access-SECONDS a meditation session mints. A step function of the
// fraction served (the user's rule): under half earns nothing; half-or-more but
// short of the end earns a FLAT 50% of the full amount (so sitting 50%->99% is no
// better than exactly 50% — only finishing beats it); a fully served session
// earns 100%. The result is rounded to whole seconds and capped by the room left
// under the daily cap. Units: medMinutes and dailyCap are MINUTES, earnRate is
// dimensionless (access-min per med-min), earnedToday and the return are SECONDS.
// Pure: callers pass live state in, this reads nothing.
function creditGrant({ completed, medMinutes, earnRate, dailyCap, earnedToday, fraction }) {
  const fullSec = (Number(medMinutes) || 0) * 60 * (Number(earnRate) || 0);
  const f = Number(fraction);
  const target = completed ? fullSec : (f >= 0.5 ? fullSec * 0.5 : 0);
  const capSec = (Number(dailyCap) || 0) * 60;
  const room = capSec > 0 ? Math.max(0, capSec - (Number(earnedToday) || 0)) : Infinity;
  return Math.max(0, Math.min(Math.round(target), room));
}

function nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// --- hard lock's doors ---------------------------------------------------------
// The fixed parts. The tunable ones (wait, opening length, openings per day,
// notice hours) are settings, frozen with every other setting under hard lock.
// `range` is the clamp for each tunable, mirrored in main.js and ui/index.html.
const DOOR = {
  answerMinutes: 10,    // after the wait: how long "still want in?" stays up, and how long the stare may take on top of its own length
  confirmMinutes: 60,   // settings access: how long a ripe request can be confirmed before it expires
  settingsMinutes: 10,  // settings access: how long the lock stays lifted once confirmed
  maxNoteChars: 20000,  // what the wait room (or a settings reason) writes to disk, at most
  range: {
    waitMinutes: [1, 120],
    openMinutes: [1, 240],
    opensPerDay: [0, 10],
    disarmDelayHours: [1, 168],
    phoneMinutes: [1, 120],
    phoneOpensPerDay: [0, 10],
  },
};

// Door openings left today. The count belongs to `day`; read on any other day
// it counts as unused, so the allowance resets at local midnight without
// anything having to roll it over.
function opensLeft({ day, used, perDay }, today) {
  const spent = day === today ? (Number(used) || 0) : 0;
  return Math.max(0, (Number(perDay) || 0) - spent);
}

// Where a settings-access request stands at `now`: waiting out its notice,
// ready to confirm, or past its confirm window.
function disarmStage(req, now) {
  if (!req) return 'none';
  if (now < req.ripeAt) return 'pending';
  if (now < req.expiresAt) return 'ready';
  return 'expired';
}

// A stored request survives only whole and in order; anything else is no
// request at all, never a request that is ready sooner than it should be.
function normalizeDisarmRequest(req) {
  if (!req || typeof req !== 'object') return null;
  const requestedAt = nonNegInt(req.requestedAt);
  const ripeAt = nonNegInt(req.ripeAt);
  const expiresAt = nonNegInt(req.expiresAt);
  if (!requestedAt || ripeAt < requestedAt || expiresAt <= ripeAt) return null;
  return { requestedAt, ripeAt, expiresAt };
}

function clampInt(value, [min, max], fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(Math.min(max, Math.max(min, n))) : fallback;
}

function loadState(userDataDir) {
  let loaded = {};
  loadState.lastError = null;
  try {
    loaded = JSON.parse(fs.readFileSync(statePath(userDataDir), 'utf8'));
  } catch (err) {
    // missing or corrupt — start from defaults. Record why: silently starting
    // blank is indistinguishable from a factory reset and makes the reconciler
    // tear down the wall, so the reason must never be invisible again.
    loadState.lastError = `${err.code || ''} ${err.message}`.trim();
    console.warn('[state] load failed:', loadState.lastError);
  }
  const merged = {
    ...structuredClone(DEFAULTS),
    ...loaded,
    // settings merged key-by-key so keys added in later versions get defaults
    settings: { ...structuredClone(DEFAULTS.settings), ...(loaded.settings || {}) },
  };
  // Legacy string arrays and current object arrays both load through here;
  // lossless for hosts — only the shape is migrated.
  merged.sites = normalizeSites(merged.sites);
  merged.keywords = normalizeKeywords(merged.keywords);
  merged.apps = normalizeApps(merged.apps);
  if (!merged.appUnlocks || typeof merged.appUnlocks !== 'object' || Array.isArray(merged.appUnlocks)) merged.appUnlocks = {};
  merged.settings.adultFilter = merged.settings.adultFilter === true;
  merged.settings.autostart = merged.settings.autostart === true;

  // Credit-mode fields. A legacy state.json predating credit mode has none of
  // these; the DEFAULTS merge above supplied them, and this guards against a
  // garbled value (negative balance, junk day key, unknown mode) without ever
  // discarding a valid one.
  merged.creditBalance = nonNegInt(merged.creditBalance);
  merged.creditEarnedToday = nonNegInt(merged.creditEarnedToday);
  merged.creditDay = (typeof merged.creditDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(merged.creditDay))
    ? merged.creditDay : '';
  const st = merged.settings;
  st.mode = st.mode === 'credit' ? 'credit' : 'classic';
  const rate = Number(st.creditEarnRate);
  st.creditEarnRate = Number.isFinite(rate) && rate > 0
    ? Math.min(CREDIT.maxRate, Math.max(CREDIT.minRate, rate))
    : DEFAULTS.settings.creditEarnRate;
  const cap = Number(st.creditDailyCap);
  st.creditDailyCap = Number.isFinite(cap) && cap >= 0
    ? Math.round(Math.min(CREDIT.maxCap, cap))
    : DEFAULTS.settings.creditDailyCap;
  const spend = Number(st.creditSpendMinutes);
  st.creditSpendMinutes = Number.isFinite(spend) && spend >= 1
    ? Math.round(Math.min(240, spend))
    : DEFAULTS.settings.creditSpendMinutes;
  st.meditationStyle = normalizeStyle(st.meditationStyle);

  // The doors. A legacy state.json has none of this; the DEFAULTS merge above
  // supplied it, and garbled values fall back to "closed / no request".
  merged.openUntil = nonNegInt(merged.openUntil);
  merged.openDay = (typeof merged.openDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(merged.openDay))
    ? merged.openDay : '';
  merged.opensToday = nonNegInt(merged.opensToday);
  merged.settingsUntil = nonNegInt(merged.settingsUntil);
  merged.disarmRequest = normalizeDisarmRequest(merged.disarmRequest);
  merged.phone = normalizePhone(merged.phone);
  merged.phoneUntil = nonNegInt(merged.phoneUntil);
  merged.phoneDay = (typeof merged.phoneDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(merged.phoneDay))
    ? merged.phoneDay : '';
  merged.phonesToday = nonNegInt(merged.phonesToday);
  for (const [key, range] of Object.entries(DOOR.range)) {
    st[key] = clampInt(st[key], range, DEFAULTS.settings[key]);
  }
  return merged;
}

function saveState(userDataDir, state) {
  fs.mkdirSync(userDataDir, { recursive: true });
  const file = statePath(userDataDir);
  const tmp = file + '.tmp';
  // Keep the previous contents as .bak before replacing them. This file holds
  // commitments the user paid for in staring time; if a run ever starts from a
  // wrong/empty state and saves over the real one, .bak is the way back.
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  } catch { /* a failed backup must not block the save */ }
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

module.exports = {
  DEFAULTS, KASINA, CREDIT, MEDITATION_STYLES,
  KEYWORD, DOOR,
  loadState, saveState, normalizeSites, normalizeApps, normalizePhone, normalizeKasina, normalizeStyle,
  normalizeKeyword, normalizeKeywords,
  creditGrant, localDayKey,
  opensLeft, disarmStage, normalizeDisarmRequest,
};
