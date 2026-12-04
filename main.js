const { app, BrowserWindow, Tray, Menu, ipcMain, session, shell, nativeImage, powerMonitor, dialog } = require('electron');
const { spawn, spawnSync, execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { loadState, saveState, normalizeKasina, normalizeStyle, normalizeKeyword, normalizePhone, creditGrant, localDayKey, opensLeft, disarmStage, CREDIT, KEYWORD, DOOR } = require('./state');
const hosts = require('./hosts');
const { startCompanionServer, COMPANION_PORT } = require('./companion');
const autostart = require('./autostart');
const apps = require('./apps');
const phone = require('./phone');
const statedir = require('./statedir');

// Pin the app name BEFORE anything reads app.getPath('userData'): Electron
// derives userData from the app name, and when the app is launched by a path
// form it can't resolve a name from, it silently falls back to "Electron" —
// pointing the app at an empty %APPDATA%\Electron, which reads as a factory
// reset and (worse) reconciles the hosts file down to nothing.
app.setName('wall-desktop');

let state = null;
let mainWindow = null;
let gateWindow = null;
let gateSite = null;
let gatePurpose = null; // 'unlock' | 'app' | 'open' | 'settings' — purpose of the open gate window (the last two are hard lock's doors; for 'app', gateSite is the exe)
let medWindow = null;   // locked meditation-session window (kiosk)
let medTimer = null;    // authoritative end-of-session timer (main owns it)
let medMinutes = 0;     // duration of the open session, for meditation:config
let medLocked = false;  // true while the session must not be dismissed
let medHeldSeconds = 0;  // accumulated STEADY time reported by the view; the session completes on this, not wall-clock (drift pauses it)
let medCloseTimer = null; // post-completion window-close backstop
let medCredited = false; // single-settle guard: a session mints credits exactly once
let medLogFile = null;   // this session's event log (see SESSION_LOG_DIR), null when none is open
let medCompleted = false; // the held target was reached (as opposed to an abort or the backstop)
let medLogT0 = 0;        // Date.now() at session open; every logged t is seconds since this
// The door's current request. In memory only, on purpose: a restart (or the
// PC going down) lapses it, and the next request waits from zero.
let waitWindow = null;   // the locked wait room (kiosk), null when none is open
let doorStage = null;    // null | 'waiting' | 'ripe' (asking "still want in?") | 'staring' (the gate is up)
let doorStartedAt = 0;   // Date.now() the request began
let doorText = '';       // what has been written in the wait room so far
let doorNoteFile = null; // this request's note on disk, named on the first write that has text
let doorTimer = null;    // one at a time: the wait, then the answer window, then the stare deadline
let tray = null;
let quitting = false;
let unlockTimer = null;
let reconciling = false;
let companion = { broadcast: () => {}, close: () => {} };
// Companion liveness, fed by the companion server's onHeartbeat hook.
// 0 = no heartbeat seen since this process started.
let lastHeartbeatMs = 0;
// True between companion enforcement's graceful pass and its delayed forced
// pass — while set, further enforceCompanion() calls return immediately so
// reconcile ticks can't stack overlapping enforcement episodes.
let enforcementInFlight = false;
// When the "blocked + browser running + no fresh heartbeat" condition was first
// observed. 0 = not currently silent. The grace period is measured from here.
let silenceSinceMs = 0;
// Set when state.json exists but could not be read/parsed. The wall must then
// stand still rather than reconcile itself away from a blank slate.
let stateLoadFailed = false;

// Where state.json and the breadcrumb log live. In development that is the app
// folder itself — deliberate, so it survives the app elevating into a different
// Windows profile. A PACKAGED build keeps it in %ProgramData%\The Wall,
// locked to administrators at every elevated start (statedir.js): the Wall
// runs elevated and runs its own adb copy from here, so a folder the user can
// write would let anything running as the user swap that exe and get admin.
const STATE_DIR = app.isPackaged ? statedir.packagedStateDir() : __dirname;

// Local webcam recordings of meditation sessions (opt-in, see settings.recordSessions).
// Deliberately NOT under STATE_DIR: in dev that's the project source folder, and
// video files have no business landing inside the repo. The OS "Videos" folder
// is where a user already expects recordings to show up.
const RECORDINGS_DIR = path.join(app.getPath('videos'), 'wall-desktop', 'meditation-recordings');

// Event logs of meditation sessions: one JSON-lines file per session, holding
// what the sitter did (noticing presses, control keys), what the camera saw
// (steady / drifting / searching, and how deep each drift went) and what the
// style did (tides, froth, figure changes). Enough to ask the Hasenkamp-style
// question afterwards: was a noticing self-caught, or did the screen catch
// it? Timestamps only, no images, so it is always on. Documents rather than
// STATE_DIR for the same reason recordings avoid it.
const SESSION_LOG_DIR = path.join(app.getPath('documents'), 'wall-desktop', 'meditation-logs');

// What the door's wait room collects: one markdown note per request that had
// any writing in it, the reasons given for settings access, and door-log.jsonl
// (one line per door event). Next to the meditation logs, for the same reason.
const DOOR_DIR = path.join(app.getPath('documents'), 'wall-desktop', 'door-notes');

// One-time move of a pre-existing userData state.json into STATE_DIR, for a
// development checkout only. An installed Wall never imports it: userData is
// writable by anything running as the user, and the state names the program
// the elevated Wall runs for the phone sync.
// Only runs when STATE_DIR has no state yet AND the old file is readable.
function migrateLegacyState() {
  if (app.isPackaged) return;
  try {
    if (fs.existsSync(path.join(STATE_DIR, 'state.json'))) return;
    const legacy = path.join(app.getPath('userData'), 'state.json');
    // Copying a file onto itself would truncate it.
    if (path.resolve(legacy) === path.resolve(STATE_DIR, 'state.json')) return;
    if (!fs.existsSync(legacy)) return;
    fs.copyFileSync(legacy, path.join(STATE_DIR, 'state.json'));
    console.log('[state] migrated', legacy, '->', STATE_DIR);
  } catch (err) {
    console.warn('[state] migration skipped:', err.message);
  }
}

function isElevated() {
  return spawnSync('net', ['session'], { stdio: 'ignore' }).status === 0;
}

// Editing the hosts file needs admin. Relaunch ourselves elevated (one UAC
// prompt) and let this un-elevated instance exit.
function relaunchElevated() {
  const psQuote = (s) => `'${s.replace(/'/g, "''")}'`;
  // -ArgumentList splits on spaces on the way to the child process, so each
  // argument needs its OWN embedded double quotes — PowerShell's single quotes
  // only protect the string inside PowerShell. Without this, launching from a
  // path containing spaces ("...\My Programs\...") reaches Electron truncated.
  const args = process.argv.slice(1).map((a) => `"${a}"`).join(' ');
  const cmd =
    `Start-Process -FilePath ${psQuote(process.execPath)} ` +
    (args ? `-ArgumentList ${psQuote(args)} ` : '') +
    `-WorkingDirectory ${psQuote(process.cwd())} ` +
    `-Verb RunAs`;
  spawnSync('powershell.exe', ['-NoProfile', '-Command', cmd]);
}

function save() {
  saveState(STATE_DIR, state);
}

// --- blocking logic ---------------------------------------------------------

function parseHM(str) {
  const [h, m] = str.split(':').map(Number);
  return h * 60 + m;
}

// state.sites entries are objects { host, stareSeconds, unlockMinutes, enabled }
// where a null override means "inherit the global setting". Schedules, unlock
// keys and the hosts file still speak bare hostnames.
const hostsOf = () => state.sites.map((s) => s.host);

// Hosts whose site entry is switched off. Kept in the list (host, overrides
// and all) but excluded from every blocked-set computation below — the point
// of "off" is a site never blocks while flipped, without losing its config.
const disabledHostSet = () => new Set(state.sites.filter((s) => s.enabled === false).map((s) => s.host));

// Per-site effective tuning: a positive numeric override wins; anything else
// (null, missing, non-positive) falls back to the global setting.
function effectiveFor(host) {
  const site = state.sites.find((s) => s.host === host);
  const s = state.settings;
  const pos = (v) => typeof v === 'number' && v > 0;
  return {
    stareSeconds: site && pos(site.stareSeconds) ? site.stareSeconds : s.requiredSeconds,
    unlockMinutes: site && pos(site.unlockMinutes) ? site.unlockMinutes : s.unlockMinutes,
  };
}

// Sites covered by a schedule window that is active right now. Overnight
// windows (end < start) wrap midnight: the day check applies to the day the
// window STARTED on.
function activeScheduleSites(now) {
  const day = now.getDay();
  const t = now.getHours() * 60 + now.getMinutes();
  const out = new Set();
  for (const sch of state.schedules) {
    const start = parseHM(sch.start), end = parseHM(sch.end);
    let active;
    if (end >= start) {
      active = sch.days.includes(day) && t >= start && t < end;
    } else {
      const prevDay = (day + 6) % 7;
      active = (sch.days.includes(day) && t >= start) ||
               (sch.days.includes(prevDay) && t < end);
    }
    if (!active) continue;
    // schedule sites stay plain hostname arrays; the fallback (all sites)
    // must unwrap the site objects down to hostnames
    for (const site of sch.sites || hostsOf()) out.add(site);
  }
  return out;
}

// What the configured walls hold right now: listed sites plus active schedule
// windows, minus sites switched off. Unlocks and the door's opening are NOT
// subtracted. This is what hard lock measures, so a moment when every wall
// happens to be open can't read as "nothing blocked" and let the blocks be
// edited away.
function walledSet(nowMs) {
  const disabled = disabledHostSet();
  return new Set(
    [...hostsOf(), ...activeScheduleSites(new Date(nowMs))].filter((h) => !disabled.has(h))
  );
}

function desiredBlockedSet(nowMs) {
  // the door's opening: every wall stands open until it ends
  if (state.openUntil > nowMs) return new Set();
  const set = walledSet(nowMs);
  for (const [site, expiry] of Object.entries(state.unlocks)) {
    if (expiry > nowMs) set.delete(site);
  }
  return set;
}

// Held apps that may not run right now: every listed app minus those a stare
// has opened, and none while the door's opening runs (it opens every wall).
function desiredBlockedApps(nowMs) {
  if (state.openUntil > nowMs) return new Set();
  const unlocks = state.appUnlocks || {};
  return new Set((state.apps || []).map((a) => a.exe).filter((exe) => !(unlocks[exe] > nowMs)));
}

// The content filter (keywords + the adult-site check) is always on while it
// has anything in it, so it counts as "something blocked" for hard lock.
function filterActive() {
  return (state.keywords || []).length > 0 || state.settings.adultFilter === true;
}

function hardLockActive() {
  const now = Date.now();
  // the settings window (a request made a day ahead, then a stare) lifts the
  // lock for edits until it ends; it re-arms by itself after
  if (state.settingsUntil > now) return false;
  // a held app and a paired phone count as something blocked, like a wall or the filter
  return state.settings.hardLock === true &&
    (walledSet(now).size > 0 || filterActive() || (state.apps || []).length > 0 || !!(state.phone && state.phone.serial));
}

const phonePaired = () => !!(state.phone && state.phone.serial);

// Windows left today, or null when there is no limit (phoneOpensPerDay 0).
function phoneOpensLeftToday() {
  const perDay = state.settings.phoneOpensPerDay;
  if (!(perDay > 0)) return null;
  return opensLeft({ day: state.phoneDay, used: state.phonesToday, perDay }, localDayKey());
}
const phoneLimitReached = () => phoneOpensLeftToday() === 0;

function opensLeftToday() {
  return opensLeft({ day: state.openDay, used: state.opensToday, perDay: state.settings.opensPerDay }, localDayKey());
}

function payload() {
  // Reading credits is a fine moment to roll the day over, so "earned today" and
  // "remaining today" are correct even if no session has run since midnight.
  rollCreditDay();
  const cap = state.settings.creditDailyCap;
  return {
    ...state,
    blockedNow: [...desiredBlockedSet(Date.now())],
    blockedApps: [...desiredBlockedApps(Date.now())],
    hardLockActive: hardLockActive(),
    // the doors: openUntil, settingsUntil and disarmRequest ride along in ...state
    opensLeftToday: opensLeftToday(),
    doorStage,
    // the phone: what the last sync saw, and the windows left today
    phoneStatus,
    phoneOpensLeft: phoneOpensLeftToday(),
    disarmStage: disarmStage(state.disarmRequest, Date.now()),
    // access-SECONDS still earnable today; null when there is no cap (cap is minutes)
    creditRemainingToday: cap > 0 ? Math.max(0, cap * 60 - state.creditEarnedToday) : null,
    // null = companion never seen this run; otherwise ms since the last
    // heartbeat, so the UI can show "last seen Ns ago"
    companionLastSeenMs: lastHeartbeatMs ? Date.now() - lastHeartbeatMs : null,
  };
}

function broadcast() {
  const p = payload();
  for (const win of [mainWindow, gateWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send('state:changed', p);
  }
  companion.broadcast(p); // browser-extension companion (SSE clients)
}

// --- autostart --------------------------------------------------------------

// How a scheduled task starts this app. In dev that's electron.exe plus the
// app folder (npm start); packaged, the exe alone.
function launchSpec() {
  return app.isPackaged
    ? { exe: process.execPath, args: [], cwd: path.dirname(process.execPath) }
    : { exe: process.execPath, args: [app.getAppPath()], cwd: app.getAppPath() };
}

// A copy installed by hand in Program Files (running from source), where only an elevated admin
// can change its code or its state.json. While that install exists, a copy
// running from anywhere else (the dev folder) leaves the tasks alone: one
// elevated dev run would otherwise point every later login at files a normal
// shell can edit.
const LIVE_DIR = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'The Wall');
function liveCopyIsElsewhere() {
  return path.resolve(app.getAppPath()).toLowerCase() !== path.resolve(LIVE_DIR).toLowerCase() &&
    fs.existsSync(path.join(LIVE_DIR, 'main.js'));
}

// Re-registers the tasks when either is missing or disabled. That covers the
// app folder moving, a hand-edit in Task Scheduler (the same tamper-revert the
// hosts reconciler does), and a watchdog paused by an earlier Quit — every
// launch clears that pause. Registering also needs elevation, which --no-admin
// lacks; failures land in the breadcrumb log and are retried next tick.
let autostartRepairing = false;
async function ensureAutostart(reason) {
  if (!state.settings.autostart || autostartRepairing) return;
  if (liveCopyIsElsewhere()) {
    if (reason === 'startup') logBreadcrumb(`autostart | startup | skipped: the live copy is ${LIVE_DIR}`);
    return;
  }
  autostartRepairing = true;
  try {
    if (reason !== 'startup' && await autostart.autostartHealthy()) return;
    const r = await autostart.registerAutostart(launchSpec());
    logBreadcrumb(`autostart | ${reason} | ${r.ok ? 'registered' : 'FAILED ' + r.error}`);
  } finally {
    autostartRepairing = false;
  }
}

// The tray's Quit. Under hard lock it is refused, door opening or not: the
// settings window (asked for a day ahead) is the way out. Otherwise it quits,
// and pauses the watchdog so a deliberate quit holds until the next login or
// manual start (a kill does not pause it).
function requestQuit() {
  if (hardLockActive()) {
    if (tray) tray.displayBalloon({ title: 'The Wall', content: 'Hard lock is on. Quitting needs the settings window, which you request a day ahead.' });
    return;
  }
  if (state && state.settings.autostart) autostart.pauseWatchdog();
  quitting = true;
  app.quit();
}

// --- companion enforcement --------------------------------------------------

const POLICED_BROWSERS = ['chrome.exe', 'msedge.exe', 'brave.exe', 'firefox.exe', 'opera.exe', 'vivaldi.exe'];

// Append one line to the app-dir breadcrumb log (same style as the startup
// breadcrumb). Best-effort: logging must never throw into the logic it
// describes — least of all the destructive enforcement path.
function logBreadcrumb(line) {
  try {
    fs.appendFileSync(path.join(STATE_DIR, 'last-run.log'), `${new Date().toISOString()} | ${line}\n`);
  } catch { /* diagnostics must never block anything */ }
}

// tasklist prints an "INFO: No tasks ..." line when the image is absent, so
// the exe name appearing in stdout is the running-signal. CSV, because the
// table form cuts image names at 25 characters.
function isProcessRunning(exe) {
  try {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ' + exe, '/NH', '/FO', 'CSV'], { encoding: 'utf8' });
    return typeof r.stdout === 'string' && r.stdout.toLowerCase().includes(exe);
  } catch {
    return false;
  }
}

// If the companion extension goes silent while anything is blocked, the
// in-browser wall is dead and only the hosts file is left — close the policed
// browsers. Graceful first (NO /F, so the browser exits normally and session
// restore keeps tabs), then a single forced pass 15s later for whatever is
// still standing. Never throws; callers wrap it regardless.
function enforceCompanion() {
  try {
    if (enforcementInFlight) return;
    const s = state.settings;
    const graceMs = s.companionGraceSeconds * 1000;
    const clear = () => { silenceSinceMs = 0; };

    if (s.companionEnforcement !== true) return clear();
    if (desiredBlockedSet(Date.now()).size === 0) return clear();

    // A heartbeat within the grace window means the companion is alive.
    if (lastHeartbeatMs && Date.now() - lastHeartbeatMs <= graceMs) return clear();

    const running = POLICED_BROWSERS.filter(isProcessRunning);
    if (running.length === 0) return clear();

    // The countdown starts when silence is FIRST observed with a browser up —
    // never from "no heartbeat yet". Measuring from lastHeartbeatMs alone would
    // fire instantly at app start or when a browser opens fresh, both of which
    // are exactly when the extension hasn't had a chance to check in yet.
    if (!silenceSinceMs) {
      silenceSinceMs = Date.now();
      logBreadcrumb(`companion | silence noticed | browsers=${running.join(', ')} | grace=${s.companionGraceSeconds}s`);
      return;
    }
    if (Date.now() - silenceSinceMs < graceMs) return;
    silenceSinceMs = 0;

    enforcementInFlight = true;
    const ago = lastHeartbeatMs ? `${Math.round((Date.now() - lastHeartbeatMs) / 1000)}s ago` : 'never';
    logBreadcrumb(`companion | grace expired | lastHeartbeat=${ago} | grace=${s.companionGraceSeconds}s`);
    logBreadcrumb(`companion | asking to close | ${running.join(', ')}`);
    for (const exe of running) {
      try {
        spawnSync('taskkill', ['/IM', exe]); // no /F: clean exit, tabs survive
      } catch (err) {
        logBreadcrumb(`companion | graceful close error | ${exe} | ${err && err.message}`);
      }
    }
    setTimeout(() => {
      const killed = [];
      try {
        for (const exe of running) {
          try {
            if (isProcessRunning(exe)) {
              spawnSync('taskkill', ['/F', '/IM', exe]);
              killed.push(exe);
            }
          } catch (err) {
            logBreadcrumb(`companion | force-kill error | ${exe} | ${err && err.message}`);
          }
        }
      } finally {
        enforcementInFlight = false;
      }
      logBreadcrumb(`companion | force pass done | forceKilled=${killed.length ? killed.join(', ') : 'none'}`);
    }, 15000);
  } catch (err) {
    enforcementInFlight = false;
    logBreadcrumb(`companion | enforcement error | ${err && err.message}`);
  }
}

// --- held apps (see apps.js) ------------------------------------------------

// What Windows runs in a held app's place. Next to main.js, so the live copy's
// script sits in the folder only an elevated admin can change.
const APP_HOOK = apps.debuggerCommand(path.join(__dirname, 'app-gate.ps1'), COMPANION_PORT);
let lastHookError = ''; // logged once per change: --no-admin fails every tick

// Started through Explorer so it runs as the signed-in user, not elevated like
// The Wall. Only ever a path from state.apps, never one from a request.
// Returns an error message, or null.
function launchApp(entry) {
  if (!entry.path || !fs.existsSync(entry.path)) return `${entry.name} isn't at ${entry.path || '(no path)'} any more`;
  spawn('explorer.exe', [entry.path], { detached: true, stdio: 'ignore' }).unref();
  return null;
}

// app-gate.ps1 ran in a held app's place. Not held (any more): nothing to open,
// and reconcile clears the stale hook. Already open (the hook hadn't lifted
// yet): lift it and start the app, at most once per 10 s, so a hook that won't
// lift can't loop launch → hook → launch.
let appRelaunchAt = 0;
async function openAppGate(exe) {
  const entry = (state.apps || []).find((a) => a.exe === exe);
  if (!entry) { await reconcile(); return; }
  if (!desiredBlockedApps(Date.now()).has(exe)) {
    if (Date.now() - appRelaunchAt < 10000) return;
    appRelaunchAt = Date.now();
    await reconcile();
    launchApp(entry);
    return;
  }
  openGate(exe, 'app');
}

// A held app that is running anyway — its unlock ran out, or it was open
// before it was held — is closed: graceful first, then forced 15 s later if it
// is still up and still held. One episode per app at a time.
const appsClosing = new Set();
function enforceApps(blocked) {
  for (const exe of blocked) {
    if (appsClosing.has(exe) || !isProcessRunning(exe)) continue;
    appsClosing.add(exe);
    const entry = state.apps.find((a) => a.exe === exe);
    logBreadcrumb(`apps | closing | ${exe}`);
    if (tray) tray.displayBalloon({ title: 'The Wall', content: `${entry ? entry.name : exe} is held — closing it.` });
    try { spawnSync('taskkill', ['/IM', exe]); } catch { /* the forced pass follows */ }
    setTimeout(() => {
      try {
        if (desiredBlockedApps(Date.now()).has(exe) && isProcessRunning(exe)) {
          spawnSync('taskkill', ['/F', '/IM', exe]);
          logBreadcrumb(`apps | force-closed | ${exe}`);
        }
      } catch (err) {
        logBreadcrumb(`apps | force-close error | ${exe} | ${err && err.message}`);
      } finally {
        appsClosing.delete(exe);
      }
    }, 15000);
  }
}

// The second prong (see apps.js): every few seconds, any process whose window
// title starts with a held app's title pattern is closed while that app is
// held — which catches a renamed copy the hook never sees. Async, so a slow
// tasklist never stalls the app; one scan at a time.
const TITLE_SCAN_MS = 5000;
let titleScanning = false;
const pidsClosing = new Set();

const tasklistAsync = (args) => new Promise((resolve) => {
  execFile('tasklist', args, { encoding: 'utf8', windowsHide: true, timeout: 10000 },
    (_err, stdout) => resolve(stdout || ''));
});

function closePid(pid, exe, entry) {
  if (pidsClosing.has(pid)) return;
  pidsClosing.add(pid);
  logBreadcrumb(`apps | closing by title | ${exe} pid ${pid} | matches ${entry.exe} "${entry.title}"`);
  if (tray) tray.displayBalloon({ title: 'The Wall', content: `Closed ${exe}: its window is titled like ${entry.name}, which is held.` });
  try { spawnSync('taskkill', ['/PID', String(pid)]); } catch { /* the forced pass follows */ }
  setTimeout(async () => {
    try {
      const still = apps.parseTasklistCsv(await tasklistAsync(['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'])).length > 0;
      if (still && desiredBlockedApps(Date.now()).has(entry.exe)) {
        spawnSync('taskkill', ['/F', '/PID', String(pid)]);
        logBreadcrumb(`apps | force-closed by title | ${exe} pid ${pid}`);
      }
    } catch (err) {
      logBreadcrumb(`apps | force-close error | pid ${pid} | ${err && err.message}`);
    } finally {
      pidsClosing.delete(pid);
    }
  }, 15000);
}

async function scanTitles() {
  if (titleScanning || !state || stateLoadFailed) return;
  titleScanning = true;
  try {
    const blocked = desiredBlockedApps(Date.now());
    for (const entry of state.apps.filter((a) => a.title && blocked.has(a.exe))) {
      const matches = apps.parseTasklistCsv(await tasklistAsync(apps.titleQueryArgs(entry.title)));
      // re-checked after the await: a stare may have opened it meanwhile
      if (!desiredBlockedApps(Date.now()).has(entry.exe)) continue;
      for (const p of apps.titleTargets(matches, entry.exe)) closePid(p.pid, p.exe, entry);
    }
  } catch (err) {
    logBreadcrumb(`apps | title scan error | ${err && err.message}`);
  } finally {
    titleScanning = false;
  }
}

// --- the phone (see phone.js) -----------------------------------------------
// The Play Store is kept off the paired phone except while a window is open.
// Desired state is recomputed from state.json on every sync, so nothing is
// queued in memory: a window that ended while the phone was away is closed the
// next time the phone is plugged in while the Wall runs.
const PHONE_TICK_MS = 10000;
const phoneToolsDir = () => path.join(STATE_DIR, 'phone-tools'); // inside the protected folder in a live install
let phoneStatus = { stage: 'unpaired', model: '', error: '', app: { stage: 'none' }, appSeenAt: 0 }; // what the last sync saw; rides the payload
let phoneSyncing = false;
let lastPhoneKey = '';
let lastPhoneError = '';
let appBadSyncs = 0;   // syncs in a row the app wasn't holding the store
let lastAppLog = '';

// The phone app this copy of the Wall carries (see build-phone-apk.js).
function bundledPhoneApp() {
  try {
    const dir = path.join(__dirname, 'phone-app');
    const { versionCode } = JSON.parse(fs.readFileSync(path.join(dir, 'wall-phone.json'), 'utf8'));
    const apk = path.join(dir, 'wall-phone.apk');
    return Number.isInteger(versionCode) && fs.existsSync(apk) ? { apk, versionCode } : null;
  } catch {
    return null;
  }
}

// Installs or repairs the app if it's been asked for, then trades what each side
// owns. Returns the app's report, or null if it didn't answer.
async function phoneAppSync(adb, serial) {
  const wanted = state.phone.companion === true;
  const bundled = bundledPhoneApp();
  const bundledVersion = bundled ? bundled.versionCode : 0;
  let installed = (await adb.isPresent(serial, phone.APP_PACKAGE)) === true;
  let pulled = installed ? await adb.pull(serial) : null;

  const step = phone.planCompanion({ wanted, installed, pulled, bundledVersion });
  if (step === 'install') {
    const r = await adb.installApp(serial, bundled.apk);
    logBreadcrumb(`phone | app ${installed ? 'updated' : 'installed'} | ${r.ok ? 'ok' : r.error}`);
    if (!r.ok) throw new Error(`installing the phone app: ${r.error}`);
    installed = true;
  }
  if (step) {
    const g = await adb.grantApp(serial);
    const line = step === 'repair' ? `phone | app was switched off, set up again | ${g.ok ? 'ok' : g.error}` : `phone | app set up | ${g.ok ? 'ok' : g.error}`;
    if (line !== lastAppLog) { lastAppLog = line; logBreadcrumb(line); }
    pulled = await adb.pull(serial);
  }
  if (wanted && pulled) {
    await adb.push(serial, phone.makePush({ sites: state.sites, hardLock: state.settings.hardLock === true, backup: state.phone.backup, pulled }));
    // only a phone that's actually holding has anything worth keeping
    if (pulled.armed === true && pulled.backup) {
      const next = JSON.stringify(pulled.backup);
      if (next !== JSON.stringify(state.phone.backup) && next.length <= 64 * 1024) {
        state.phone.backup = pulled.backup;
        save();
      }
    }
  }
  return { pulled, installed };
}

function setPhoneStatus(next) {
  const key = JSON.stringify(next);
  phoneStatus = next;
  if (key !== lastPhoneKey) { lastPhoneKey = key; broadcast(); }
}

// The Wall's own copy of adb (see phone.js for why); made from the adb.exe
// that was picked at pairing, only if the copy is missing.
function phoneAdb() {
  const copy = path.join(phoneToolsDir(), phone.COPY_NAME);
  if (!fs.existsSync(copy)) phone.ensureAdbCopy(state.phone.adb, phoneToolsDir());
  return phone.createAdb(copy);
}

async function phoneSync() {
  if (phoneSyncing || !state || stateLoadFailed) return;
  if (!phonePaired()) { setPhoneStatus({ stage: 'unpaired', model: '', error: '', app: { stage: 'none' }, appSeenAt: 0 }); return; }
  phoneSyncing = true;
  const serial = state.phone.serial;
  let device = null;
  let present = null;
  let error = '';
  let keepStore = false;
  let app = phoneStatus.app;
  let appSeenAt = phoneStatus.appSeenAt;
  try {
    const adb = phoneAdb();
    device = (await adb.devices()).find((d) => d.serial === serial) || null;
    if (device && device.state === 'device') {
      let report = { pulled: null, installed: false };
      try {
        report = await phoneAppSync(adb, serial);
      } catch (err) {
        error = (err && err.message) || String(err); // the app failing never stops the store rule below
      }
      const kept = phone.keepStoreAfter({ storeMode: state.phone.storeMode, pulled: report.pulled, badSyncs: appBadSyncs });
      keepStore = kept.keepStore;
      appBadSyncs = kept.badSyncs;
      app = phone.describeApp({ wanted: state.phone.companion === true, installed: report.installed, pulled: report.pulled, bundledVersion: bundledPhoneApp() ? 1 : 0 });
      if (report.pulled) appSeenAt = Date.now();
      present = await adb.isPresent(serial, phone.PLAY_STORE);
    }
    // the window is read AFTER the awaits: a stare may have opened it, or time
    // closed it, while adb was answering
    const action = phone.planPhone({ windowOpen: state.phoneUntil > Date.now(), device, present, keepStore });
    if (action) {
      const r = action === 'restore'
        ? await adb.restore(serial, phone.PLAY_STORE)
        : await adb.remove(serial, phone.PLAY_STORE);
      if (r.ok) {
        present = action === 'restore';
        logBreadcrumb(`phone | ${action === 'restore' ? 'Play Store restored' : 'Play Store removed'} | ${serial}`);
        if (tray) {
          tray.displayBalloon({ title: 'The Wall', content: action === 'remove'
            ? 'The Play Store was taken off the phone.'
            : (keepStore ? 'The Play Store is back on the phone, held by the phone app.' : 'The Play Store is back on the phone until the window ends.') });
        }
      } else {
        error = `${action}: ${r.error}`;
      }
    }
  } catch (err) {
    error = (err && err.message) || String(err);
  } finally {
    phoneSyncing = false;
  }
  setPhoneStatus({
    stage: phone.describePhone({ paired: true, device, present, windowOpen: state.phoneUntil > Date.now(), keepStore }),
    model: (device && device.model) || state.phone.model || '',
    error,
    app,
    appSeenAt,
  });
  if (error !== lastPhoneError) {
    lastPhoneError = error;
    logBreadcrumb(`phone | ${error || 'ok'}`);
  }
}

// An adb.exe for pairing: a likely place first, then PATH, else null (the
// caller asks for the file).
function findAdbForPairing() {
  const heldDirs = (state.apps || []).map((a) => a.path && path.dirname(a.path)).filter(Boolean);
  for (const c of phone.adbCandidates({ env: process.env, heldDirs })) {
    if (fs.existsSync(c)) return c;
  }
  const w = spawnSync('where', ['adb.exe'], { encoding: 'utf8', windowsHide: true });
  const first = (w.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return w.status === 0 && first && fs.existsSync(first) ? first : null;
}

// Reconcile = make the hosts file match the desired blocked set. Runs on every
// mutation and every 30s; because applyBlockedSites is idempotent and rewrites
// on any difference, the interval doubles as the tamper watchdog.
async function reconcile() {
  if (reconciling) return;
  // A state file we couldn't read is NOT an empty blocklist. Reconciling here
  // would compute an empty desired set and strip the hosts section, silently
  // opening every walled site — the wall holds still instead.
  if (stateLoadFailed) {
    console.error('[wall] state unreadable — holding the hosts file as-is');
    broadcast();
    return;
  }
  reconciling = true;
  try {
    const nowMs = Date.now();
    let pruned = false;
    for (const [site, expiry] of Object.entries(state.unlocks)) {
      if (expiry <= nowMs) { delete state.unlocks[site]; pruned = true; }
    }
    for (const [exe, expiry] of Object.entries(state.appUnlocks)) {
      if (expiry <= nowMs) { delete state.appUnlocks[exe]; pruned = true; }
    }
    // the doors' windows close on their own; the logs say they did
    if (state.openUntil && state.openUntil <= nowMs) {
      state.openUntil = 0; pruned = true;
      doorLog('closed', { reason: 'time' });
    }
    if (state.settingsUntil && state.settingsUntil <= nowMs) {
      state.settingsUntil = 0; pruned = true;
      doorLog('settings-closed');
    }
    if (disarmStage(state.disarmRequest, nowMs) === 'expired') {
      state.disarmRequest = null; pruned = true;
      doorLog('settings-expired');
    }
    if (state.phoneUntil && state.phoneUntil <= nowMs) {
      state.phoneUntil = 0; pruned = true;
      doorLog('phone-closed', { reason: 'time' });
    }
    if (pruned) save();

    const { changed } = await hosts.applyBlockedSites([...desiredBlockedSet(nowMs)]);
    if (changed) await hosts.flushDns();

    // held apps: the launch hooks match the held set (re-written if tampered
    // with, cleared for apps no longer held); running ones are closed below
    const blockedApps = desiredBlockedApps(nowMs);
    let hookError;
    try {
      hookError = apps.applyIfeo([...blockedApps], APP_HOOK).join(' ; ');
    } catch (err) {
      hookError = 'error ' + (err && err.message);
    }
    if (hookError !== lastHookError) {
      lastHookError = hookError;
      logBreadcrumb(`apps | hooks | ${hookError || 'ok'}`);
    }

    // re-arm a precise timer for the soonest boundary (an unlock expiring, the
    // door's opening or the settings window ending, a settings request ripening
    // or expiring) so it lands promptly rather than on the next 30s tick
    if (unlockTimer) { clearTimeout(unlockTimer); unlockTimer = null; }
    const req = state.disarmRequest;
    const expiries = [
      ...Object.values(state.unlocks), ...Object.values(state.appUnlocks), state.openUntil, state.settingsUntil,
      state.phoneUntil, req && req.ripeAt, req && req.expiresAt,
    ].filter((e) => e > nowMs);
    if (expiries.length) {
      unlockTimer = setTimeout(() => reconcile(), Math.min(...expiries) - nowMs + 250);
    }
    broadcast();
    // Destructive companion enforcement runs dead last and must never be able
    // to throw back into reconcile.
    try {
      enforceCompanion();
    } catch (err) {
      console.error('companion enforcement failed:', err);
    }
    try {
      enforceApps(blockedApps);
    } catch (err) {
      console.error('app enforcement failed:', err);
    }
    // the phone is checked off to the side: adb can be slow, and reconcile must not wait on it
    phoneSync().catch((err) => console.error('phone sync failed:', err));
  } catch (err) {
    console.error('reconcile failed:', err);
  } finally {
    reconciling = false;
  }
}

// --- windows ----------------------------------------------------------------

const webPreferences = {
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  nodeIntegration: false,
};

// show: false for a login/watchdog launch — the app starts silently in the tray
function createMainWindow({ show = true } = {}) {
  mainWindow = new BrowserWindow({
    width: 920,
    height: 680,
    backgroundColor: '#0a0a0c',
    autoHideMenuBar: true,
    show,
    webPreferences,
  });
  mainWindow.loadFile('ui/index.html');
  mainWindow.on('close', (e) => {
    if (!quitting) { e.preventDefault(); mainWindow.hide(); } // tray app
  });
}

function showMain() {
  if (!mainWindow || mainWindow.isDestroyed()) createMainWindow();
  mainWindow.show();
  mainWindow.focus();
}

// A window the user cannot casually leave: fullscreen kiosk, above other
// fullscreen apps (screen-saver level), no taskbar entry, no minimize. Shared
// by meditation and the door's wait room; the locks are added by lockWindow().
function createKiosk() {
  const win = new BrowserWindow({
    fullscreen: true,
    kiosk: true,
    alwaysOnTop: true,
    minimizable: false,
    skipTaskbar: true,     // no taskbar entry to click away to
    autoHideMenuBar: true,
    backgroundColor: '#0a0a0c',
    webPreferences,
  });
  win.setAlwaysOnTop(true, 'screen-saver'); // above normal + fullscreen windows
  try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { /* platform-dependent */ }
  return win;
}

// The three locks: close and minimize are refused, and focus is pulled back if
// something steals it. Each asks isLocked() as it fires and yields the moment
// that turns false or the app is genuinely quitting, so nothing can wedge.
function lockWindow(win, isLocked) {
  win.on('close', (e) => { if (isLocked() && !quitting) e.preventDefault(); });
  win.on('minimize', () => { if (isLocked() && !win.isDestroyed()) win.restore(); });
  win.on('blur', () => {
    if (isLocked() && !win.isDestroyed()) {
      win.show();
      win.focus(); // pull focus back from whatever the user alt-tabbed to
    }
  });
}

function openGate(site, purpose = 'unlock') {
  if (waitRoomUp()) return; // the wait room holds the screen; nothing opens over it
  if (gateWindow && !gateWindow.isDestroyed()) {
    gateWindow.focus();
    return;
  }
  gateSite = site;
  gatePurpose = purpose;
  gateWindow = new BrowserWindow({
    fullscreen: true,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    backgroundColor: '#0a0a0c',
    webPreferences,
  });
  gateWindow.loadFile('ui/gate.html', { query: { site, purpose } });
  gateWindow.on('closed', () => {
    const doorGate = gatePurpose === 'open';
    gateWindow = null; gateSite = null; gatePurpose = null;
    // walking away from the door's stare ends the request: the next one waits again
    if (doorGate && doorStage === 'staring') endDoor('left the stare');
  });
}

function closeGate() {
  if (gateWindow && !gateWindow.isDestroyed()) gateWindow.close();
}

// --- meditation (a locked, timed focus session) -----------------------------
//
// Opens a kiosk window that the user cannot casually leave: fullscreen,
// always-on-top (screen-saver level, above other fullscreen apps), can't be
// minimized, can't be closed, and re-grabs focus if something steals it. It
// touches NOTHING in the blocklist/hosts — it is a self-discipline timer, not a
// site block. The lock is deliberately strong but not unbreakable: the OS
// (Ctrl+Alt+Del / Task Manager) is always a hard backstop, the renderer offers a
// hidden emergency abort (see meditate.js) for a dead webcam, and main keeps a
// generous safety-backstop timer so the kiosk always eventually releases even if
// steady time is never accumulated. The session COMPLETES on held (steady) time
// reported from the view — drift pauses it — not on wall-clock, so you must
// actually hold your presence for the full length to finish.

// Roll the earned-today counter over at local midnight. Called on every credit
// read (payload) and before every mint, so the daily cap is measured against the
// CURRENT day even when the app has been running since yesterday. The BALANCE is
// never touched — only the earning throttle resets.
function rollCreditDay() {
  const today = localDayKey();
  if (state.creditDay !== today) {
    state.creditDay = today;
    state.creditEarnedToday = 0;
  }
}

// Mint credits for a meditation session, exactly once (medCredited guard). A full
// completion (enough STEADY time accumulated) earns 100%; a genuine early exit
// after the halfway mark of held time earns a flat 50%; before halfway earns
// nothing. Only mints in credit mode. Returns the access-seconds granted.
// Fraction is HELD time over target — drift never counted toward it — so a
// session spent mostly drifting mints little even if it ran a long wall-clock.
function settleCredits(completed) {
  if (medCredited) return 0;
  medCredited = true;
  if (state.settings.mode !== 'credit') return 0;
  rollCreditDay();
  const targetSec = medMinutes * 60;
  const fraction = targetSec > 0 ? Math.min(1, medHeldSeconds / targetSec) : 0;
  const granted = creditGrant({
    completed,
    medMinutes,
    fraction,
    earnRate: state.settings.creditEarnRate,
    dailyCap: state.settings.creditDailyCap,
    earnedToday: state.creditEarnedToday,
  });
  if (granted > 0) {
    state.creditBalance += granted;
    state.creditEarnedToday += granted;
    save();
  }
  broadcast(); // push the new balance to the panel immediately (no tab-toggle needed)
  return granted;
}

function releaseMedLock() {
  medLocked = false; // drop every guard so the window can close freely
}

// --- the session event log ---------------------------------------------------
// Every line is stamped here, on main's clock, not by whoever sent it: the view
// and the style frame each have their own clocks, and a single timeline is the
// whole point of logging noticings next to what the screen was doing. Written
// line by line as events happen, so an aborted or crashed session keeps its
// data up to the moment it ended. A failed write loses the log, never the sit.

function medLogOpen(info) {
  medLogFile = null;
  medLogT0 = Date.now();
  try {
    fs.mkdirSync(SESSION_LOG_DIR, { recursive: true });
    const stamp = new Date(medLogT0).toISOString().replace(/[:.]/g, '-');
    medLogFile = path.join(SESSION_LOG_DIR, `session-${stamp}.jsonl`);
    medLog('session', { at: new Date(medLogT0).toISOString(), ...info });
  } catch (err) {
    console.warn('[medlog] could not open:', err.message);
    medLogFile = null;
  }
}

function medLog(ev, data) {
  if (!medLogFile) return;
  const line = { t: +((Date.now() - medLogT0) / 1000).toFixed(3), ev, ...data };
  try { fs.appendFileSync(medLogFile, JSON.stringify(line) + '\n'); } catch { /* the sit matters more than the log */ }
}

function medLogClose(reason) {
  if (!medLogFile) return;
  medLog('end', { reason, held: +medHeldSeconds.toFixed(1), completed: medCompleted });
  medLogFile = null;
}

// What the renderer may log. Its events are data from an untrusted page as far
// as main is concerned, so they are cut down to a known name and a handful of
// short primitive fields before they touch the disk.
const MED_LOG_EVENTS = new Set(['notice', 'phase', 'control', 'light', 'tide', 'froth', 'retune', 'style']);
function cleanLogEvent(raw) {
  if (!raw || typeof raw !== 'object' || !MED_LOG_EVENTS.has(raw.ev)) return null;
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'ev' || k === 't' || n >= 12 || !/^[a-z]{1,16}$/i.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, 40);
    else continue;
    n++;
  }
  return { ev: raw.ev, data: out };
}

function endMeditation(reason = 'closed') {
  medLogClose(reason);
  // Settle first: on a genuine early abort this mints the merciful half of the
  // HELD time; after a full completion (already settled) the guard makes it a
  // no-op, so the door out is never a way to double-earn.
  settleCredits(false);
  releaseMedLock();
  if (medTimer) { clearTimeout(medTimer); medTimer = null; }
  if (medCloseTimer) { clearTimeout(medCloseTimer); medCloseTimer = null; }
  if (medWindow && !medWindow.isDestroyed()) medWindow.close();
  medWindow = null;
}

// The session is complete: enough steady time has been accumulated. Mint the
// full credit, tell the view to show its completion state, and close on a
// backstop if the view doesn't report back. Only fires once (medCredited guard
// inside settleCredits, plus the backstop timer is cleared here).
function completeMeditation() {
  if (medCredited) return;
  releaseMedLock(); // held time served — the door is open now
  if (medTimer) { clearTimeout(medTimer); medTimer = null; } // cancel the safety backstop
  const credited = settleCredits(true); // full session → full credits (credit mode only)
  medCompleted = true;
  medLog('complete', { held: +medHeldSeconds.toFixed(1), credited });
  if (medWindow && !medWindow.isDestroyed()) medWindow.webContents.send('meditation:complete', { credited });
  medCloseTimer = setTimeout(() => {
    if (medWindow && !medWindow.isDestroyed()) medWindow.close();
  }, 8000);
}

function openMeditation(minutes) {
  if (doorStage) return; // a door request holds the screen (the tray reaches here directly)
  if (medWindow && !medWindow.isDestroyed()) { medWindow.focus(); return; }
  medMinutes = minutes;
  medHeldSeconds = 0;
  medCredited = false;
  medCompleted = false;
  medLocked = true;
  medLogOpen({
    minutes,
    style: state.settings.meditationStyle,
    kasina: state.settings.kasinaOn,
    light: state.settings.backgroundMode,
    mode: state.settings.mode,
  });
  medWindow = createKiosk();
  medWindow.loadFile('ui/meditate.html');

  // Locked until the session is released (held time served, done, aborted).
  lockWindow(medWindow, () => medLocked);
  medWindow.on('closed', () => {
    medLogClose('closed'); // app quit or a crash; a normal end has already closed it
    medWindow = null;
    if (medTimer) { clearTimeout(medTimer); medTimer = null; }
    if (medCloseTimer) { clearTimeout(medCloseTimer); medCloseTimer = null; }
    medLocked = false;
  });

  // Completion is driven by HELD time reported from the view (see the
  // meditation:held handler → completeMeditation), so drifting pauses the
  // session instead of running the clock down. This timer is only a SAFETY
  // BACKSTOP: a session that never accumulates enough steady time must still
  // eventually release the kiosk rather than lock forever. Generous on purpose —
  // a normally-held session finishes via held time well before this. When it
  // fires it ends the session, minting whatever the held fraction earned.
  medTimer = setTimeout(() => endMeditation('backstop'), minutes * 60000 * 4);
}

// --- the door (hard lock's same-day way through) ----------------------------
//
// A craving under hard lock gets access, never edits. Asking to open the wall
// starts a request: a locked wait room where writing is the one thing allowed,
// then "still want in?", then the stare. Only after all three does every wall
// open, for openMinutes, at most opensPerDay times a day. Hard lock stays
// active the whole time (hardLockActive measures walledSet, not the open
// set), so the blocks are all still there when the opening ends.
//
// The request lapses on "not now", "no", no answer, the stare walked away
// from or left unfinished, the PC sleeping, or the app going down; the next
// one waits from zero. The room's lock is strong but always ends: main's
// timers alone carry it through wait -> answer window -> close, so a dead
// renderer holds the screen for waitMinutes + answerMinutes at most.

const waitRoomUp = () => doorStage === 'waiting' || doorStage === 'ripe';

// One line per door event, both doors. Best-effort like every other log here.
function doorLog(ev, data = {}) {
  try {
    fs.mkdirSync(DOOR_DIR, { recursive: true });
    fs.appendFileSync(path.join(DOOR_DIR, 'door-log.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), ev, ...data }) + '\n');
  } catch { /* the log must never block a door */ }
}

const fileStamp = (ms) => new Date(ms).toISOString().replace(/[:.]/g, '-');

// This request's note: a short header and whatever has been written. Rewritten
// whole on every save (the room sends its full text each time), so a power cut
// keeps everything up to the last autosave. Main names the file; nothing the
// renderer sends reaches the path. No writing, no note.
function writeDoorNote(outcome) {
  if (!doorText.trim()) return;
  try {
    fs.mkdirSync(DOOR_DIR, { recursive: true });
    if (!doorNoteFile) doorNoteFile = path.join(DOOR_DIR, `door-${fileStamp(doorStartedAt)}.md`);
    const waited = Math.round((Date.now() - doorStartedAt) / 60000);
    const header = `# Door request, ${new Date(doorStartedAt).toLocaleString()}\n\n` +
      `outcome: ${outcome} (after ${waited} min)\n\n---\n\n`;
    fs.writeFileSync(doorNoteFile, header + doorText.trimEnd() + '\n');
  } catch (err) {
    console.warn('[door] note write failed:', err.message);
  }
}

function clearDoorTimer() {
  if (doorTimer) { clearTimeout(doorTimer); doorTimer = null; }
}

// Ends the request wherever it stands. `outcome` goes into the note and the log.
function endDoor(outcome) {
  if (!doorStage) return;
  clearDoorTimer();
  const stage = doorStage;
  doorStage = null; // drops the room's lock before it closes
  writeDoorNote(outcome);
  doorLog('end', { outcome, stage, minutes: +((Date.now() - doorStartedAt) / 60000).toFixed(1) });
  if (waitWindow && !waitWindow.isDestroyed()) waitWindow.close();
  waitWindow = null;
  if (stage === 'staring' && gatePurpose === 'open') closeGate();
  doorText = '';
  doorNoteFile = null;
  broadcast();
}

function openWaitRoom() {
  doorStage = 'waiting';
  doorStartedAt = Date.now();
  doorText = '';
  doorNoteFile = null;
  doorLog('request', { waitMinutes: state.settings.waitMinutes });
  const win = createKiosk();
  waitWindow = win;
  win.loadFile('ui/wait.html');
  lockWindow(win, waitRoomUp);
  win.on('closed', () => {
    if (waitWindow === win) waitWindow = null;
    // closed by anything but endDoor/accept (the app quitting, a crash): the request lapses
    if (waitRoomUp()) endDoor('lapsed (wait room closed)');
  });
  win.webContents.on('render-process-gone', () => endDoor('lapsed (wait room crashed)'));
  doorTimer = setTimeout(doorRipe, state.settings.waitMinutes * 60000);
}

// The wait is served: ask. An unanswered question lapses rather than sitting
// on the screen to re-cue the craving whenever you walk back in.
function doorRipe() {
  doorTimer = null;
  if (doorStage !== 'waiting') return;
  doorStage = 'ripe';
  doorLog('ripe');
  if (waitWindow && !waitWindow.isDestroyed()) {
    waitWindow.webContents.send('door:ripe', { answerMinutes: DOOR.answerMinutes });
  }
  doorTimer = setTimeout(() => endDoor('no answer'), DOOR.answerMinutes * 60000);
  broadcast();
}

// Only the room itself may speak for the request.
const fromWaitRoom = (e) => waitWindow && !waitWindow.isDestroyed() && e.sender === waitWindow.webContents;
const cleanNote = (text) => String(text == null ? '' : text).slice(0, DOOR.maxNoteChars);

// --- ipc --------------------------------------------------------------------

function normalizeHost(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return '';
  let url;
  try {
    url = new URL(trimmed.includes('://') ? trimmed : 'https://' + trimmed);
  } catch {
    return '';
  }
  let h = url.hostname.toLowerCase();
  if (h.startsWith('www.')) h = h.slice(4);
  return h;
}

const clampNum = (v, min, max, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
};

const ok = () => ({ ok: true, state: payload() });
const refuse = (error) => ({ ok: false, error });

// Buy `minutes` of access to a blocked site with banked credits (credit mode).
// The AMOUNT is chosen — it defaults to the credit-mode setting and is what's
// both charged and granted (1 credit-second = 1 access-second). It deliberately
// never reads the timer-mode unlockMinutes, so credit mode can't inherit a
// per-site timer limit (buying 10 min always grants 10 min). Shared by the panel
// IPC and the companion /spend endpoint; returns { ok, error?, minutes? }.
async function spendCreditsCore(host, minutes) {
  if (state.settings.mode !== 'credit') return { ok: false, error: 'not in credit mode' };
  const site = state.sites.find((s) => s.host === host);
  if (!site) return { ok: false, error: 'unknown site' };
  if (site.enabled === false) return { ok: false, error: 'site is off' };
  if (state.unlocks[host] > Date.now()) return { ok: false, error: 'already open' };
  const mins = Math.round(clampNum(minutes, 1, 240, state.settings.creditSpendMinutes));
  const costSec = mins * 60;
  if (state.creditBalance < costSec) return { ok: false, error: 'not enough credits — meditate to earn' };
  state.creditBalance -= costSec;
  state.unlocks[host] = Date.now() + costSec * 1000;
  save();
  await reconcile();
  return { ok: true, minutes: mins };
}

function validSchedule(sch) {
  return sch && typeof sch.id === 'string' &&
    Array.isArray(sch.days) && sch.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) &&
    /^\d{2}:\d{2}$/.test(sch.start) && /^\d{2}:\d{2}$/.test(sch.end) &&
    (sch.sites === null || (Array.isArray(sch.sites) && sch.sites.every((s) => typeof s === 'string')));
}

function registerIpc() {
  ipcMain.handle('state:get', () => ok());

  ipcMain.handle('sites:add', async (_e, host) => {
    const h = normalizeHost(host);
    if (!h) return refuse('not a valid hostname');
    if (!state.sites.some((s) => s.host === h)) {
      // null overrides = inherit the global stare/unlock settings
      state.sites.push({ host: h, stareSeconds: null, unlockMinutes: null, enabled: true });
      save();
      await reconcile();
    }
    return ok();
  });

  ipcMain.handle('sites:remove', async (_e, host) => {
    if (hardLockActive()) return refuse('hard lock is active');
    state.sites = state.sites.filter((s) => s.host !== host);
    delete state.unlocks[host];
    save();
    await reconcile();
    return ok();
  });

  ipcMain.handle('sites:update', async (_e, host, patch) => {
    if (hardLockActive()) return refuse('hard lock is active');
    const site = state.sites.find((s) => s.host === host);
    if (!site) return refuse('unknown site');
    const p = patch || {};
    // off keeps the entry (host + overrides) but pulls it out of every blocked
    // set until switched back on; refused under hard lock same as removal
    if ('enabled' in p) site.enabled = p.enabled !== false;
    // null clears an override (back to inheriting the global); numbers are
    // clamped and rounded
    if ('stareSeconds' in p) {
      site.stareSeconds = p.stareSeconds === null ? null
        : Math.round(clampNum(p.stareSeconds, 5, 600, state.settings.requiredSeconds));
    }
    if ('unlockMinutes' in p) {
      site.unlockMinutes = p.unlockMinutes === null ? null
        : Math.round(clampNum(p.unlockMinutes, 1, 240, state.settings.unlockMinutes));
    }
    save();
    await reconcile();
    return ok();
  });

  // Held apps. Adding only tightens, so it stays allowed under hard lock;
  // removing is refused like a site's. The file comes from main's own picker,
  // never from the renderer, so a page can't name a path for The Wall to start.
  ipcMain.handle('apps:add', async () => {
    const opts = { title: 'Hold an app', properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }] };
    const r = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showOpenDialog(mainWindow, opts)
      : await dialog.showOpenDialog(opts);
    if (r.canceled || !r.filePaths.length) return ok();
    const entry = apps.appEntryFromPath(r.filePaths[0], { systemRoot: process.env.SystemRoot, wallDir: __dirname });
    if (entry.error) return refuse(entry.error);
    if (!state.apps.some((a) => a.exe === entry.exe)) {
      // the program's own name makes the best title pattern ("ADB AppControl",
      // where the file says ADBAppControl); the file name is the fallback
      const product = apps.normalizeTitle(apps.productName(entry.path));
      if (product) { entry.name = product; entry.title = product; }
      state.apps.push(entry);
      save();
      logBreadcrumb(`apps | held | ${entry.exe} | ${entry.path}`);
      await reconcile(); // sets its hook and closes it if it is running
    }
    return ok();
  });

  ipcMain.handle('apps:remove', async (_e, exe) => {
    if (hardLockActive()) return refuse('hard lock is active');
    state.apps = state.apps.filter((a) => a.exe !== exe);
    delete state.appUnlocks[exe];
    save();
    await reconcile(); // clears its hook
    return ok();
  });

  // The title pattern decides what else gets closed, so changing it could
  // loosen: refused under hard lock, except giving a pattern to an app that
  // has none (that only tightens). '' switches the title prong off.
  ipcMain.handle('apps:title', (_e, exe, title) => {
    const entry = state.apps.find((a) => a.exe === exe);
    if (!entry) return refuse('unknown app');
    const raw = String(title == null ? '' : title).trim();
    const t = raw === '' ? '' : apps.normalizeTitle(raw);
    if (t === null) return refuse('a window title is 2–60 characters, with no " or *');
    if (hardLockActive() && (entry.title !== '' || t === '')) return refuse('hard lock is active');
    entry.title = t;
    save();
    broadcast();
    scanTitles();
    return ok();
  });

  ipcMain.handle('apps:gate', (_e, exe) => {
    if (waitRoomUp()) return refuse('the wait room is open');
    if (!state.apps.some((a) => a.exe === exe)) return refuse('unknown app');
    if (!desiredBlockedApps(Date.now()).has(exe)) return refuse('it is open already');
    openGate(exe, 'app');
    return ok();
  });

  // Content filter. Its own channels rather than settings:set, which hard lock
  // refuses wholesale: tightening (adding a word, switching the adult check on)
  // must stay possible under hard lock, only loosening is refused. Nothing here
  // touches hosts — the browser companion enforces it — so broadcast, no
  // reconcile. A filter hit has no way through: no gate, no unlock.
  ipcMain.handle('keywords:add', (_e, word) => {
    const w = normalizeKeyword(word);
    if (!w) return refuse(`a keyword is ${KEYWORD.minLen}–${KEYWORD.maxLen} characters`);
    if (!state.keywords.includes(w)) {
      state.keywords.push(w);
      save();
      broadcast();
    }
    return ok();
  });

  ipcMain.handle('keywords:remove', (_e, word) => {
    if (hardLockActive()) return refuse('hard lock is active');
    state.keywords = state.keywords.filter((w) => w !== word);
    save();
    broadcast();
    return ok();
  });

  ipcMain.handle('filter:adult', (_e, on) => {
    if (!on && hardLockActive()) return refuse('hard lock is active');
    state.settings.adultFilter = !!on;
    save();
    broadcast();
    return ok();
  });

  // Start at login + relaunch if killed. Own channel for the same reason as
  // the filter: switching it on tightens and stays allowed under hard lock,
  // switching it off is refused. The tasks are written first and the setting
  // saved only if that worked, so the panel never claims an autostart that
  // isn't there.
  ipcMain.handle('autostart:set', async (_e, on) => {
    if (on) {
      const r = await autostart.registerAutostart(launchSpec());
      if (!r.ok) return refuse('could not create the startup task: ' + r.error);
    } else {
      if (hardLockActive()) return refuse('hard lock is active');
      const r = await autostart.unregisterAutostart();
      if (!r.ok) return refuse('could not remove the startup task: ' + r.error);
    }
    state.settings.autostart = !!on;
    logBreadcrumb(`autostart | ${on ? 'on' : 'off'}`);
    save();
    broadcast();
    return ok();
  });

  ipcMain.handle('schedules:set', async (_e, schedules) => {
    if (!Array.isArray(schedules) || !schedules.every(validSchedule)) {
      return refuse('invalid schedule');
    }
    if (hardLockActive()) {
      // while hard-locked, existing rules must survive untouched; adding is fine
      const kept = schedules.filter((n) =>
        state.schedules.some((o) => o.id === n.id && JSON.stringify(o) === JSON.stringify(n)));
      if (kept.length !== state.schedules.length) return refuse('hard lock is active');
    }
    state.schedules = schedules;
    save();
    await reconcile();
    return ok();
  });

  ipcMain.handle('settings:set', async (_e, partial) => {
    if (hardLockActive()) return refuse('hard lock is active');
    const p = partial || {};
    const s = state.settings;
    if ('requiredSeconds' in p) s.requiredSeconds = Math.round(clampNum(p.requiredSeconds, 5, 600, s.requiredSeconds));
    if ('unlockMinutes' in p) s.unlockMinutes = Math.round(clampNum(p.unlockMinutes, 1, 240, s.unlockMinutes));
    if ('sens' in p) s.sens = clampNum(p.sens, 0, 1, s.sens);
    if ('recover' in p) s.recover = clampNum(p.recover, 0, 60, s.recover);
    if ('softGrace' in p) s.softGrace = clampNum(p.softGrace, 0, 60, s.softGrace);
    if ('ready' in p) s.ready = clampNum(p.ready, 0, 10, s.ready);
    if ('shake' in p) s.shake = clampNum(p.shake, 0, 1, s.shake);
    if ('hard' in p) s.hard = !!p.hard;
    if ('hardLock' in p) s.hardLock = !!p.hardLock;
    if ('disarmSeconds' in p) s.disarmSeconds = Math.round(clampNum(p.disarmSeconds, 5, 600, s.disarmSeconds));
    // the doors' tunables — frozen under hard lock like everything else here
    for (const [key, [min, max]] of Object.entries(DOOR.range)) {
      if (key in p) s[key] = Math.round(clampNum(p[key], min, max, s[key]));
    }
    if ('meditationMinutes' in p) s.meditationMinutes = Math.round(clampNum(p.meditationMinutes, 1, 240, s.meditationMinutes));
    // Mode + credit tuning. Because this whole handler is refused under hard lock
    // (above), arming the lock pins you to your current mode and freezes the
    // rate/cap — exactly the "no switching while locked" rule.
    if ('mode' in p && ['classic', 'credit'].includes(p.mode)) s.mode = p.mode;
    if ('creditEarnRate' in p) s.creditEarnRate = clampNum(p.creditEarnRate, CREDIT.minRate, CREDIT.maxRate, s.creditEarnRate);
    if ('creditDailyCap' in p) s.creditDailyCap = Math.round(clampNum(p.creditDailyCap, 0, CREDIT.maxCap, s.creditDailyCap));
    if ('creditSpendMinutes' in p) s.creditSpendMinutes = Math.round(clampNum(p.creditSpendMinutes, 1, 240, s.creditSpendMinutes));
    if ('companionGraceSeconds' in p) s.companionGraceSeconds = Math.round(clampNum(p.companionGraceSeconds, 15, 600, s.companionGraceSeconds));
    if ('companionEnforcement' in p) s.companionEnforcement = !!p.companionEnforcement;
    // Anything unrecognised keeps the current mode — this arrives from the gate
    // and the meditation window as well as the panel.
    if ('backgroundMode' in p && ['auto', 'light', 'dark'].includes(p.backgroundMode)) {
      s.backgroundMode = p.backgroundMode;
    }
    save();
    await reconcile();
    return ok();
  });

  // A renderer can only open a site's gate. The doors' gates ('open',
  // 'settings') are opened by main itself, once their preconditions hold.
  ipcMain.handle('gate:open', (_e, site) => {
    if (waitRoomUp()) return refuse('the wait room is open');
    openGate(site, 'unlock');
    return ok();
  });

  ipcMain.handle('gate:config', () => {
    if (!gateWindow || gateWindow.isDestroyed() || gatePurpose === null) {
      return refuse('no gate open');
    }
    const s = state.settings;
    // the doors and the phone window all use the long door stare
    const door = gatePurpose === 'open' || gatePurpose === 'settings' || gatePurpose === 'phone';
    const held = gatePurpose === 'app' ? state.apps.find((a) => a.exe === gateSite) : null;
    return {
      ok: true,
      config: {
        purpose: gatePurpose,
        site: gateSite,
        label: held ? held.name : gateSite, // what the gate says it opens
        // an app has no per-entry override: effectiveFor() finds no site and
        // gives the global stare length
        requiredSeconds: door ? s.disarmSeconds : effectiveFor(gateSite).stareSeconds,
        openMinutes: s.openMinutes,
        phoneMinutes: s.phoneMinutes,
        settingsMinutes: DOOR.settingsMinutes,
        sens: s.sens,
        recover: s.recover,
        softGrace: s.softGrace,
        ready: s.ready,
        shake: s.shake,
        hard: s.hard,
        backgroundMode: s.backgroundMode,
      },
    };
  });

  ipcMain.handle('gate:success', async (_e, site) => {
    if (gatePurpose === 'app') {
      const held = site === gateSite && state.apps.find((a) => a.exe === site);
      if (!held) return refuse('no gate open for that app');
      state.appUnlocks[site] = Date.now() + state.settings.unlockMinutes * 60000;
      save();
      await reconcile(); // lifts the hook, or the launch below would land back here
      const err = launchApp(held);
      if (err) return refuse(err);
      closeGate();
      return ok();
    }
    if (gatePurpose !== 'unlock' || site !== gateSite) return refuse('no gate open for that site');
    state.unlocks[site] = Date.now() + effectiveFor(site).unlockMinutes * 60000;
    save();
    await reconcile();
    closeGate();
    shell.openExternal('https://' + site);
    return ok();
  });

  // A door's stare is complete. Which door depends on the gate's purpose, and
  // each re-checks its own precondition here: the gate page is a renderer, and
  // its say-so alone opens nothing. Neither door touches settings.hardLock.
  ipcMain.handle('gate:door', async (e) => {
    if (!gateWindow || gateWindow.isDestroyed() || e.sender !== gateWindow.webContents) {
      return refuse('no gate open');
    }
    const now = Date.now();
    if (gatePurpose === 'phone') {
      // re-checked here: the gate page is a renderer, and its say-so alone opens nothing
      if (!phonePaired()) return refuse('no phone is paired');
      if (state.phoneUntil > now) return refuse('the window is already open');
      if (phoneLimitReached()) return refuse("today's window is used");
      const today = localDayKey();
      if (state.phoneDay !== today) { state.phoneDay = today; state.phonesToday = 0; }
      state.phonesToday += 1;
      state.phoneUntil = now + state.settings.phoneMinutes * 60000;
      save();
      doorLog('phone-opened', { until: new Date(state.phoneUntil).toISOString() });
      await reconcile(); // arms the timer for the window's end and syncs the phone
      closeGate();
      return ok();
    }
    if (gatePurpose === 'open') {
      if (doorStage !== 'staring') return refuse('no request is waiting on this stare');
      const today = localDayKey();
      if (state.openDay !== today) { state.openDay = today; state.opensToday = 0; }
      state.opensToday += 1;
      state.openUntil = now + state.settings.openMinutes * 60000;
      save();
      doorLog('opened', { until: new Date(state.openUntil).toISOString() });
      endDoor('opened'); // also closes this gate
      await reconcile();
      return ok();
    }
    if (gatePurpose === 'settings') {
      if (disarmStage(state.disarmRequest, now) !== 'ready') return refuse('settings access is not ready');
      state.disarmRequest = null;
      state.settingsUntil = now + DOOR.settingsMinutes * 60000;
      save();
      doorLog('settings-opened', { until: new Date(state.settingsUntil).toISOString() });
      await reconcile();
      closeGate();
      return ok();
    }
    return refuse('this gate opens no door');
  });

  // --- the door ---
  ipcMain.handle('door:begin', () => {
    if (!hardLockActive()) return refuse('hard lock is not holding anything — there is nothing to open');
    if (state.openUntil > Date.now()) return refuse('the wall is already open');
    if (doorStage) return refuse('a request is already running');
    if (opensLeftToday() <= 0) return refuse("today's opening is used");
    if (gateWindow && !gateWindow.isDestroyed()) return refuse('a gate is open');
    if (medWindow && !medWindow.isDestroyed()) return refuse('a meditation session is running');
    openWaitRoom();
    broadcast();
    return ok();
  });

  // The room's own config; also how a reloaded room finds its place again.
  ipcMain.handle('door:config', (e) => {
    if (!waitRoomUp() || !fromWaitRoom(e)) return refuse('no wait room');
    const s = state.settings;
    const ripeAt = doorStartedAt + s.waitMinutes * 60000;
    return {
      ok: true,
      config: {
        stage: doorStage,
        text: doorText,
        ripeAt,
        answerBy: ripeAt + DOOR.answerMinutes * 60000,
        waitMinutes: s.waitMinutes,
        stareSeconds: s.disarmSeconds,
        openMinutes: s.openMinutes,
        backgroundMode: s.backgroundMode,
      },
    };
  });

  // Autosave from the room: its whole text, every time.
  ipcMain.handle('door:write', (e, text) => {
    if (!waitRoomUp() || !fromWaitRoom(e)) return refuse('no wait room');
    doorText = cleanNote(text);
    writeDoorNote(doorStage === 'ripe' ? 'deciding' : 'still waiting');
    return { ok: true };
  });

  // "not now" while waiting, "no" once asked: either way the request ends.
  ipcMain.handle('door:decline', (e, text) => {
    if (!waitRoomUp() || !fromWaitRoom(e)) return refuse('no wait room');
    doorText = cleanNote(text);
    endDoor(doorStage === 'ripe' ? 'no' : 'not now');
    return { ok: true };
  });

  // "yes": the room closes and the stare begins. It has to happen now, not
  // whenever: the stare's own length plus the answer window, then it lapses.
  ipcMain.handle('door:accept', (e, text) => {
    if (doorStage !== 'ripe' || !fromWaitRoom(e)) return refuse('the wait is not over');
    doorText = cleanNote(text);
    clearDoorTimer();
    doorStage = 'staring'; // unlocks the room, so the close below goes through
    writeDoorNote('went to the stare');
    doorLog('stare');
    waitWindow.close();
    openGate('', 'open');
    doorTimer = setTimeout(() => endDoor('stare not finished in time'),
      state.settings.disarmSeconds * 1000 + DOOR.answerMinutes * 60000);
    broadcast();
    return { ok: true };
  });

  // Ending an opening early only tightens, so it is always allowed.
  ipcMain.handle('door:closeNow', async () => {
    if (!(state.openUntil > Date.now())) return refuse('the wall is not open');
    state.openUntil = 0;
    save();
    doorLog('closed', { reason: 'closed early' });
    await reconcile();
    return ok();
  });

  // --- the phone (phone.js): the Play Store comes back only after a stare ---

  // Pairing only tightens (the store goes off the phone at once), so it is
  // allowed anytime; unpairing is refused under hard lock. The adb.exe comes
  // from a likely place or from main's own file picker — never from the renderer.
  ipcMain.handle('phone:pair', async () => {
    if (phonePaired()) return refuse('a phone is paired already');
    let src = findAdbForPairing();
    if (!src) {
      const opts = { title: 'Find adb.exe (from Android platform-tools)', properties: ['openFile'], filters: [{ name: 'adb', extensions: ['exe'] }] };
      const r = mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, opts)
        : await dialog.showOpenDialog(opts);
      if (r.canceled || !r.filePaths.length) return ok();
      src = r.filePaths[0];
    }
    let copy;
    try {
      copy = phone.ensureAdbCopy(src, phoneToolsDir());
    } catch (err) {
      return refuse(err.message);
    }
    const devices = await phone.createAdb(copy).devices();
    const ready = devices.filter((d) => d.state === 'device');
    if (!ready.length) {
      return refuse(devices.some((d) => d.state === 'unauthorized')
        ? 'the phone is asking to allow USB debugging — accept it on the phone, then pair again'
        : 'no phone found — plug it in with USB debugging on');
    }
    if (ready.length > 1) return refuse('more than one device is plugged in — leave only the phone');
    const dev = ready[0];
    const label = dev.model || dev.serial;
    const ask = {
      type: 'warning', buttons: ['Pair and remove the Play Store', 'Cancel'], defaultId: 1, cancelId: 1,
      title: 'Pair the phone',
      message: `Pair ${label}?`,
      detail: 'The Play Store is taken off the phone now. It comes back only for ' + state.settings.phoneMinutes +
        ' min after a stare. Apps that need the store (a bank app, say) stop working in between.',
    };
    const choice = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showMessageBox(mainWindow, ask)
      : await dialog.showMessageBox(ask);
    if (choice.response !== 0) return ok();
    state.phone = normalizePhone({ serial: dev.serial, adb: src, model: dev.model });
    state.phoneUntil = 0;
    save();
    logBreadcrumb(`phone | paired | ${dev.serial} ${dev.model}`);
    await reconcile(); // takes the store off now
    return ok();
  });

  ipcMain.handle('phone:unpair', async () => {
    if (hardLockActive()) return refuse('hard lock is active');
    if (!phonePaired()) return refuse('no phone is paired');
    state.phone = normalizePhone(null);
    state.phoneUntil = 0;
    save();
    logBreadcrumb('phone | unpaired');
    await reconcile();
    return ok();
  });

  // Just the stare, no wait room: main opens the gate itself, once these hold.
  ipcMain.handle('phone:begin', () => {
    if (!phonePaired()) return refuse('pair a phone first');
    if (state.phoneUntil > Date.now()) return refuse('the window is already open');
    if (doorStage) return refuse('a door request is running');
    if (phoneLimitReached()) return refuse("today's window is used");
    if (gateWindow && !gateWindow.isDestroyed()) return refuse('a gate is open');
    if (medWindow && !medWindow.isDestroyed()) return refuse('a meditation session is running');
    openGate('', 'phone');
    return ok();
  });

  // Ending a window early only tightens, so it is always allowed.
  ipcMain.handle('phone:closeNow', async () => {
    if (!(state.phoneUntil > Date.now())) return refuse('the window is not open');
    state.phoneUntil = 0;
    save();
    doorLog('phone-closed', { reason: 'closed early' });
    await reconcile(); // takes the store off the phone
    return ok();
  });

  // --- the phone app (../wall-phone): it enforces on the phone by itself ---

  // Installing only tightens, so it's allowed anytime. Enabling accessibility and
  // the grants are settings on the user's phone, so main asks first, once; after
  // that, syncs keep the app installed and repaired while it's plugged in.
  ipcMain.handle('phone:installApp', async () => {
    if (!phonePaired()) return refuse('pair a phone first');
    if (state.phone.companion) return refuse('the phone app is already set up');
    if (!bundledPhoneApp()) return refuse("this copy of the Wall doesn't carry the phone app");
    const ask = {
      type: 'warning', buttons: ['Install and set up', 'Cancel'], defaultId: 1, cancelId: 1,
      title: 'Install the phone app',
      message: `Install The Wall on ${state.phone.model || state.phone.serial}?`,
      detail: 'Over USB, this installs the app and turns on its accessibility service, which sees which app is open and reads browser address bars. ' +
        'It also lets the app turn that service back on by itself, open over other apps, and refuse to be uninstalled (device admin, not device owner). ' +
        'The app has no internet permission. Nothing is held until you tap START HOLDING on the phone.',
    };
    const choice = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showMessageBox(mainWindow, ask)
      : await dialog.showMessageBox(ask);
    if (choice.response !== 0) return ok();
    state.phone.companion = true;
    save();
    logBreadcrumb('phone | app asked for');
    phoneSync().catch((err) => console.error('phone sync failed:', err));
    return ok();
  });

  // Swaps one lock for another, so hard lock doesn't refuse it, but it needs the
  // app's own word, now, that it's holding the store. Falls back by itself if that stops.
  ipcMain.handle('phone:useApp', async () => {
    if (!phonePaired()) return refuse('pair a phone first');
    if (phoneStatus.app.stage !== 'holding') return refuse('the phone app has to be plugged in and holding first: tap START HOLDING on the phone');
    const adb = phoneAdb();
    const pulled = await adb.pull(state.phone.serial);
    if (!phone.appHoldsStore({ storeMode: 'companion', pulled })) return refuse("the phone app isn't holding the Play Store right now");
    state.phone.storeMode = 'companion';
    appBadSyncs = 0;
    save();
    logBreadcrumb('phone | the app holds the store now');
    await reconcile(); // puts the store back, held
    return ok();
  });

  // Back to uninstalling the store over USB. Only tightens, so always allowed.
  ipcMain.handle('phone:useRemoval', async () => {
    if (!phonePaired()) return refuse('pair a phone first');
    state.phone.storeMode = 'remove';
    save();
    logBreadcrumb('phone | the store goes off the phone again');
    await reconcile();
    return ok();
  });

  // --- settings access (a day's notice, then a stare, then a short window) ---
  ipcMain.handle('disarm:request', async (_e, reason) => {
    if (!hardLockActive()) return refuse('hard lock is not holding anything — settings are already open');
    if (state.disarmRequest) return refuse('a request is already pending');
    const text = cleanNote(reason).trim();
    if (!text) return refuse('write why the settings need to change');
    const now = Date.now();
    const ripeAt = now + state.settings.disarmDelayHours * 3600000;
    state.disarmRequest = { requestedAt: now, ripeAt, expiresAt: ripeAt + DOOR.confirmMinutes * 60000 };
    save();
    try {
      fs.mkdirSync(DOOR_DIR, { recursive: true });
      fs.writeFileSync(path.join(DOOR_DIR, `settings-${fileStamp(now)}.md`),
        `# Settings access request, ${new Date(now).toLocaleString()}\n\n` +
        `ready ${new Date(ripeAt).toLocaleString()}, for ${DOOR.confirmMinutes} min\n\n---\n\n${text}\n`);
    } catch (err) {
      console.warn('[door] settings note write failed:', err.message);
    }
    doorLog('settings-request', { ripeAt: new Date(ripeAt).toISOString() });
    await reconcile(); // arms the precise timer for ripening and expiry
    return ok();
  });

  // Withdrawing a request only tightens, so it is always allowed.
  ipcMain.handle('disarm:cancel', () => {
    if (!state.disarmRequest) return refuse('no request is pending');
    state.disarmRequest = null;
    save();
    doorLog('settings-cancel');
    broadcast();
    return ok();
  });

  ipcMain.handle('disarm:confirm', () => {
    if (disarmStage(state.disarmRequest, Date.now()) !== 'ready') return refuse('settings access is not ready');
    if (doorStage) return refuse('a door request is running');
    if (medWindow && !medWindow.isDestroyed()) return refuse('a meditation session is running');
    if (gateWindow && !gateWindow.isDestroyed()) return refuse('a gate is open');
    openGate('', 'settings');
    return ok();
  });

  ipcMain.handle('gate:close', () => {
    closeGate();
    return ok();
  });

  // Spend banked credits to unlock a site — credit mode's door, the analogue of
  // gate:success. Cost = access window = the site's effective unlockMinutes
  // (1 credit = 1 access-minute). Deliberately NOT refused under hard lock: like
  // staring your way through, spending is the sanctioned way past a live block.
  ipcMain.handle('credit:spend', async (_e, host, minutes) => {
    const r = await spendCreditsCore(host, minutes);
    if (!r.ok) return refuse(r.error);
    shell.openExternal('https://' + host); // panel spend also opens the site
    return ok();
  });

  // --- meditation ---
  // A session is a self-discipline timer, not a block, so it is allowed even
  // under hard lock. The requested length is clamped and remembered as the new
  // default so the control panel and tray quick-start stay in step.
  ipcMain.handle('meditation:start', (_e, minutes) => {
    if (doorStage) return refuse('a door request is running');
    const m = Math.round(clampNum(minutes, 1, 240, state.settings.meditationMinutes));
    state.settings.meditationMinutes = m;
    save();
    openMeditation(m);
    broadcast();
    return ok();
  });

  ipcMain.handle('meditation:config', () => {
    if (!medWindow || medWindow.isDestroyed()) return refuse('no meditation session');
    const s = state.settings;
    return {
      ok: true,
      config: {
        minutes: medMinutes,
        sens: s.sens,
        recover: s.recover,
        softGrace: s.softGrace,
        ready: s.ready,
        shake: s.shake,
        backgroundMode: s.backgroundMode,
        kasinaOn: s.kasinaOn,
        kasinaSize: s.kasinaSize,
        kasinaColor: s.kasinaColor,
        meditationStyle: s.meditationStyle,
        recordSessions: s.recordSessions,
      },
    };
  });

  // What fills the meditation screen. Its own channel, like the kasina: it is
  // cosmetics on the meditation view, easing nothing, so it must not be
  // caught by the hard-lock refusal on settings:set.
  ipcMain.handle('meditation:style', (_e, style) => {
    state.settings.meditationStyle = normalizeStyle(style, state.settings.meditationStyle);
    save();
    broadcast();
    return ok();
  });

  // The kasina disc has its own channel rather than riding settings:set,
  // because settings:set is refused wholesale under hard lock and this is
  // cosmetics on the meditation view — it eases nothing and touches no host,
  // exactly like meditation:start. It is written from two places (the panel
  // before a session, the meditation view during one), so it broadcasts.
  ipcMain.handle('meditation:kasina', (_e, patch) => {
    Object.assign(state.settings, normalizeKasina(patch, state.settings));
    save();
    broadcast();
    return ok();
  });

  // Whether to save a local webcam recording of each session. Its own channel
  // for the same reason meditation:kasina has one: it's cosmetics on the
  // meditation feature, not an easing of the block, so it stays available
  // under hard lock along with the rest of the MEDITATION card.
  ipcMain.handle('meditation:setRecord', (_e, on) => {
    state.settings.recordSessions = !!on;
    save();
    broadcast();
    return ok();
  });

  // The view reports its accumulated STEADY seconds (it owns the detection, so it
  // owns the measurement). Main stays the completion authority: once enough held
  // time is in, the session completes — drift never advances this, so drifting
  // pauses the session. Fire-and-forget from the view's tick; cheap and frequent.
  ipcMain.handle('meditation:held', (_e, heldSeconds) => {
    if (!medWindow || medWindow.isDestroyed()) return refuse('no meditation session');
    const h = Number(heldSeconds);
    if (Number.isFinite(h) && h >= 0) medHeldSeconds = h;
    if (!medCredited && medHeldSeconds >= medMinutes * 60) completeMeditation();
    return ok();
  });

  // Renderer finished its completion fade — close now instead of waiting for
  // the backstop.
  ipcMain.handle('meditation:done', () => { endMeditation('done'); return ok(); });

  // Hidden emergency exit (Esc x5) — for a dead webcam or real panic. Ends the
  // session immediately regardless of remaining time.
  ipcMain.handle('meditation:abort', () => { endMeditation('abort'); return ok(); });

  // Saves a finished session's webcam footage (opt-in, settings.recordSessions;
  // see the MediaRecorder in ui/meditate.js). The renderer has no filesystem
  // access under contextIsolation, so the raw bytes cross the bridge and main
  // does the write — the filename is generated here, never taken from the
  // renderer, so there is nothing to path-traverse with.
  ipcMain.handle('meditation:saveRecording', (_e, buffer) => {
    if (!buffer || !buffer.byteLength) return refuse('empty recording');
    try {
      fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.writeFileSync(path.join(RECORDINGS_DIR, `session-${stamp}.webm`), Buffer.from(buffer));
      return ok();
    } catch (err) {
      return refuse(`save failed: ${err.message}`);
    }
  });

  // One event from the meditation view for the session log. Fire-and-forget
  // (send, not invoke): the view logs from its key handler and its detection
  // loop, and neither should wait on a disk write. Only the session's own
  // window may log to it.
  ipcMain.on('meditation:event', (e, raw) => {
    if (!medWindow || medWindow.isDestroyed() || e.sender !== medWindow.webContents) return;
    const clean = cleanLogEvent(raw);
    if (clean) medLog(clean.ev, clean.data);
  });

  ipcMain.handle('meditation:openLogs', () => {
    fs.mkdirSync(SESSION_LOG_DIR, { recursive: true });
    shell.openPath(SESSION_LOG_DIR);
    return ok();
  });

  // Opens the recordings folder in the OS file browser, from the control panel.
  ipcMain.handle('meditation:openRecordings', () => {
    fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
    shell.openPath(RECORDINGS_DIR);
    return ok();
  });
}

// --- lifecycle --------------------------------------------------------------

// Diagnostic: `electron . --print-state` reports where state is read from and
// what it contains, then exits. Runs before the single-instance lock so it
// works while another instance is running. Add --no-admin to skip elevation.
if (process.argv.includes('--print-state')) {
  const loaded = loadState(STATE_DIR);
  console.log(JSON.stringify({
    stateDir: STATE_DIR,
    legacyUserData: app.getPath('userData'),
    elevated: isElevated(),
    name: app.getName(),
    sites: loaded.sites,
    hardLock: loaded.settings.hardLock,
    loadError: loadState.lastError,
  }, null, 2));
  app.exit(0);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // A login/watchdog launch finding us already up is routine — every few
  // minutes — and must not pop the window. Only a hand launch shows it.
  app.on('second-instance', (_e, argv) => {
    if (!argv.includes(autostart.AUTOSTART_FLAG)) showMain();
  });

  // Every Wall window shows only its own local pages and runs elevated, so none
  // may navigate away or open a new window. Sites open in the user's browser,
  // through shell.openExternal, never inside the Wall.
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-navigate', (ev, url) => {
      if (!url.startsWith('file://')) ev.preventDefault();
    });
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  app.whenReady().then(async () => {
    // --no-admin: dev-only escape hatch — UI works, hosts writes will fail
    if (!process.argv.includes('--no-admin') && !isElevated()) {
      relaunchElevated();
      quitting = true;
      app.quit();
      return;
    }

    // State lives in the APP directory, not userData. On this machine the
    // elevated instance gets a virtualized view of %APPDATA% — same path
    // string, different physical folder — so a userData state.json written by
    // the normal user reads back as ENOENT after elevation, which looked like a
    // factory reset and made the reconciler tear the wall down. The app dir is
    // demonstrably shared by both (last-run.log written elevated is readable
    // normally), so it is the only trustworthy home for this file.
    const userDataDir = STATE_DIR;
    if (app.isPackaged && isElevated()) {
      const locked = statedir.secureStateDir(STATE_DIR);
      logBreadcrumb(`statedir | ${locked.steps.concat(locked.errors).join(' | ') || 'nothing to do'}`);
    }
    migrateLegacyState();
    state = loadState(userDataDir);
    stateLoadFailed = loadState.lastError !== null && fs.existsSync(path.join(STATE_DIR, 'state.json'));
    // Startup breadcrumb in the APP directory (not userData): if the app ever
    // resolves an unexpected profile/userData again, this is readable no matter
    // which account it elevated into.
    try {
      require('node:fs').appendFileSync(
        path.join(STATE_DIR, 'last-run.log'),
        `${new Date().toISOString()} | userData=${userDataDir} | sites=${state.sites.length}` +
        ` | hardLock=${state.settings.hardLock} | loadError=${loadState.lastError || 'none'}` +
        ` | exists=${require('node:fs').existsSync(path.join(userDataDir, 'state.json'))}\n`
      );
    } catch { /* diagnostics must never block startup */ }
    registerIpc();
    companion = startCompanionServer({
      getPayload: () => payload(),
      openGate,
      // a held app was launched; app-gate.ps1 asks for its stare
      openAppGate,
      // credit mode: the block page buys access instead of opening the stare gate
      spendCredits: (host, minutes) => spendCreditsCore(host, minutes),
      // companion.js calls this on every extension heartbeat; lastHeartbeatMs
      // stays 0 until the first one arrives ("never seen")
      onHeartbeat: () => { lastHeartbeatMs = Date.now(); },
    });

    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
      cb(permission === 'media'); // the gate needs the webcam, nothing else
    });

    // The PC going to sleep counts as being gone: a door request lapses.
    powerMonitor.on('suspend', () => endDoor('lapsed (pc slept)'));

    const trayIcon = nativeImage.createFromPath(path.join(__dirname, 'icons', 'tray.png'));
    tray = new Tray(trayIcon);
    tray.setToolTip('The Wall');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open The Wall', click: showMain },
      { label: 'Begin meditation', click: () => openMeditation(state.settings.meditationMinutes) },
      { type: 'separator' },
      // Quitting does NOT unblock anything: the hosts entries persist until
      // the app runs again and an unlock is earned. That is by design.
      // Refused under hard lock (see requestQuit).
      { label: 'Quit', click: requestQuit },
    ]));
    tray.on('double-click', showMain);

    createMainWindow({ show: !process.argv.includes(autostart.AUTOSTART_FLAG) });
    await reconcile();
    setInterval(reconcile, 30000);
    setInterval(scanTitles, TITLE_SCAN_MS);
    // the phone shows up (or goes) between reconciles: look often, and act only on a difference
    setInterval(() => phoneSync().catch((err) => console.error('phone sync failed:', err)), PHONE_TICK_MS);
    ensureAutostart('startup');
    setInterval(() => ensureAutostart('check'), autostart.WATCHDOG_MINUTES * 60000);
  });

  app.on('before-quit', () => { quitting = true; });
  // tray app: stay alive when all windows are closed/hidden
  app.on('window-all-closed', () => {});
}
