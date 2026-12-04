'use strict';

// Held apps: a program that won't start until you stare. Windows has the hook
// built in — Image File Execution Options. A "Debugger" value under
// IFEO\<name>.exe makes every launch of that file name run the debugger
// instead, with the original command line appended. Ours is app-gate.ps1,
// which asks the running Wall (companion port) to open the stare gate. A stare
// lifts the value for the unlock time, The Wall starts the app itself, and the
// value comes back when the time is up.
//
// This gates the LAUNCH. Killing on a tick alone is whack-a-mole: a killed app
// is relaunched at once. The tick still closes a held app that is running
// (unlock over, or started before it was held), see enforceApps in main.js.
// The hook only knows file names, so a second prong matches window titles and
// closes a renamed copy (see "window titles" below, scanTitles in main.js).
//
// Every key we write carries a TheWall marker value, so reconcile can find and
// clear its own hooks without touching anyone else's IFEO entries.

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const IFEO = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options';
const MARKER = 'TheWall';
// IFEO is read in the LAUNCHER's registry view: Explorer (64-bit) reads the
// 64-bit one, a 32-bit launcher the WOW64 one. Hooks go in both.
const VIEWS = ['64', '32'];

// Names that must never be held: the hook itself runs through powershell, the
// enforcement through reg/tasklist/taskkill, the shell through explorer, and
// The Wall through electron. Holding any of them would wedge the machine or the
// Wall, not a distraction.
const NEVER = new Set([
  'electron.exe', 'powershell.exe', 'pwsh.exe', 'cmd.exe', 'conhost.exe', 'explorer.exe',
  'reg.exe', 'tasklist.exe', 'taskkill.exe', 'schtasks.exe', 'net.exe',
]);

const EXE_RE = /^[a-z0-9 ._()+-]{1,100}\.exe$/; // lowercase file names only; what the companion route accepts too

// A picked file → an app entry, or { error }. Anything under Windows or
// The Wall's own folder is refused outright, along with the names above.
function appEntryFromPath(filePath, { systemRoot, wallDir } = {}) {
  const p = path.resolve(String(filePath || ''));
  const exe = path.basename(p).toLowerCase();
  if (!EXE_RE.test(exe)) return { error: 'pick a program (.exe)' };
  if (NEVER.has(exe)) return { error: `${exe} can't be held — The Wall or Windows needs it` };
  const under = (dir) => dir && (p.toLowerCase() + '\\').startsWith(path.resolve(dir).toLowerCase() + '\\');
  if (under(systemRoot)) return { error: "programs inside Windows can't be held" };
  if (under(wallDir)) return { error: "The Wall can't hold itself" };
  const name = path.basename(p).replace(/\.exe$/i, '');
  return { exe, path: p, name, title: normalizeTitle(name) || '' }; // main swaps in the product name when the file has one
}

// --- the second prong: window titles ------------------------------------------
// The hook goes by file name, so a renamed copy walks past it. The window title
// is the app's own and survives the rename: a held app's title pattern catches
// any process whose window title STARTS with it ("ADB AppControl" catches
// "ADB AppControl 1.8.6"). Starts-with, not contains, so a page or a document
// that merely mentions the name ("Download ADB AppControl - Brave") is spared.

// Never closed for a title, whatever it says: the shell, The Wall's own
// machinery, and browsers (a tab title is the page's, not the app's).
const SPARED = new Set([
  ...NEVER, 'dwm.exe', 'applicationframehost.exe', 'searchhost.exe', 'shellexperiencehost.exe',
  'chrome.exe', 'msedge.exe', 'brave.exe', 'firefox.exe', 'opera.exe', 'vivaldi.exe',
]);

// A usable pattern, or null. tasklist's filter can't carry a quote or a
// wildcard of its own; two characters at least, or nearly everything matches.
function normalizeTitle(value) {
  if (typeof value !== 'string') return null;
  const t = value.trim().replace(/\s+/g, ' ');
  return /^[^"*\x00-\x1f]{2,60}$/.test(t) ? t : null;
}

// tasklist matches the title itself, case-blind, with a trailing * as
// starts-with. Fast (~0.5 s) where /V, which lists every title, took a minute.
function titleQueryArgs(title) {
  return ['/FI', `WINDOWTITLE eq ${title}*`, '/FO', 'CSV', '/NH'];
}

// tasklist CSV → [{ exe, pid }]. The "no tasks" line is localized and has no quotes.
function parseTasklistCsv(stdout) {
  const out = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.match(/^"([^"]*)","(\d+)"/);
    if (m) out.push({ exe: m[1].toLowerCase(), pid: Number(m[2]) });
  }
  return out;
}

// Which title matches to close: not the spared, and not the held exe under
// its own name (the name prong already closes that one).
function titleTargets(matches, heldExe) {
  return matches.filter((p) => !SPARED.has(p.exe) && p.exe !== heldExe);
}

// The program's own name from its version info (survives a rename too), for
// the default title pattern. Empty when it has none or can't be read.
function productName(filePath) {
  const lit = String(filePath).replace(/'/g, "''");
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-Item -LiteralPath '${lit}').VersionInfo.ProductName`],
  { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return (r.stdout || '').trim();
}

// What IFEO runs instead of a held app. The original command line lands after
// it, in the script's $args. Port first, by name, so it never eats the path.
function debuggerCommand(scriptPath, port) {
  return `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${scriptPath}" -Port ${port}`;
}

// --- reg.exe output ---------------------------------------------------------
// Key lines start with HKEY_, value lines are "    Name    REG_SZ    data".
// The footer and errors are localized ("Fin de la recherche"), so nothing else
// is read.

// `reg query <base> /s /v TheWall` → lowercase leaf names of the keys we own
function parseOwned(stdout) {
  const out = new Set();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (line.startsWith('HKEY_')) out.add(line.slice(line.lastIndexOf('\\') + 1).toLowerCase());
  }
  return out;
}

// `reg query <key> /v Debugger` → the data, or null
function parseDebugger(stdout) {
  const m = String(stdout || '').match(/^\s+Debugger\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/m);
  return m ? m[1] : null;
}

// Pure: which keys to (re)write and which of ours to clear. A held app's hook
// is rewritten when it is missing, unmarked or changed — the same tamper-revert
// the hosts reconciler does. Ours that nothing holds any more get cleared.
function planIfeo({ owned, debuggers, desired, command }) {
  return {
    set: [...desired].filter((exe) => !owned.has(exe) || debuggers.get(exe) !== command),
    clear: [...owned].filter((exe) => !desired.has(exe)),
  };
}

const reg = (args) => spawnSync('reg', args, { encoding: 'utf8', windowsHide: true });

// Make the hooks match `desired` (lowercase exe names) in both views. Needs
// elevation for HKLM; `base` is overridable so the tests can use HKCU.
// Returns the failures, empty when everything landed.
function applyIfeo(desired, command, base = IFEO) {
  const errors = [];
  for (const view of VIEWS) {
    const v = '/reg:' + view;
    const owned = parseOwned(reg(['query', base, '/s', '/v', MARKER, v]).stdout);
    const debuggers = new Map();
    for (const exe of desired) {
      debuggers.set(exe, parseDebugger(reg(['query', `${base}\\${exe}`, '/v', 'Debugger', v]).stdout));
    }
    const plan = planIfeo({ owned, debuggers, desired: new Set(desired), command });
    for (const exe of plan.set) {
      const key = `${base}\\${exe}`;
      const a = reg(['add', key, '/v', 'Debugger', '/t', 'REG_SZ', '/d', command, '/f', v]);
      const b = reg(['add', key, '/v', MARKER, '/t', 'REG_SZ', '/d', '1', '/f', v]);
      if (a.status !== 0 || b.status !== 0) errors.push(`hold ${exe} (${view}-bit): ${(a.stderr || b.stderr || '').trim()}`);
    }
    for (const exe of plan.clear) {
      // values only: the key may hold other tools' settings for that exe
      const key = `${base}\\${exe}`;
      const a = reg(['delete', key, '/v', 'Debugger', '/f', v]);
      const b = reg(['delete', key, '/v', MARKER, '/f', v]);
      if (b.status !== 0) errors.push(`release ${exe} (${view}-bit): ${(a.stderr || b.stderr || '').trim()}`);
    }
  }
  return errors;
}

module.exports = {
  IFEO, MARKER, EXE_RE, appEntryFromPath, debuggerCommand, parseOwned, parseDebugger, planIfeo, applyIfeo,
  SPARED, normalizeTitle, titleQueryArgs, parseTasklistCsv, titleTargets, productName,
};
