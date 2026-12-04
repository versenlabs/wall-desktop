'use strict';

// The phone, from this side of the cable. Two things live here: Layer 1, where the
// Play Store is kept OFF the paired phone except in a window a stare has earned, and
// the link to the phone app (../wall-phone), which enforces on the phone by itself
// and, once it reports it's holding the store, lets the store stay (see appHoldsStore).
//
// The mechanism is Android's own per-user uninstall. A system app removed with
// `pm uninstall --user 0` stays in the phone's system image, so
// `cmd package install-existing --user 0` brings it back, and nothing on the
// phone itself can do that: Settings never lists a package that is uninstalled
// for the user. The way back is adb, and adb is on this PC, behind the Wall.
//
// Desired state is recomputed from state.json every tick (like the hosts file):
// window open → the store should be there, otherwise it should not. So a window
// that ends while the phone is unplugged is not forgotten — the removal happens
// the next time the phone shows up while the Wall is running.
//
// Known gap, by design: if the phone is unplugged while a window is open, the
// store stays until the phone is next plugged in. That is Layer 1's limit; only
// something running on the phone could close it.

const path = require('node:path');
const fs = require('node:fs');
const { execFile, spawnSync } = require('node:child_process');

// What is kept off the phone. One package for now; the planner and the adb
// wrapper take the name as an argument, so a list is a small step.
const PLAY_STORE = 'com.android.vending';

const SERIAL_RE = /^[A-Za-z0-9._:-]{3,64}$/;
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

// The Wall runs its OWN copy of adb, under another name, from its protected
// folder. Two reasons: the Wall is elevated, and running an exe the user can
// swap from an elevated process is a way up; and the user can hold `adb.exe`
// in the APPS card (closing the "run adb directly" gap) without holding the
// Wall out too, since the hook goes by file name.
const COPY_NAME = 'wall-adb.exe';
const SIBLINGS = ['AdbWinApi.dll', 'AdbWinUsbApi.dll'];

// `adb devices -l` → [{ serial, state, model }]. The daemon's "* daemon started"
// lines and the header are skipped; the state is the second column.
function parseDevices(stdout) {
  const out = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('*') || /^list of devices/i.test(line)) continue;
    const m = line.match(/^(\S+)\s+(\S+)(.*)$/);
    if (!m || !SERIAL_RE.test(m[1])) continue;
    const model = (m[3].match(/\bmodel:(\S+)/) || [])[1] || '';
    out.push({ serial: m[1], state: m[2], model });
  }
  return out;
}

// `pm path <pkg>` prints one "package:" line per APK of an installed package,
// and nothing at all when it is uninstalled for the user.
const parsePresent = (stdout) => /^package:/m.test(String(stdout || ''));

const parseInstallExisting = (stdout) => /installed for user/i.test(String(stdout || ''));
const parseUninstall = (stdout) => /^\s*Success\s*$/m.test(String(stdout || ''));

// Pure: what to do to the phone right now, or null.
//   windowOpen — a window is running; device — the paired phone's entry from
//   `adb devices` (or null); present — whether the store is installed (null =
//   unknown); keepStore — the phone app is holding the store, so it may stay.
//   Nothing is touched unless the phone is reachable and authorized.
function planPhone({ windowOpen, device, present, keepStore }) {
  if (!device || device.state !== 'device' || present == null) return null;
  const want = windowOpen || !!keepStore;
  if (want && !present) return 'restore';
  if (!want && present) return 'remove';
  return null;
}

// One word for the panel, from what the last sync saw.
function describePhone({ paired, device, present, windowOpen, keepStore }) {
  if (!paired) return 'unpaired';
  if (!device) return 'away';
  if (device.state === 'unauthorized') return 'unauthorized';
  if (device.state !== 'device') return 'offline';
  if (present == null) return 'unknown';
  if (keepStore && !windowOpen) return present ? 'app-holds' : 'opening';
  if (windowOpen) return present ? 'open' : 'opening';
  return present ? 'closing' : 'held';
}

// --- the phone app (../wall-phone) ---------------------------------------------
// It enforces on the phone by itself. Over USB, the Wall installs and repairs it,
// sends it the walled sites and hard lock, and keeps a backup of what it holds.
const APP_PACKAGE = 'app.versenlab.thewall.phone';
const APP_ADMIN = `${APP_PACKAGE}/.AdminReceiver`;
const APP_SERVICE = `${APP_PACKAGE}/${APP_PACKAGE}.WallService`;
const SYNC_URI = `content://${APP_PACKAGE}.sync`;

// `content call` prints `Result: Bundle[{json=<base64>}]`.
function parseSyncReply(stdout) {
  const m = /json=([A-Za-z0-9+/=]+)/.exec(String(stdout || ''));
  if (!m) return null;
  try {
    const o = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
    return o && typeof o === 'object' ? o : null;
  } catch {
    return null;
  }
}

// Pure: what the app needs next. `wanted` = the user asked for the app; `installed`
// = it's on the phone; `pulled` = what it just reported (null = no answer).
function planCompanion({ wanted, installed, pulled, bundledVersion }) {
  if (!wanted || !bundledVersion) return null;
  if (!installed) return 'install';
  if (pulled && Number(pulled.version) < bundledVersion) return 'install';
  if (!pulled || !pulled.health || pulled.health.ok !== true) return 'repair';
  return null;
}

// The only thing that lets the store stay on the phone outside a window: the user
// chose it, and the app says right now that it's running and holding the store.
function appHoldsStore({ storeMode, pulled }) {
  return storeMode === 'companion' && !!pulled && pulled.armed === true && pulled.storeHeld === true &&
    !!pulled.health && pulled.health.ok === true;
}

// The grace around that rule. An update restarts the app's service, and seconds of
// silence aren't a breach; a few syncs in a row (10 s apart) are, and the store goes
// back to being removed. Fail closed.
const APP_BAD_SYNCS_ALLOWED = 2;
function keepStoreAfter({ storeMode, pulled, badSyncs }) {
  const holding = appHoldsStore({ storeMode, pulled });
  const bad = holding ? 0 : (Number(badSyncs) || 0) + 1;
  return { keepStore: storeMode === 'companion' && (holding || bad <= APP_BAD_SYNCS_ALLOWED), badSyncs: bad };
}

// What the PC sends. Sites only (with their own times); windows and unlocks never
// cross. Hard lock goes one way: true turns the phone's on, false does nothing
// there. A backup goes only to an install reporting it has nothing.
function makePush({ sites, hardLock, backup, pulled }) {
  const push = {
    pcSites: (Array.isArray(sites) ? sites : [])
      .filter((s) => s && s.host && s.enabled !== false)
      .map((s) => ({ host: s.host, stareSeconds: s.stareSeconds || null, unlockMinutes: s.unlockMinutes || null })),
    hardLock: hardLock === true,
  };
  if (backup && pulled && pulled.fresh === true) push.backup = backup;
  return push;
}

// What the panel shows of the app, from one pull. No pull means don't change the
// words on a phone that's simply away; the caller decides that.
function describeApp({ wanted, installed, pulled, bundledVersion }) {
  if (!wanted) return { stage: bundledVersion ? 'none' : 'noapk' };
  if (!installed) return { stage: 'missing' };
  if (!pulled) return { stage: 'silent' };
  const out = {
    version: Number(pulled.version) || 0,
    holds: pulled.backup && Array.isArray(pulled.backup.holds) ? pulled.backup.holds.map((h) => String(h.label || h.pkg)).slice(0, 50) : [],
    locked: pulled.hardLockActive === true,
  };
  if (!pulled.health || pulled.health.ok !== true) return { ...out, stage: 'broken' };
  if (!pulled.armed) return { ...out, stage: 'unarmed' };
  return { ...out, stage: 'holding' };
}

// Where an adb.exe might be, best guess first. `heldDirs` are the folders of
// held apps (ADB AppControl sits beside its own tools). Pure: the caller
// checks which of these exist.
function adbCandidates({ env = {}, heldDirs = [] } = {}) {
  const out = [];
  const add = (dir) => { if (dir) out.push(path.join(dir, 'platform-tools', 'adb.exe')); };
  add(env.ANDROID_SDK_ROOT);
  add(env.ANDROID_HOME);
  add(env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Android', 'Sdk'));
  for (const d of heldDirs) {
    out.push(path.join(d, 'adb.exe'), path.join(d, 'adb', 'adb.exe'), path.join(d, 'platform-tools', 'adb.exe'));
  }
  return out;
}

// Whether a file carries a valid Authenticode signature from Google LLC, the
// publisher of platform-tools. Run on the COPY, inside the locked folder, so
// nothing can swap the file between the check and its use.
function googleSigned(file) {
  const quoted = "'" + String(file).replace(/'/g, "''") + "'";
  const ps = `$s = Get-AuthenticodeSignature -LiteralPath ${quoted}; ` +
    `if ($s.Status -eq 'Valid' -and $s.SignerCertificate.Subject -like 'CN=Google LLC,*') { 'ok' } else { 'no' }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { encoding: 'utf8', windowsHide: true });
  return r.status === 0 && String(r.stdout || '').trim() === 'ok';
}

// The Wall's private copy: adb.exe under COPY_NAME next to its DLLs. Copies only
// what changed (size), so calling it on every start is cheap. The Wall runs this
// copy elevated, and the source sits in a folder the user can write, so every
// file it copies must be signed by Google; anything else is deleted and
// refused. Returns the path of the copy, or throws with a plain reason.
function ensureAdbCopy(srcExe, destDir, { verify = googleSigned } = {}) {
  if (path.basename(String(srcExe)).toLowerCase() !== 'adb.exe') throw new Error('pick adb.exe');
  if (!fs.existsSync(srcExe)) throw new Error(`${srcExe} isn't there`);
  fs.mkdirSync(destDir, { recursive: true });
  const same = (a, b) => fs.existsSync(b) && fs.statSync(a).size === fs.statSync(b).size;
  const place = (from, to) => {
    fs.copyFileSync(from, to);
    if (!verify(to)) {
      fs.rmSync(to, { force: true });
      throw new Error(`${path.basename(from)} isn't signed by Google, so the Wall won't run it`);
    }
  };
  const dest = path.join(destDir, COPY_NAME);
  if (!same(srcExe, dest)) place(srcExe, dest);
  for (const name of SIBLINGS) {
    const from = path.join(path.dirname(srcExe), name);
    const to = path.join(destDir, name);
    if (fs.existsSync(from) && !same(from, to)) place(from, to);
  }
  return dest;
}

// exec(file, args) → Promise<{ code, stdout, stderr }>. Never rejects: a missing
// binary or a timeout comes back as a non-zero code with the reason in stderr.
function defaultExec(file, args, { timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: (stderr || '') + (err && typeof err.code !== 'number' ? ` ${err.message}` : ''),
      });
    });
  });
}

// An adb client bound to one exe. Arguments are passed as an array (no shell),
// and the serial and package are checked against their grammar first, so
// nothing a state file holds can turn into a command line.
function createAdb(exe, exec = defaultExec) {
  const run = (args, opts) => exec(exe, args, opts);
  const shell = (serial, ...rest) => run(['-s', serial, 'shell', ...rest]);
  const guard = (serial, pkg) => {
    if (!SERIAL_RE.test(String(serial))) return 'not a device serial';
    if (pkg !== undefined && !PACKAGE_RE.test(String(pkg))) return 'not a package name';
    return null;
  };
  return {
    async devices() {
      const r = await run(['devices', '-l']);
      return r.code === 0 ? parseDevices(r.stdout) : [];
    },
    // true / false, or null when the phone could not answer
    async isPresent(serial, pkg) {
      if (guard(serial, pkg)) return null;
      const r = await shell(serial, 'pm', 'path', pkg);
      // `pm path` exits non-zero for an uninstalled package; an unreachable
      // device says so on stderr, which is what tells the two apart
      if (/device .*not found|offline|unauthorized|no devices/i.test(r.stderr)) return null;
      return parsePresent(r.stdout);
    },
    async restore(serial, pkg) {
      const bad = guard(serial, pkg);
      if (bad) return { ok: false, error: bad };
      const r = await shell(serial, 'cmd', 'package', 'install-existing', '--user', '0', pkg);
      return parseInstallExisting(r.stdout)
        ? { ok: true }
        : { ok: false, error: (r.stdout + r.stderr).trim().split(/\r?\n/)[0] || `adb exited ${r.code}` };
    },
    async remove(serial, pkg) {
      const bad = guard(serial, pkg);
      if (bad) return { ok: false, error: bad };
      const r = await shell(serial, 'pm', 'uninstall', '--user', '0', pkg);
      return parseUninstall(r.stdout)
        ? { ok: true }
        : { ok: false, error: (r.stdout + r.stderr).trim().split(/\r?\n/)[0] || `adb exited ${r.code}` };
    },

    // --- the phone app ---------------------------------------------------------
    async installApp(serial, apkPath) {
      const bad = guard(serial);
      if (bad) return { ok: false, error: bad };
      const r = await run(['-s', serial, 'install', '-r', apkPath], { timeout: 180000 });
      return /^\s*Success\s*$/m.test(r.stdout)
        ? { ok: true }
        : { ok: false, error: (r.stdout + r.stderr).trim().split(/\r?\n/).pop() || `adb exited ${r.code}` };
    },
    // null = the app didn't answer (not installed, or the phone went away)
    async pull(serial) {
      if (guard(serial)) return null;
      const r = await shell(serial, 'content', 'call', '--uri', SYNC_URI, '--method', 'pull');
      return r.code === 0 ? parseSyncReply(r.stdout) : null;
    },
    async push(serial, obj) {
      if (guard(serial)) return false;
      const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'); // nothing here for the remote shell to mangle
      const r = await shell(serial, 'content', 'call', '--uri', SYNC_URI, '--method', 'push', '--arg', b64);
      const reply = r.code === 0 ? parseSyncReply(r.stdout) : null;
      return !!reply && reply.ok === true;
    },
    // Everything the app needs that only adb can give. Safe to repeat. Other
    // accessibility services on the phone are left on the list.
    async grantApp(serial) {
      if (guard(serial)) return { ok: false, error: 'not a device serial' };
      const steps = [
        ['pm', 'enable', APP_PACKAGE],
        ['pm', 'grant', APP_PACKAGE, 'android.permission.WRITE_SECURE_SETTINGS'],
        ['pm', 'grant', APP_PACKAGE, 'android.permission.CAMERA'],
        ['pm', 'grant', APP_PACKAGE, 'android.permission.POST_NOTIFICATIONS'],
        ['appops', 'set', APP_PACKAGE, 'SYSTEM_ALERT_WINDOW', 'allow'],
        ['dpm', 'set-active-admin', APP_ADMIN],
      ];
      const errors = [];
      for (const step of steps) {
        const r = await shell(serial, ...step);
        if (r.code !== 0) errors.push(`${step[0]} ${step[1]}: ${(r.stdout + r.stderr).trim().split(/\r?\n/)[0]}`);
      }
      const got = await shell(serial, 'settings', 'get', 'secure', 'enabled_accessibility_services');
      const current = got.code === 0 ? got.stdout.trim() : '';
      const others = (current === 'null' ? '' : current).split(':').filter((s) => s && s !== APP_SERVICE);
      if (others.some((s) => !/^[A-Za-z0-9_.$/]+$/.test(s))) {
        errors.push('accessibility: an unexpected value is on the list, left as it is');
      } else {
        const next = [...others, APP_SERVICE].join(':');
        const r = await shell(serial, 'settings', 'put', 'secure', 'enabled_accessibility_services', `'${next}'`);
        if (r.code !== 0) errors.push(`accessibility: ${(r.stdout + r.stderr).trim().split(/\r?\n/)[0]}`);
        await shell(serial, 'settings', 'put', 'secure', 'accessibility_enabled', '1');
      }
      return errors.length ? { ok: false, error: errors.join('; ') } : { ok: true };
    },
  };
}

module.exports = {
  PLAY_STORE, SERIAL_RE, PACKAGE_RE, COPY_NAME, SIBLINGS, APP_PACKAGE, APP_SERVICE, APP_ADMIN,
  parseDevices, parsePresent, parseInstallExisting, parseUninstall, parseSyncReply,
  planPhone, describePhone, planCompanion, appHoldsStore, keepStoreAfter, makePush, describeApp,
  adbCandidates, ensureAdbCopy, defaultExec, createAdb,
};
