// Tests for the phone (phone.js): reading adb's output, the planner, the adb
// client against a fake phone, the private adb copy, and how state.json carries
// the pairing and the window. No real phone and no real adb: exec is injected.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP = path.join(__dirname, '..');
const phone = require(path.join(APP, 'phone.js'));
const { loadState, normalizePhone, DOOR, DEFAULTS } = require(path.join(APP, 'state.js'));

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

// --- 1. reading adb ---------------------------------------------------------------
const devicesOut = [
  '* daemon not running; starting now at tcp:5037',
  '* daemon started successfully',
  'List of devices attached',
  'DEMO0000004321       device product:Pixel_8_EEA model:Pixel_8 device:Pixel_8 transport_id:1',
  'R58M12ABCDE            unauthorized transport_id:2',
  '',
].join('\r\n');
let list = phone.parseDevices(devicesOut);
check('devices: the daemon lines and the header are skipped', list.length === 2);
check('devices: serial, state and model are read', list[0].serial === 'DEMO0000004321' &&
  list[0].state === 'device' && list[0].model === 'Pixel_8');
check('devices: an unauthorized phone is listed as such, with no model', list[1].state === 'unauthorized' && list[1].model === '');
check('devices: nothing attached → []', phone.parseDevices('List of devices attached\r\n\r\n').length === 0);
check('devices: junk → []', phone.parseDevices(null).length === 0 && phone.parseDevices('').length === 0);

check('present: a package line means installed', phone.parsePresent('package:/data/app/x/base.apk\r\npackage:/data/app/x/split.apk') === true);
check('present: no output means uninstalled for the user', phone.parsePresent('') === false);
check('install-existing: the success line', phone.parseInstallExisting('Package com.android.vending installed for user: 0') === true);
check('install-existing: an error is not success', phone.parseInstallExisting('Error: Failure [INSTALL_FAILED_USER_RESTRICTED]') === false);
check('uninstall: Success', phone.parseUninstall('Success\r\n') === true);
check('uninstall: Failure is not success', phone.parseUninstall('Failure [DELETE_FAILED_DEVICE_POLICY_MANAGER]') === false);
check('uninstall: a line that merely contains the word is not success', phone.parseUninstall('Not a Success story') === false);

// --- 2. the planner --------------------------------------------------------------
const dev = { serial: 'FAKE001', state: 'device', model: 'm' };
const plan = (windowOpen, device, present) => phone.planPhone({ windowOpen, device, present });
check('plan: window closed and the store is there → remove', plan(false, dev, true) === 'remove');
check('plan: window open and the store is gone → restore', plan(true, dev, false) === 'restore');
check('plan: already as wanted → nothing (open)', plan(true, dev, true) === null);
check('plan: already as wanted → nothing (closed)', plan(false, dev, false) === null);
check('plan: phone not plugged in → nothing', plan(false, null, null) === null && plan(true, null, null) === null);
check('plan: unauthorized or offline → nothing', plan(false, { state: 'unauthorized' }, true) === null &&
  plan(false, { state: 'offline' }, true) === null);
check('plan: unknown whether the store is there → nothing', plan(false, dev, null) === null);

const desc = (o) => phone.describePhone({ paired: true, windowOpen: false, device: dev, present: false, ...o });
check('describe: unpaired', phone.describePhone({ paired: false }) === 'unpaired');
check('describe: away / unauthorized / offline', desc({ device: null }) === 'away' &&
  desc({ device: { state: 'unauthorized' } }) === 'unauthorized' && desc({ device: { state: 'offline' } }) === 'offline');
check('describe: held, open, and the two in-between states', desc({}) === 'held' && desc({ windowOpen: true, present: true }) === 'open' &&
  desc({ windowOpen: true, present: false }) === 'opening' && desc({ present: true }) === 'closing');
check('describe: store state unknown', desc({ present: null }) === 'unknown');

// --- 3. the adb client against a fake phone ----------------------------------------
function fakePhone({ present = true, state = 'device' } = {}) {
  const ph = { present, state, calls: [] };
  ph.exec = async (file, args) => {
    ph.calls.push([file, ...args]);
    if (args[0] === 'devices') {
      return { code: 0, stdout: `List of devices attached\r\nFAKE001\t${ph.state} model:Fake\r\n`, stderr: '' };
    }
    const sh = args.indexOf('shell');
    if (ph.state !== 'device') return { code: 1, stdout: '', stderr: 'error: device unauthorized.' };
    const cmd = args.slice(sh + 1).join(' ');
    if (cmd.startsWith('pm path')) {
      return ph.present ? { code: 0, stdout: 'package:/data/app/x/base.apk\r\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
    }
    if (cmd.startsWith('cmd package install-existing')) {
      ph.present = true;
      return { code: 0, stdout: 'Package com.android.vending installed for user: 0\r\n', stderr: '' };
    }
    if (cmd.startsWith('pm uninstall')) {
      ph.present = false;
      return { code: 0, stdout: 'Success\r\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unknown' };
  };
  return ph;
}

(async () => {
  let ph = fakePhone({ present: true });
  let adb = phone.createAdb('wall-adb.exe', ph.exec);
  const ds = await adb.devices();
  check('client: devices() lists the fake phone', ds.length === 1 && ds[0].serial === 'FAKE001' && ds[0].model === 'Fake');
  check('client: isPresent true when the package has a path', (await adb.isPresent('FAKE001', phone.PLAY_STORE)) === true);
  const rm = await adb.remove('FAKE001', phone.PLAY_STORE);
  check('client: remove() ok, and the phone really lost it', rm.ok === true && ph.present === false);
  check('client: isPresent false afterwards', (await adb.isPresent('FAKE001', phone.PLAY_STORE)) === false);
  const rs = await adb.restore('FAKE001', phone.PLAY_STORE);
  check('client: restore() ok, and the phone has it again', rs.ok === true && ph.present === true);
  const lastRemove = ph.calls.find((c) => c.includes('uninstall'));
  check('client: uninstall is for user 0 only, addressed by serial', lastRemove.join(' ') ===
    'wall-adb.exe -s FAKE001 shell pm uninstall --user 0 com.android.vending');
  check('client: restore uses install-existing for user 0', ph.calls.some((c) => c.join(' ') ===
    'wall-adb.exe -s FAKE001 shell cmd package install-existing --user 0 com.android.vending'));

  // an unreachable phone is "don't know", never "gone"
  ph = fakePhone({ present: true, state: 'unauthorized' });
  adb = phone.createAdb('wall-adb.exe', ph.exec);
  check('client: unauthorized phone → isPresent null, not false', (await adb.isPresent('FAKE001', phone.PLAY_STORE)) === null);
  const bad = await adb.remove('FAKE001', phone.PLAY_STORE);
  check('client: a failed removal carries adb\'s own words', bad.ok === false && /unauthorized/.test(bad.error));

  // nothing from a state file reaches a command line
  ph = fakePhone();
  adb = phone.createAdb('wall-adb.exe', ph.exec);
  const evil = await adb.remove('FAKE001; rm -rf /', phone.PLAY_STORE);
  const evil2 = await adb.restore('FAKE001', 'com.android.vending; reboot');
  check('client: a bad serial or package name is refused before any process starts', !evil.ok && !evil2.ok && ph.calls.length === 0);

  // --- 4. the whole day, as a timeline -------------------------------------------------
  // The same loop main.js runs (devices → present → plan → act), over a fake phone.
  async function sync(state, ph, now) {
    const a = phone.createAdb('wall-adb.exe', ph.exec);
    const device = (await a.devices()).find((d) => d.serial === state.phone.serial) || null;
    const present = device && device.state === 'device' ? await a.isPresent(state.phone.serial, phone.PLAY_STORE) : null;
    const action = phone.planPhone({ windowOpen: state.phoneUntil > now, device, present });
    if (action === 'restore') await a.restore(state.phone.serial, phone.PLAY_STORE);
    if (action === 'remove') await a.remove(state.phone.serial, phone.PLAY_STORE);
    return action;
  }
  const t0 = 1_000_000;
  const st = { phone: { serial: 'FAKE001' }, phoneUntil: 0 };
  ph = fakePhone({ present: true });
  check('day: pairing takes the store off at once', (await sync(st, ph, t0)) === 'remove' && !ph.present);
  check('day: nothing more to do while it is held', (await sync(st, ph, t0 + 10_000)) === null);
  st.phoneUntil = t0 + 600_000; // a stare earned 10 minutes
  check('day: the window brings it back', (await sync(st, ph, t0 + 20_000)) === 'restore' && ph.present);
  check('day: and leaves it for the rest of the window', (await sync(st, ph, t0 + 300_000)) === null && ph.present);
  check('day: the window ends → it is taken off', (await sync(st, ph, t0 + 600_001)) === 'remove' && !ph.present);

  // unplugged through the end of a window: the removal is not forgotten
  st.phoneUntil = t0 + 1_000_000 + 600_000;
  await sync(st, ph, t0 + 1_000_100); // restored
  check('away: the store is back during the window', ph.present === true);
  ph.state = 'gone'; // unplugged: adb lists nothing
  const origExec = ph.exec;
  ph.exec = async (file, args) => (args[0] === 'devices'
    ? { code: 0, stdout: 'List of devices attached\r\n\r\n', stderr: '' } : origExec(file, args));
  check('away: nothing can be done while it is away', (await sync(st, ph, t0 + 1_000_000 + 700_000)) === null && ph.present === true);
  ph.exec = origExec; ph.state = 'device'; // plugged back in, the window long over
  check('away: the next sync after it returns takes the store off', (await sync(st, ph, t0 + 9_000_000)) === 'remove' && !ph.present);

  // --- 4b. the phone app -------------------------------------------------------------
  const reply = (o) => `Result: Bundle[{json=${Buffer.from(JSON.stringify(o)).toString('base64')}}]\r\n`;
  check('sync reply: the shape content call really prints', phone.parseSyncReply(reply({ ok: true, version: 3 })).version === 3);
  check('sync reply: junk is no reply', phone.parseSyncReply('') === null && phone.parseSyncReply(null) === null &&
    phone.parseSyncReply('Error while accessing provider') === null && phone.parseSyncReply('json=!!!') === null &&
    phone.parseSyncReply(`json=${Buffer.from('not json').toString('base64')}`) === null);

  const healthy = { ok: true };
  const report = (o) => ({ version: 2, fresh: false, armed: true, storeHeld: true, health: healthy, ...o });
  const pc = (o) => phone.planCompanion({ wanted: true, installed: true, pulled: report(), bundledVersion: 2, ...o });
  check('app plan: never touched unless asked for', pc({ wanted: false, installed: false }) === null);
  check('app plan: asked for and missing → install', pc({ installed: false, pulled: null }) === 'install');
  check('app plan: an older version → install', pc({ bundledVersion: 3 }) === 'install');
  check('app plan: a newer one is left alone', pc({ bundledVersion: 1 }) === null);
  check('app plan: no answer, or something switched off → repair', pc({ pulled: null }) === 'repair' &&
    pc({ pulled: report({ health: { ok: false } }) }) === 'repair' && pc({ pulled: report({ health: null }) }) === 'repair');
  check('app plan: all well → nothing', pc({}) === null);
  check('app plan: a Wall with no APK does nothing', pc({ installed: false, bundledVersion: 0 }) === null);

  const holds = (o, mode = 'companion') => phone.appHoldsStore({ storeMode: mode, pulled: report(o) });
  check('store stays: only if chosen, armed, held and healthy', holds({}) === true);
  check('store stays: not in removal mode', holds({}, 'remove') === false);
  check('store stays: not unarmed / not held / not healthy', holds({ armed: false }) === false &&
    holds({ storeHeld: false }) === false && holds({ health: { ok: false } }) === false);
  check('store stays: no report, no trust', phone.appHoldsStore({ storeMode: 'companion', pulled: null }) === false);

  check('plan: the app holding keeps the store on with no window', phone.planPhone({ windowOpen: false, device: dev, present: true, keepStore: true }) === null);
  check('plan: the app holding brings the store back', phone.planPhone({ windowOpen: false, device: dev, present: false, keepStore: true }) === 'restore');
  check('plan: the app not holding takes it off', phone.planPhone({ windowOpen: false, device: dev, present: true, keepStore: false }) === 'remove');
  check('describe: the store held by the app', desc({ present: true, keepStore: true }) === 'app-holds' && desc({ present: false, keepStore: true }) === 'opening');

  // fail closed, but not on a restart
  let run = { badSyncs: 0 };
  const step = (pulled) => { run = phone.keepStoreAfter({ storeMode: 'companion', pulled, badSyncs: run.badSyncs }); return run.keepStore; };
  check('grace: healthy keeps the store', step(report()) === true && run.badSyncs === 0);
  check('grace: one silent sync (an update restarting it) keeps it', step(null) === true);
  check('grace: two still keep it', step(null) === true);
  check('grace: the third takes it off', step(null) === false);
  check('grace: healthy again brings it back, count cleared', step(report()) === true && run.badSyncs === 0);
  check('grace: never keeps the store in removal mode', phone.keepStoreAfter({ storeMode: 'remove', pulled: report(), badSyncs: 0 }).keepStore === false);

  const sitesIn = [
    { host: 'youtube.com', stareSeconds: 30, unlockMinutes: null, enabled: true },
    { host: 'off.example.org', enabled: false },
    { host: 'reddit.com' },
  ];
  let push = phone.makePush({ sites: sitesIn, hardLock: true, backup: { armed: true }, pulled: report() });
  check('push: enabled sites with their own times, no others', push.pcSites.length === 2 && push.pcSites[0].stareSeconds === 30 && push.pcSites.every((x) => x.host !== 'off.example.org'));
  check('push: hard lock crosses', push.hardLock === true);
  check('push: no backup to a phone in use', !('backup' in push));
  push = phone.makePush({ sites: sitesIn, hardLock: false, backup: { armed: true }, pulled: report({ fresh: true }) });
  check('push: the backup goes to a fresh install', push.backup.armed === true && push.hardLock === false);
  check('push: windows never cross', !('unlocks' in push) && !('phoneUntil' in push) && !('openUntil' in push));
  check('push: junk sites → none', phone.makePush({ sites: null, pulled: null }).pcSites.length === 0);

  const da = (o) => phone.describeApp({ wanted: true, installed: true, pulled: report({ backup: { holds: [{ label: 'Brave' }, { pkg: 'a.b' }] } }), bundledVersion: 1, ...o });
  check('app words: holding, with what it holds', da({}).stage === 'holding' && da({}).holds.join() === 'Brave,a.b');
  check('app words: not asked for / no APK / missing / silent / broken / unarmed', da({ wanted: false }).stage === 'none' &&
    da({ wanted: false, bundledVersion: 0 }).stage === 'noapk' && da({ installed: false }).stage === 'missing' && da({ pulled: null }).stage === 'silent' &&
    da({ pulled: report({ health: { ok: false } }) }).stage === 'broken' && da({ pulled: report({ armed: false }) }).stage === 'unarmed');

  // the client, against a fake phone that has the app
  function fakeAppPhone({ a11y = 'null', replyTo = {} } = {}) {
    const f = { calls: [], a11y, pushed: null };
    f.exec = async (file, args) => {
      f.calls.push(args.join(' '));
      const cmd = args.slice(args.indexOf('shell') + 1).join(' ');
      if (args.includes('install')) return replyTo.install || { code: 0, stdout: 'Performing Streamed Install\r\nSuccess\r\n', stderr: '' };
      if (cmd.includes('--method pull')) return replyTo.pull || { code: 0, stdout: reply(report()), stderr: '' };
      if (cmd.includes('--method push')) {
        f.pushed = JSON.parse(Buffer.from(cmd.split('--arg ')[1], 'base64').toString('utf8'));
        return { code: 0, stdout: reply({ ok: true }), stderr: '' };
      }
      if (cmd.startsWith('settings get secure enabled_accessibility_services')) return { code: 0, stdout: f.a11y + '\r\n', stderr: '' };
      if (cmd.startsWith('settings put secure enabled_accessibility_services')) { f.a11y = cmd.split(' ').pop().replace(/'/g, ''); return { code: 0, stdout: '', stderr: '' }; }
      return replyTo.other || { code: 0, stdout: 'Success\r\n', stderr: '' };
    };
    return f;
  }
  let f = fakeAppPhone();
  let ca = phone.createAdb('wall-adb.exe', f.exec);
  check('client: install is -r, by serial, with the path as one argument', (await ca.installApp('FAKE001', 'C:\\Program Files\\The Wall\\phone-app\\wall-phone.apk')).ok === true &&
    f.calls[0] === '-s FAKE001 install -r C:\\Program Files\\The Wall\\phone-app\\wall-phone.apk');
  f = fakeAppPhone({ replyTo: { install: { code: 1, stdout: 'Performing Streamed Install\r\nFailure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]', stderr: '' } } });
  const failed = await phone.createAdb('x', f.exec).installApp('FAKE001', 'a.apk');
  check('client: a failed install carries adb\'s reason', failed.ok === false && /INCOMPATIBLE/.test(failed.error));
  f = fakeAppPhone();
  ca = phone.createAdb('x', f.exec);
  check('client: pull reads the report', (await ca.pull('FAKE001')).armed === true);
  check('client: push sends base64 that decodes to what was given', (await ca.push('FAKE001', { pcSites: [{ host: 'a.bc' }], note: "it's; rm -rf /" })) === true &&
    f.pushed.note === "it's; rm -rf /" && !f.calls.some((c) => c.includes('rm -rf')));
  f = fakeAppPhone({ replyTo: { pull: { code: 1, stdout: '', stderr: 'Error: unknown authority' } } });
  check('client: an app that isn\'t there pulls as null', (await phone.createAdb('x', f.exec).pull('FAKE001')) === null);
  const nf = fakeAppPhone();
  const nca = phone.createAdb('x', nf.exec);
  check('client: a bad serial reaches no command line', (await nca.pull('a b')) === null && (await nca.push('a;b', {})) === false &&
    (await nca.installApp('a;b', 'x')).ok === false && (await nca.grantApp('a;b')).ok === false && nf.calls.length === 0);

  f = fakeAppPhone();
  ca = phone.createAdb('x', f.exec);
  const g = await ca.grantApp('FAKE001');
  check('grant: all five, then the service', g.ok === true && ['WRITE_SECURE_SETTINGS', 'CAMERA', 'POST_NOTIFICATIONS', 'SYSTEM_ALERT_WINDOW', 'set-active-admin'].every((w) => f.calls.some((c) => c.includes(w))));
  check('grant: "null" on the list becomes just ours', f.a11y === phone.APP_SERVICE);
  check('grant: device admin, never device owner', !f.calls.some((c) => /owner/i.test(c)));
  f = fakeAppPhone({ a11y: 'com.other/.Svc' });
  await phone.createAdb('x', f.exec).grantApp('FAKE001');
  check('grant: another accessibility service stays on the list', f.a11y === `com.other/.Svc:${phone.APP_SERVICE}`);
  f = fakeAppPhone({ a11y: phone.APP_SERVICE });
  await phone.createAdb('x', f.exec).grantApp('FAKE001');
  check('grant: repeating doesn\'t list ours twice', f.a11y === phone.APP_SERVICE);
  f = fakeAppPhone({ a11y: "evil'; reboot" });
  const odd = await phone.createAdb('x', f.exec).grantApp('FAKE001');
  check('grant: a strange list is left alone, never fed to a shell', odd.ok === false && !f.calls.some((c) => c.includes('settings put secure enabled') ));

  // --- 5. the private adb copy ----------------------------------------------------------
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-phone-'));
  const srcDir = path.join(base, 'platform-tools');
  const destDir = path.join(base, 'phone-tools');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'adb.exe'), 'ADB-BINARY');
  fs.writeFileSync(path.join(srcDir, 'AdbWinApi.dll'), 'API');
  fs.writeFileSync(path.join(srcDir, 'AdbWinUsbApi.dll'), 'USBAPI');
  fs.writeFileSync(path.join(srcDir, 'fastboot.exe'), 'NOT-COPIED');
  const signed = { verify: () => true }; // these fakes stand in for Google-signed files
  const copy = phone.ensureAdbCopy(path.join(srcDir, 'adb.exe'), destDir, signed);
  check('copy: adb.exe lands under the Wall\'s own name', path.basename(copy) === 'wall-adb.exe' && fs.readFileSync(copy, 'utf8') === 'ADB-BINARY');
  check('copy: the two DLLs come along, nothing else does', fs.existsSync(path.join(destDir, 'AdbWinApi.dll')) &&
    fs.existsSync(path.join(destDir, 'AdbWinUsbApi.dll')) && !fs.existsSync(path.join(destDir, 'fastboot.exe')));
  const before = fs.statSync(copy).mtimeMs;
  phone.ensureAdbCopy(path.join(srcDir, 'adb.exe'), destDir, signed);
  check('copy: calling it again leaves an identical copy alone', fs.statSync(copy).mtimeMs === before);
  let threw = '';
  try { phone.ensureAdbCopy(path.join(srcDir, 'fastboot.exe'), destDir, signed); } catch (e) { threw = e.message; }
  check('copy: only an adb.exe is accepted', /adb\.exe/.test(threw));
  threw = '';
  try { phone.ensureAdbCopy(path.join(base, 'nope', 'adb.exe'), destDir, signed); } catch (e) { threw = e.message; }
  check('copy: a missing file says so', /isn't there/.test(threw));

  // The Wall runs the copy elevated, so an unsigned file never stays in its folder.
  const evilDest = path.join(base, 'phone-tools-2');
  threw = '';
  try { phone.ensureAdbCopy(path.join(srcDir, 'adb.exe'), evilDest); } catch (e) { threw = e.message; }
  check('copy: an adb.exe not signed by Google is refused', /isn't signed by Google/.test(threw));
  check('copy: and the refused copy is deleted', !fs.existsSync(path.join(evilDest, 'wall-adb.exe')));
  const evilDll = path.join(base, 'phone-tools-3');
  threw = '';
  try { phone.ensureAdbCopy(path.join(srcDir, 'adb.exe'), evilDll, { verify: (f) => !f.endsWith('.dll') }); } catch (e) { threw = e.message; }
  check('copy: an unsigned DLL beside a signed adb is refused too', /AdbWinApi\.dll isn't signed/.test(threw) &&
    !fs.existsSync(path.join(evilDll, 'AdbWinApi.dll')));
  fs.rmSync(base, { recursive: true, force: true });

  // Against a real platform-tools, when this machine has one
  const sdkAdb = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, 'D:\\Software\\AndroidBuild\\sdk',
    path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk')]
    .filter(Boolean).map((d) => path.join(d, 'platform-tools', 'adb.exe')).find((p) => fs.existsSync(p));
  if (sdkAdb) {
    const realDest = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-adb-real-'));
    let ok = true;
    try { phone.ensureAdbCopy(sdkAdb, realDest); } catch { ok = false; }
    check('copy: the real, Google-signed adb and its DLLs are accepted', ok && fs.existsSync(path.join(realDest, 'wall-adb.exe')));
    fs.rmSync(realDest, { recursive: true, force: true });
  } else {
    console.log('SKIP — no platform-tools on this machine for the real-signature check');
  }

  const cands = phone.adbCandidates({ env: { ANDROID_HOME: 'C:\\sdk', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, heldDirs: ['C:\\Tools\\ADB_AppControl'] });
  check('candidates: SDK folders and held apps\' folders, all ending in adb.exe', cands.length === 5 && cands.every((c) => c.endsWith('adb.exe')) &&
    cands.includes(path.join('C:\\sdk', 'platform-tools', 'adb.exe')) && cands.includes(path.join('C:\\Tools\\ADB_AppControl', 'adb', 'adb.exe')));

  // --- 6. state.json carries the pairing ----------------------------------------------
  const DIR = path.join(__dirname, 'phone-dir');
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  const write = (obj) => fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(obj));

  write({ sites: ['youtube.com'] });
  let s = loadState(DIR);
  check('legacy state: no phone, no window, defaults for the settings', s.phone.serial === '' && s.phoneUntil === 0 &&
    s.phonesToday === 0 && s.settings.phoneMinutes === 10 && s.settings.phoneOpensPerDay === 0);

  write({ phone: { serial: 'DEMO0000004321', adb: 'D:\\sdk\\adb.exe', model: 'Pixel_8' }, phoneUntil: 123456, phoneDay: '2026-11-05', phonesToday: 2 });
  s = loadState(DIR);
  check('a pairing survives a reload', s.phone.serial === 'DEMO0000004321' && s.phone.adb === 'D:\\sdk\\adb.exe' &&
    s.phone.model === 'Pixel_8' && s.phoneUntil === 123456 && s.phoneDay === '2026-11-05' && s.phonesToday === 2);

  write({ phone: { serial: 'bad serial; rm', adb: 'x' }, phoneUntil: -5, phoneDay: 'tuesday', phonesToday: 'lots' });
  s = loadState(DIR);
  check('a serial with spaces or shell characters means no phone at all', s.phone.serial === '' && s.phone.adb === '');
  check('garbled window fields fall back to closed / unset', s.phoneUntil === 0 && s.phoneDay === '' && s.phonesToday === 0);
  check('normalizePhone: junk in → empty pairing out', normalizePhone(5).serial === '' && normalizePhone(5).companion === false &&
    normalizePhone(5).storeMode === 'remove' && normalizePhone(null).serial === '' && normalizePhone([]).serial === '');

  write({ phone: { serial: 'FAKE001', adb: 'x', model: 'm', companion: true, storeMode: 'companion', backup: { armed: true, holds: [{ pkg: 'a.b' }] } } });
  s = loadState(DIR);
  check('the app choice and its backup survive a reload', s.phone.companion === true && s.phone.storeMode === 'companion' && s.phone.backup.holds[0].pkg === 'a.b');
  write({ phone: { serial: 'FAKE001', storeMode: 'off', companion: 'yes', backup: [1] } });
  s = loadState(DIR);
  check('an unknown store mode reads as the stricter one', s.phone.storeMode === 'remove');
  check('a junk app choice or backup reads as none', s.phone.companion === false && s.phone.backup === null);
  write({ phone: { serial: 'FAKE001', backup: { big: 'x'.repeat(70000) } } });
  check('an oversized backup is dropped', loadState(DIR).phone.backup === null);
  write({ phone: { serial: 'bad serial', companion: true, storeMode: 'companion' } });
  s = loadState(DIR);
  check('no phone means no app mode either', s.phone.companion === false && s.phone.storeMode === 'remove');

  write({ settings: { phoneMinutes: 9999, phoneOpensPerDay: -4 } });
  s = loadState(DIR);
  check('the phone settings are clamped like the door\'s', s.settings.phoneMinutes === DOOR.range.phoneMinutes[1] &&
    s.settings.phoneOpensPerDay === DOOR.range.phoneOpensPerDay[0]);
  check('defaults carry the same two settings', DEFAULTS.settings.phoneMinutes === 10 && DEFAULTS.settings.phoneOpensPerDay === 0);
  fs.rmSync(DIR, { recursive: true, force: true });

  console.log(failures ? `\n${failures} FAILED` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
