// Safety tests for the companion-enforcement decision path. Extracts the real
// functions from main.js and runs them with stubbed process/kill calls, so no
// browser is ever touched. Verifies above all that nothing is closed until
// silence has PERSISTED for the full grace window.
const fs = require('node:fs');

const SRC = fs.readFileSync(require('node:path').join(__dirname, '..', 'main.js'), 'utf8');

function extract(name) {
  const start = SRC.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`function ${name} not found`);
  let i = SRC.indexOf('{', start), depth = 0;
  for (; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return SRC.slice(start, i);
}
const POLICED = SRC.match(/const POLICED_BROWSERS = \[[^\]]*\];/)[0];

// --- harness state ----------------------------------------------------------
let state, blockedCount, running, killCalls, logLines, pendingTimeout;

const code = `
  let enforcementInFlight = false;
  let silenceSinceMs = 0;
  let lastHeartbeatMs = 0;
  ${POLICED}
  ${extract('logBreadcrumb')}
  ${extract('isProcessRunning')}
  ${extract('enforceCompanion')}
  module.exports = {
    enforceCompanion,
    setHeartbeat: (v) => { lastHeartbeatMs = v; },
    setSilence: (v) => { silenceSinceMs = v; },
    getSilence: () => silenceSinceMs,
    getInFlight: () => enforcementInFlight,
  };
`;

function build() {
  const mod = { exports: {} };
  const fakeFs = { appendFileSync: (_p, line) => logLines.push(line) };
  const fakePath = { join: (...a) => a.join('/') };
  const spawnSync = (cmd, args) => {
    if (cmd === 'tasklist') {
      const exe = args[1].replace('IMAGENAME eq ', '');
      return { stdout: running.includes(exe) ? `${exe}   1234 Console   1   50 000 Ko` : 'INFO: aucune tache' };
    }
    if (cmd === 'taskkill') { killCalls.push(args.join(' ')); return { status: 0 }; }
    return { stdout: '' };
  };
  const fakeSetTimeout = (fn, ms) => { pendingTimeout = { fn, ms }; return 0; };
  // STATE_DIR is where the real main.js writes the breadcrumb log: the app dir
  // in dev, the per-user data dir once packaged. The sandbox only needs it to
  // resolve, so it gets the same stand-in as __dirname.
  new Function('module', 'fs', 'path', '__dirname', 'STATE_DIR', 'spawnSync', 'state', 'desiredBlockedSet', 'setTimeout', code)(
    mod, fakeFs, fakePath, '/app', '/app', spawnSync, state, () => ({ size: blockedCount }), fakeSetTimeout
  );
  return mod.exports;
}

function reset({ enforcement = true, blocked = 2, browsers = ['brave.exe'], grace = 60 } = {}) {
  state = { settings: { companionEnforcement: enforcement, companionGraceSeconds: grace } };
  blockedCount = blocked;
  running = browsers;
  killCalls = [];
  logLines = [];
  pendingTimeout = null;
  return build();
}

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

// 1. THE BUG THAT WAS FIXED: fresh app start, never heard from the companion,
//    browser already running -> must NOT close anything on the first tick.
let m = reset();
m.enforceCompanion();
check('app start with no heartbeat: nothing killed on first tick', killCalls.length === 0);
check('app start: silence countdown started instead', m.getSilence() > 0);

// 2. Second tick, still inside the grace window -> still nothing.
m.enforceCompanion();
check('within grace: still nothing killed', killCalls.length === 0);

// 3. Silence persisting BEYOND grace -> graceful close, no /F.
m = reset();
m.setSilence(Date.now() - 61000);
m.enforceCompanion();
check('after grace: graceful close issued', killCalls.length === 1 && killCalls[0] === '/IM brave.exe');
check('after grace: NOT force-killed yet', !killCalls.some((k) => k.includes('/F')));
check('force pass scheduled at 15s', pendingTimeout && pendingTimeout.ms === 15000);
check('enforcement marked in-flight', m.getInFlight() === true);

// 4. Force pass: only what is STILL running gets /F.
running = ['brave.exe'];
pendingTimeout.fn();
check('force pass kills the survivor', killCalls.includes('/F /IM brave.exe'));
check('in-flight cleared afterwards', m.getInFlight() === false);

// 5. Force pass when the browser already exited -> no force kill.
m = reset();
m.setSilence(Date.now() - 61000);
m.enforceCompanion();
running = [];               // browser closed gracefully in the meantime
pendingTimeout.fn();
check('graceful exit means no force kill', !killCalls.some((k) => k.includes('/F')));

// 6. A fresh heartbeat clears the countdown.
m = reset();
m.setSilence(Date.now() - 61000);
m.setHeartbeat(Date.now());
m.enforceCompanion();
check('fresh heartbeat: nothing killed', killCalls.length === 0);
check('fresh heartbeat: countdown reset', m.getSilence() === 0);

// 7. Disarmed -> never acts, even with long silence.
m = reset({ enforcement: false });
m.setSilence(Date.now() - 600000);
m.enforceCompanion();
check('disarmed: nothing killed', killCalls.length === 0);

// 8. Nothing blocked -> never acts (the wall is open anyway).
m = reset({ blocked: 0 });
m.setSilence(Date.now() - 600000);
m.enforceCompanion();
check('nothing blocked: nothing killed', killCalls.length === 0);
check('nothing blocked: countdown reset', m.getSilence() === 0);

// 9. No browser running -> nothing to do.
m = reset({ browsers: [] });
m.setSilence(Date.now() - 600000);
m.enforceCompanion();
check('no browser running: nothing killed', killCalls.length === 0);

// 10. Multiple browsers are all handled.
m = reset({ browsers: ['brave.exe', 'chrome.exe'] });
m.setSilence(Date.now() - 61000);
m.enforceCompanion();
check('all running browsers asked to close', killCalls.length === 2 && killCalls.every((k) => k.startsWith('/IM')));

// 11. Actions are logged.
check('actions written to the breadcrumb log', logLines.some((l) => l.includes('asking to close')));

console.log(failures === 0 ? '\nALL PASS — enforcement cannot fire before a full grace window of silence' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
