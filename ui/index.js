/* THE WALL — control panel logic. Plain browser script (no modules).
   The only privileged surface is window.wall, injected by the Electron preload. */

'use strict';

/* ------------------------------------------------------------------ */
/* MOCK HARNESS — design preview only. When the page is opened in a    */
/* plain browser there is no preload, so we install a self-contained   */
/* window.wall against in-memory demo state.                           */
/* ------------------------------------------------------------------ */

if (typeof window.wall === 'undefined') {
  const mockState = {
    sites: [
      { host: 'youtube.com', stareSeconds: null, unlockMinutes: null, enabled: true },
      { host: 'x.com', stareSeconds: 45, unlockMinutes: 5, enabled: true },
      { host: 'reddit.com', stareSeconds: null, unlockMinutes: null, enabled: false },
    ],
    schedules: [{ id: 'demo-1', days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', sites: null }],
    unlocks: { 'x.com': Date.now() + 9 * 60000 },
    apps: [{ exe: 'adbappcontrol.exe', path: 'C:\\Tools\\ADB_AppControl\\ADBAppControl.exe', name: 'ADB AppControl', title: 'ADB AppControl' }],
    appUnlocks: {},
    blockedApps: [],
    keywords: ['porn', 'nsfw'],
    creditBalance: 1500, // seconds (25:00)
    creditEarnedToday: 0, // seconds
    settings: { requiredSeconds: 20, unlockMinutes: 15, disarmSeconds: 60, waitMinutes: 20, openMinutes: 30, opensPerDay: 1, disarmDelayHours: 24, phoneMinutes: 10, phoneOpensPerDay: 0, meditationMinutes: 10, mode: 'classic', creditEarnRate: 0.5, creditDailyCap: 60, creditSpendMinutes: 15, kasinaOn: false, kasinaSize: 16, kasinaColor: '#e8e6e0', meditationStyle: 'void', recordSessions: false, adultFilter: true, companionEnforcement: false, companionGraceSeconds: 60, sens: 0.4, recover: 4.0, softGrace: 2.0, ready: 1.5, shake: 0.6, hard: false, hardLock: false, backgroundMode: 'auto' },
    // hard lock's doors (see "the door" in main.js); opensToday is a plain count here, no day key
    openUntil: 0,
    opensToday: 0,
    settingsUntil: 0,
    disarmRequest: null,
    doorStage: null,
    // the phone (phone.js): the preview has no adb, so pairing just picks a demo phone
    phone: { serial: '', adb: '', model: '', companion: false, storeMode: 'remove' },
    phoneUntil: 0,
    phonesToday: 0,
    blockedNow: [],
    hardLockActive: false,
    companionLastSeenMs: 12000,
  };
  const mockSubs = new Set();

  const deepEq = (a, b) => {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => deepEq(a[k], b[k]));
  };

  // schedules with sites:null mean "all sites", which are already in the
  // blocklist — so schedules never add anything beyond sites here.
  // mirrors walledSet / desiredBlockedSet / hardLockActive in main.js: the lock
  // measures the configured walls, so an opening or a full set of unlocks
  // never reads as "nothing blocked"; only the settings window lifts it
  const mockStage = (r, now) => (!r ? 'none' : now < r.ripeAt ? 'pending' : now < r.expiresAt ? 'ready' : 'expired');
  const recompute = () => {
    const now = Date.now();
    if (mockState.openUntil && mockState.openUntil <= now) mockState.openUntil = 0;
    if (mockState.settingsUntil && mockState.settingsUntil <= now) mockState.settingsUntil = 0;
    if (mockStage(mockState.disarmRequest, now) === 'expired') mockState.disarmRequest = null;
    const walled = mockState.sites.filter((s) => s.enabled !== false).map((s) => s.host);
    mockState.blockedNow = mockState.openUntil > now ? [] : walled.filter((h) => !(mockState.unlocks[h] > now));
    mockState.blockedApps = mockState.openUntil > now ? []
      : mockState.apps.map((a) => a.exe).filter((exe) => !(mockState.appUnlocks[exe] > now));
    const filterOn = mockState.keywords.length > 0 || mockState.settings.adultFilter;
    if (mockState.phoneUntil && mockState.phoneUntil <= now) mockState.phoneUntil = 0;
    mockState.hardLockActive = !(mockState.settingsUntil > now) &&
      !!(mockState.settings.hardLock && (walled.length > 0 || filterOn || mockState.apps.length > 0 || !!mockState.phone.serial));
  };

  const snapshot = () => {
    const cap = mockState.settings.creditDailyCap;
    return {
      sites: mockState.sites.map((s) => ({ ...s })),
      schedules: mockState.schedules.map((r) => ({ ...r, days: r.days.slice() })),
      unlocks: { ...mockState.unlocks },
      apps: mockState.apps.map((a) => ({ ...a })),
      appUnlocks: { ...mockState.appUnlocks },
      blockedApps: mockState.blockedApps.slice(),
      keywords: mockState.keywords.slice(),
      settings: { ...mockState.settings },
      creditBalance: mockState.creditBalance,
      creditEarnedToday: mockState.creditEarnedToday,
      creditRemainingToday: cap > 0 ? Math.max(0, cap * 60 - mockState.creditEarnedToday) : null,
      openUntil: mockState.openUntil,
      opensLeftToday: Math.max(0, mockState.settings.opensPerDay - mockState.opensToday),
      settingsUntil: mockState.settingsUntil,
      disarmRequest: mockState.disarmRequest ? { ...mockState.disarmRequest } : null,
      disarmStage: mockStage(mockState.disarmRequest, Date.now()),
      doorStage: mockState.doorStage,
      phone: { ...mockState.phone },
      phoneUntil: mockState.phoneUntil,
      phoneOpensLeft: mockState.settings.phoneOpensPerDay > 0
        ? Math.max(0, mockState.settings.phoneOpensPerDay - mockState.phonesToday) : null,
      phoneStatus: !mockState.phone.serial ? { stage: 'unpaired', model: '', error: '', app: { stage: 'none' }, appSeenAt: 0 }
        : {
          stage: mockState.phone.storeMode === 'companion' ? 'app-holds' : (mockState.phoneUntil > Date.now() ? 'open' : 'held'),
          model: mockState.phone.model,
          error: '',
          app: mockState.phone.companion
            ? { stage: 'holding', holds: ['Play Store', 'Brave', 'Package installer'], locked: !!mockState.hardLockActive, version: 1 }
            : { stage: 'none' },
          appSeenAt: mockState.phone.companion ? Date.now() - 42000 : 0,
        },
      blockedNow: mockState.blockedNow.slice(),
      hardLockActive: mockState.hardLockActive,
      companionLastSeenMs: mockState.companionLastSeenMs,
    };
  };

  const fail = (error) => ({ ok: false, error });

  const commit = () => {
    recompute();
    const state = snapshot();
    mockSubs.forEach((cb) => { try { cb(state); } catch (_) { /* a bad subscriber must not break the mock */ } });
    return { ok: true, state };
  };

  window.wall = {
    async getState() { recompute(); return { ok: true, state: snapshot() }; },

    async addSite(text) {
      const host = String(text == null ? '' : text)
        .trim().toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, '') // crude protocol strip
        .replace(/^www\./, '')
        .split(/[/?#]/)[0];
      if (!host) return fail('not a valid hostname');
      if (!mockState.sites.some((s) => s.host === host)) {
        mockState.sites.push({ host, stareSeconds: null, unlockMinutes: null, enabled: true });
      }
      return commit();
    },

    async removeSite(host) {
      if (mockState.hardLockActive) return fail('hard lock is active'); // mirrors main process
      mockState.sites = mockState.sites.filter((s) => s.host !== host);
      delete mockState.unlocks[host];
      return commit();
    },

    // the real one opens a file picker in main; the preview just holds a demo app
    async addApp() {
      const exe = 'notepad++.exe';
      if (!mockState.apps.some((a) => a.exe === exe)) {
        mockState.apps.push({ exe, path: 'C:\\Program Files\\Notepad++\\notepad++.exe', name: 'Notepad++', title: 'Notepad++' });
      }
      return commit();
    },

    async setAppTitle(exe, title) {
      const app = mockState.apps.find((a) => a.exe === exe);
      if (!app) return fail('unknown app');
      const t = String(title == null ? '' : title).trim();
      if (t && (t.length < 2 || /["*]/.test(t))) return fail('a window title is 2–60 characters, with no " or *');
      if (mockState.hardLockActive && (app.title !== '' || t === '')) return fail('hard lock is active'); // mirrors main process
      app.title = t;
      return commit();
    },

    async removeApp(exe) {
      if (mockState.hardLockActive) return fail('hard lock is active'); // mirrors main process
      mockState.apps = mockState.apps.filter((a) => a.exe !== exe);
      delete mockState.appUnlocks[exe];
      return commit();
    },

    // no gate in the preview: a click stands in for a finished stare
    async openAppGate(exe) {
      mockState.appUnlocks[exe] = Date.now() + mockState.settings.unlockMinutes * 60000;
      return commit();
    },

    async updateSite(host, patch) {
      if (mockState.hardLockActive) return fail('hard lock is active'); // mirrors main process
      const site = mockState.sites.find((s) => s.host === host);
      if (!site) return fail('unknown site');
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
        site.enabled = patch.enabled !== false;
      }
      const apply = (field, lo, hi) => {
        if (!patch || !Object.prototype.hasOwnProperty.call(patch, field)) return true;
        const v = patch[field];
        if (v == null) { site[field] = null; return true; } // null clears back to inherit
        const n = Number(v);
        if (!Number.isFinite(n)) return false;
        site[field] = Math.min(hi, Math.max(lo, n)); // clamped like the main process
        return true;
      };
      if (!apply('stareSeconds', 5, 600) || !apply('unlockMinutes', 1, 240)) return fail('invalid value');
      return commit();
    },

    async setSchedules(arr) {
      if (!Array.isArray(arr)) return fail('invalid schedules');
      // hard-lock nuance: existing rules are frozen, but pure additions pass
      if (mockState.hardLockActive) {
        const incoming = new Map(arr.map((r) => [r && r.id, r]));
        const intact = mockState.schedules.every((r) => incoming.has(r.id) && deepEq(incoming.get(r.id), r));
        if (!intact) return fail('hard lock is active');
      }
      mockState.schedules = arr.map((r) => ({
        id: String(r.id),
        days: (r.days || []).slice(),
        start: r.start,
        end: r.end,
        sites: r.sites == null ? null : r.sites,
      }));
      return commit();
    },

    // content filter — tightening always passes, loosening is refused under
    // hard lock (mirrors main process)
    async addKeyword(word) {
      const w = String(word == null ? '' : word).trim().toLowerCase().replace(/\s+/g, ' ');
      if (w.length < 2 || w.length > 40) return fail('a keyword is 2–40 characters');
      if (!mockState.keywords.includes(w)) mockState.keywords.push(w);
      return commit();
    },

    async removeKeyword(word) {
      if (mockState.hardLockActive) return fail('hard lock is active');
      mockState.keywords = mockState.keywords.filter((w) => w !== word);
      return commit();
    },

    async setAdultFilter(on) {
      if (!on && mockState.hardLockActive) return fail('hard lock is active');
      mockState.settings.adultFilter = !!on;
      return commit();
    },

    async setAutostart(on) {
      if (!on && mockState.hardLockActive) return fail('hard lock is active'); // mirrors main process
      mockState.settings.autostart = !!on;
      return commit();
    },

    async setSettings(partial) {
      if (mockState.hardLockActive) return fail('hard lock is active'); // refused entirely
      Object.assign(mockState.settings, partial || {});
      return commit();
    },

    // a site's gate; the doors' gates are opened by main, never from here
    async openGate(site) { recompute(); return { ok: true, state: snapshot() }; },

    // The preview can't open a kiosk wait room or run a stare, so asking to
    // open is treated as served: the wall opens at once. The real app gets
    // there only through the wait, "still want in?" and the stare.
    async beginDoor() {
      recompute();
      if (!mockState.hardLockActive) return fail('hard lock is not holding anything — there is nothing to open');
      if (mockState.openUntil > Date.now()) return fail('the wall is already open');
      if (mockState.opensToday >= mockState.settings.opensPerDay) return fail("today's opening is used");
      mockState.opensToday += 1;
      mockState.openUntil = Date.now() + mockState.settings.openMinutes * 60000;
      return commit();
    },

    async closeWallNow() {
      if (!(mockState.openUntil > Date.now())) return fail('the wall is not open');
      mockState.openUntil = 0;
      return commit();
    },

    // the phone — mirrors main: pairing tightens, unpairing is refused under
    // hard lock; the wait and the stare are treated as served, like the door above
    async pairPhone() {
      if (mockState.phone.serial) return fail('a phone is paired already');
      mockState.phone = { serial: 'DEMO0000001', adb: 'C:\\platform-tools\\adb.exe', model: 'Pixel_8', companion: false, storeMode: 'remove' };
      mockState.phoneUntil = 0;
      return commit();
    },
    async unpairPhone() {
      if (mockState.hardLockActive) return fail('hard lock is active');
      if (!mockState.phone.serial) return fail('no phone is paired');
      mockState.phone = { serial: '', adb: '', model: '', companion: false, storeMode: 'remove' };
      mockState.phoneUntil = 0;
      return commit();
    },
    async installPhoneApp() {
      if (!mockState.phone.serial) return fail('pair a phone first');
      mockState.phone.companion = true;
      return commit();
    },
    async usePhoneApp() {
      if (!mockState.phone.companion) return fail('the phone app has to be plugged in and holding first: tap START HOLDING on the phone');
      mockState.phone.storeMode = 'companion';
      return commit();
    },
    async usePhoneRemoval() {
      mockState.phone.storeMode = 'remove';
      return commit();
    },
    async beginPhoneWindow() {
      if (!mockState.phone.serial) return fail('pair a phone first');
      if (mockState.phoneUntil > Date.now()) return fail('the window is already open');
      if (mockState.settings.phoneOpensPerDay > 0 && mockState.phonesToday >= mockState.settings.phoneOpensPerDay) return fail("today's window is used");
      mockState.phonesToday += 1;
      mockState.phoneUntil = Date.now() + mockState.settings.phoneMinutes * 60000;
      return commit();
    },
    async closePhoneNow() {
      if (!(mockState.phoneUntil > Date.now())) return fail('the window is not open');
      mockState.phoneUntil = 0;
      return commit();
    },

    async requestSettings(reason) {
      recompute();
      if (!mockState.hardLockActive) return fail('hard lock is not holding anything — settings are already open');
      if (mockState.disarmRequest) return fail('a request is already pending');
      if (!String(reason == null ? '' : reason).trim()) return fail('write why the settings need to change');
      const now = Date.now();
      const ripeAt = now + mockState.settings.disarmDelayHours * 3600000;
      mockState.disarmRequest = { requestedAt: now, ripeAt, expiresAt: ripeAt + 60 * 60000 };
      return commit();
    },

    async cancelSettings() {
      if (!mockState.disarmRequest) return fail('no request is pending');
      mockState.disarmRequest = null;
      return commit();
    },

    // as if the stare were held: the settings window opens for 10 min
    async confirmSettings() {
      if (mockStage(mockState.disarmRequest, Date.now()) !== 'ready') return fail('settings access is not ready');
      mockState.disarmRequest = null;
      mockState.settingsUntil = Date.now() + 10 * 60000;
      return commit();
    },

    // preview can't open a real kiosk window, so it can't run a real session
    // either. To keep the CREDITS card demonstrable in a browser, treat a
    // "started" session as instantly completed and bank the full-completion
    // amount (floor(min*rate), capped by the daily room). The real app mints
    // credits only from main's authoritative timer — see settleCredits().
    async startMeditation(minutes) {
      const m = Math.round(Math.min(240, Math.max(1, Number(minutes) || mockState.settings.meditationMinutes)));
      mockState.settings.meditationMinutes = m;
      if (mockState.settings.mode === 'credit') {
        const capSec = mockState.settings.creditDailyCap * 60;
        const room = capSec > 0 ? Math.max(0, capSec - mockState.creditEarnedToday) : Infinity;
        const granted = Math.max(0, Math.min(Math.round(m * 60 * mockState.settings.creditEarnRate), room)); // seconds
        mockState.creditBalance += granted;
        mockState.creditEarnedToday += granted;
      }
      return commit();
    },

    async spendCredits(host, minutes) {
      if (mockState.settings.mode !== 'credit') return fail('not in credit mode');
      const site = mockState.sites.find((s) => s.host === host);
      if (!site) return fail('unknown site');
      if (site.enabled === false) return fail('site is off');
      if (mockState.unlocks[host] > Date.now()) return fail('already open');
      // amount is chosen (defaults to the credit-mode setting), NOT the timer-mode unlockMinutes
      const n = Number(minutes);
      const mins = Number.isFinite(n) && n >= 1 ? Math.round(Math.min(240, n)) : mockState.settings.creditSpendMinutes;
      const costSec = mins * 60;
      if (mockState.creditBalance < costSec) return fail('not enough credits — meditate to earn');
      mockState.creditBalance -= costSec;
      mockState.unlocks[host] = Date.now() + costSec * 1000;
      return commit();
    },

    // mirrors normalizeKasina() in state.js: field-by-field, junk dropped, and
    // NOT refused under hard lock (it eases nothing)
    async setKasina(patch) {
      const s = mockState.settings;
      const p = patch || {};
      if (p.kasinaOn != null) s.kasinaOn = !!p.kasinaOn;
      if (p.kasinaSize != null && p.kasinaSize !== '') {
        const n = Number(p.kasinaSize);
        if (Number.isFinite(n)) s.kasinaSize = Math.round(Math.min(160, Math.max(4, n)));
      }
      if (p.kasinaColor != null) {
        const c = String(p.kasinaColor).trim().toLowerCase();
        if (/^#[0-9a-f]{6}$/.test(c)) s.kasinaColor = c;
      }
      return commit();
    },

    // mirrors normalizeStyle() in state.js; not refused under hard lock either
    async setMeditationStyle(style) {
      const v = String(style == null ? '' : style).trim().toLowerCase();
      if (['void', 'chladni'].includes(v)) mockState.settings.meditationStyle = v;
      return commit();
    },

    // NOT refused under hard lock, same reasoning as setKasina above.
    async setRecordSessions(on) {
      mockState.settings.recordSessions = !!on;
      return commit();
    },

    async openRecordings() { return { ok: true }; }, // no filesystem in a plain-browser preview
    async openSessionLogs() { return { ok: true }; },

    async gateConfig() {
      const s = mockState.settings;
      return { ok: true, config: { requiredSeconds: s.requiredSeconds, disarmSeconds: s.disarmSeconds, sens: s.sens, recover: s.recover, softGrace: s.softGrace, ready: s.ready, shake: s.shake, hard: s.hard, backgroundMode: s.backgroundMode } };
    },

    onState(cb) { mockSubs.add(cb); return () => mockSubs.delete(cb); },
  };

  // Preview-only handle for walking the card through states that take hours
  // in real life (a ripe request, a running request), e.g.
  //   __mock.state.disarmRequest.ripeAt = Date.now() - 1; __mock.commit()
  window.__mock = { state: mockState, commit };

  const badge = document.getElementById('previewBadge');
  if (badge) badge.hidden = false;
}

/* ---------------------------- helpers ----------------------------- */

const $ = (id) => document.getElementById(id);

let current = null;

const flashTimers = new Map();

function flash(statusElId, msg, isOk) {
  const el = $(statusElId);
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('okmsg', !!isOk);
  const prev = flashTimers.get(el);
  if (prev) clearTimeout(prev); // one timer per status line
  flashTimers.set(el, setTimeout(() => {
    el.textContent = '';
    el.classList.remove('okmsg');
    flashTimers.delete(el);
  }, 3000));
}

// single funnel for every mutating call: render fresh state on ok,
// flash the refusal on the section's status line otherwise
async function mutate(promise, statusElId) {
  const res = await promise;
  if (res && res.ok) { render(res.state); return true; }
  flash(statusElId, (res && res.error) || 'request failed', false);
  return false;
}

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};

// Credits are stored in seconds; show them in a consistent min + sec form:
// "0m 30s", "10m 30s", "25m 00s" (seconds zero-padded so the readout doesn't jump).
function fmtDur(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m + 'm ' + String(s).padStart(2, '0') + 's';
}

// "21:34" and "Sat 21:34", for the doors' times
const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
// the weekday is pinned to English: it sits inside an English sentence
const dayTime = (ms) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short' }) + ' ' + clockTime(ms);

// the doors' tunables in the SETTINGS card; ids match the settings keys (and
// DOOR.range in state.js, which clamps them)
const DOOR_FIELDS = ['waitMinutes', 'openMinutes', 'opensPerDay', 'disarmDelayHours', 'phoneMinutes', 'phoneOpensPerDay'];

/* ---------------------------- rendering --------------------------- */

function render(payload) {
  current = payload;
  const credit = payload.settings.mode === 'credit';
  renderMode(payload);
  renderStatusStrip(payload);
  renderCredits(payload);
  renderSites(payload);
  renderApps(payload);
  renderPhone(payload);
  renderFilter(payload);
  renderStartup(payload);
  renderRules(payload);
  renderSettings(payload);
  renderCompanion(payload);
  renderHardLock(payload);

  // mode-gated visibility: credits only in credit mode; schedules and the
  // per-site stare default are classic-only (staring doesn't unlock in credit
  // mode, and every listed site already blocks all day, so schedules add nothing)
  $('credits').hidden = !credit;
  $('schedulesCard').hidden = credit;
  $('stareDefaultField').hidden = credit;

  const locked = !!payload.hardLockActive;
  $('siteLockNote').hidden = !locked;
  $('appLockNote').hidden = !locked;
  $('filterLockNote').hidden = !locked;
  $('startupLockNote').hidden = !locked;
  $('ruleLockNote').hidden = !locked;
  $('settingsLockNote').hidden = !locked;
  $('companionLockNote').hidden = !locked;
  $('creditLockNote').hidden = !(locked && credit);
}

function renderMode({ settings, hardLockActive }) {
  const credit = settings.mode === 'credit';
  $('modeTimer').classList.toggle('on', !credit);
  $('modeCredit').classList.toggle('on', credit);
  // hard lock pins you to the current mode — the switch is refused by the main
  // process anyway (settings:set), but disable it so the intent is visible
  $('modeTimer').disabled = !!hardLockActive;
  $('modeCredit').disabled = !!hardLockActive;
}

// live "10 min meditation → N min access" from whatever is in the rate box, so it
// tracks typing before SAVE
function updateCreditExample() {
  const rate = Number($('creditEarnRate').value) || 0;
  $('creditExample').textContent = '10 min meditation → ' + Math.floor(10 * rate) + ' min access';
}

function renderCredits(payload) {
  if (payload.settings.mode !== 'credit') return; // card is hidden; nothing to paint
  const { settings, creditBalance, creditEarnedToday, creditRemainingToday, hardLockActive } = payload;
  $('creditBalance').textContent = fmtDur(creditBalance);
  const cap = settings.creditDailyCap;
  $('creditEarnLine').textContent = cap > 0
    ? 'earned today ' + fmtDur(creditEarnedToday) + ' / ' + cap + ' min' + (creditRemainingToday === 0 ? ' — cap reached' : '')
    : 'earned today ' + fmtDur(creditEarnedToday) + ' · no daily cap';
  $('creditEarnRate').value = settings.creditEarnRate;
  $('creditDailyCap').value = settings.creditDailyCap;
  $('creditSpendMinutes').value = settings.creditSpendMinutes;
  updateCreditExample();
  const locked = !!hardLockActive;
  for (const id of ['creditEarnRate', 'creditDailyCap', 'creditSpendMinutes', 'saveCredits']) $(id).disabled = locked;
}

function renderStatusStrip({ sites, unlocks, hardLockActive, openUntil }) {
  const strip = $('statusStrip');
  const held = sites.filter((s) => s.enabled !== false);
  if (!held.length) {
    strip.textContent = sites.length ? 'the wall stands empty — every site is off' : 'the wall stands empty';
  } else {
    const now = Date.now();
    const open = held.filter((s) => unlocks[s.host] > now).length;
    const off = sites.length - held.length;
    const parts = [held.length + (held.length === 1 ? ' site held' : ' sites held')];
    if (openUntil > now) parts.push('all open until ' + clockTime(openUntil));
    else if (open > 0) parts.push(open + ' open');
    if (off > 0) parts.push(off + ' off');
    if (hardLockActive) parts.push('hard lock armed');
    strip.textContent = parts.join(' · ');
  }
  strip.classList.toggle('danger', !!hardLockActive);
}

// one compact per-site override input + bare unit letter; an empty value
// means "inherit the global default", shown dimmed via the placeholder
function siteTime(site, field, inherited, min, max, unit, hardLockActive) {
  const wrap = el('span', 'per');
  const input = document.createElement('input');
  input.type = 'number';
  input.min = min;
  input.max = max;
  if (site[field] != null) {
    input.value = site[field];
  } else {
    input.value = '';
    input.placeholder = inherited;
    input.classList.add('inherited');
  }
  input.disabled = !!hardLockActive;
  input.addEventListener('change', () => {
    const raw = input.value.trim();
    const patch = raw === '' ? { [field]: null } : { [field]: Number(raw) };
    mutate(window.wall.updateSite(site.host, patch), 'siteStatus')
      .then((ok) => { if (!ok && current) renderSites(current); }); // refused — restore the previous value
  });
  wrap.appendChild(input);
  wrap.appendChild(el('span', 'unit', unit));
  return wrap;
}

function renderSites({ sites, unlocks, blockedNow, settings, hardLockActive, creditBalance, openUntil }) {
  const list = $('siteList');
  list.textContent = '';
  if (!sites.length) {
    list.appendChild(el('li', 'empty', 'nothing is held — add a site above'));
    return;
  }
  const credit = settings.mode === 'credit';
  const now = Date.now();
  for (const site of sites) {
    const off = site.enabled === false;
    const li = el('li', 'site' + (off ? ' off' : ''));
    li.appendChild(el('span', 'host', site.host)); // hostname is user input — textContent only, never innerHTML

    // the door's opening opens every wall at once, so it counts like an unlock
    const expiry = Math.max(unlocks[site.host] || 0, openUntil || 0);
    const open = expiry > now;
    if (off) {
      li.appendChild(el('span', 'badge off', 'off'));
    } else if (open) {
      const mins = Math.max(1, Math.ceil((expiry - now) / 60000));
      li.appendChild(el('span', 'badge open', 'open ' + mins + 'm'));
    } else if (blockedNow.includes(site.host)) {
      li.appendChild(el('span', 'badge blocked', 'blocked'));
    }

    // The per-site time inputs are TIMER-mode config (stare length, unlock
    // length). Credit mode uses neither — the amount bought is the credit-mode
    // setting, chosen per purchase — so both are hidden there to avoid the
    // "paid 10m but the site is set to 5m" conflict.
    if (!credit) {
      li.appendChild(siteTime(site, 'stareSeconds', settings.requiredSeconds, 5, 600, 's', hardLockActive));
      li.appendChild(siteTime(site, 'unlockMinutes', settings.unlockMinutes, 1, 240, 'm', hardLockActive));
    }

    if (credit) {
      const amount = settings.creditSpendMinutes;    // the chosen buy amount, not any per-site limit
      const costSec = amount * 60;
      const spend = el('button', null, 'SPEND ' + amount + 'm');
      // can't spend on an off site, one already open, or when short on credits
      spend.disabled = off || open || creditBalance < costSec;
      spend.title = creditBalance < costSec ? 'not enough credits — meditate to earn' : '';
      spend.addEventListener('click', () => mutate(window.wall.spendCredits(site.host, amount), 'siteStatus'));
      li.appendChild(spend);
    } else {
      const stare = el('button', null, 'STARE');
      stare.disabled = off; // nothing to unlock on a site that never blocks
      stare.addEventListener('click', () => mutate(window.wall.openGate(site.host), 'siteStatus'));
      li.appendChild(stare);
    }

    // keeps the entry (host + overrides) instead of deleting it — "off" is
    // the undo for "on", not a lesser REMOVE
    const toggle = el('button', null, off ? 'ON' : 'OFF');
    toggle.disabled = !!hardLockActive;
    toggle.addEventListener('click', () => mutate(window.wall.updateSite(site.host, { enabled: off }), 'siteStatus'));
    li.appendChild(toggle);

    const remove = el('button', 'danger', 'REMOVE');
    remove.disabled = !!hardLockActive;
    remove.addEventListener('click', () => mutate(window.wall.removeSite(site.host), 'siteStatus'));
    li.appendChild(remove);

    list.appendChild(li);
  }
}

// Held apps: always a stare, in either mode — there is no spending on an app.
function renderApps({ apps, appUnlocks, blockedApps, hardLockActive, openUntil }) {
  const list = $('appList');
  list.textContent = '';
  const held = apps || [];
  if (!held.length) {
    list.appendChild(el('li', 'empty', 'no app is held'));
    return;
  }
  const now = Date.now();
  for (const app of held) {
    const li = el('li', 'site');
    const name = el('span', 'host', app.name); // from a file name — textContent only
    name.title = app.path;
    li.appendChild(name);

    const expiry = Math.max((appUnlocks || {})[app.exe] || 0, openUntil || 0);
    const open = expiry > now;
    if (open) {
      const mins = Math.max(1, Math.ceil((expiry - now) / 60000));
      li.appendChild(el('span', 'badge open', 'open ' + mins + 'm'));
    } else if ((blockedApps || []).includes(app.exe)) {
      li.appendChild(el('span', 'badge blocked', 'held'));
    }

    // the window-title pattern: closes a renamed copy. Frozen under hard lock,
    // except filling in an empty one (main enforces the same rule)
    const title = document.createElement('input');
    title.type = 'text';
    title.className = 'apptitle';
    title.maxLength = 60;
    title.value = app.title || '';
    title.placeholder = 'window title';
    title.title = 'closes any window whose title starts with this, while the app is held — empty turns it off';
    title.disabled = !!hardLockActive && !!app.title;
    title.addEventListener('change', () => {
      mutate(window.wall.setAppTitle(app.exe, title.value), 'appStatus')
        .then((ok) => { if (!ok && current) renderApps(current); }); // refused — restore the previous value
    });
    li.appendChild(title);

    const stare = el('button', null, 'STARE');
    stare.disabled = open;
    stare.addEventListener('click', () => mutate(window.wall.openAppGate(app.exe), 'appStatus'));
    li.appendChild(stare);

    const remove = el('button', 'danger', 'REMOVE');
    remove.disabled = !!hardLockActive;
    remove.addEventListener('click', () => mutate(window.wall.removeApp(app.exe), 'appStatus'));
    li.appendChild(remove);

    list.appendChild(li);
  }
}

// What the last sync saw, in the panel's voice. textContent only: a device model
// and adb's own words come from outside.
const PHONE_WORDS = {
  away: 'not plugged in',
  unauthorized: 'asking to allow USB debugging — accept it on the phone',
  offline: 'offline — unplug and replug it',
  unknown: 'plugged in, state unknown',
  held: 'Play Store off',
  open: 'Play Store on',
  opening: 'putting the Play Store back…',
  closing: 'taking the Play Store off…',
  'app-holds': 'Play Store on, held by the phone app',
};

const PHONE_APP_WORDS = {
  none: 'the phone app is not installed. it holds apps on the phone itself, cable or no cable.',
  noapk: "this copy of the Wall doesn't carry the phone app.",
  missing: 'installing the phone app…',
  silent: 'the phone app is not answering. setting it up again…',
  broken: 'something on the phone app was switched off. setting it up again…',
  unarmed: 'the phone app is installed. tap START HOLDING on the phone.',
  holding: 'the phone app is holding',
};

const HINT_REMOVE = "a paired phone keeps no Play Store. it comes back for a few minutes after a stare, then it is taken off again. it only works while the phone is plugged in with USB debugging on: if you unplug during a window, the store stays until the next time the phone is plugged in. typing adb commands by hand still works until you hold adb.exe in APPS (The Wall runs its own copy of it, so holding it doesn't get in its way).";
const HINT_APP = 'the Play Store stays on the phone, so a bank app keeps working, and the phone app asks for a stare before it opens. when the phone is plugged in, the Wall sends it your walled sites and hard lock, and keeps a copy of what it holds. if the app stops holding while plugged in, the store is taken off again by itself.';

function renderPhone(p) {
  const { phone, phoneStatus, phoneUntil, phoneOpensLeft, settings, hardLockActive } = p;
  const paired = !!(phone && phone.serial);
  const now = Date.now();
  const open = phoneUntil > now;
  const appMode = paired && phone.storeMode === 'companion';
  const app = (phoneStatus && phoneStatus.app) || { stage: 'none' };
  $('phonePairBtn').hidden = paired;
  $('phoneOpenBtn').hidden = !paired || open || appMode;
  $('phoneOpenBtn').disabled = phoneOpensLeft === 0; // null = no limit
  $('phoneCloseBtn').hidden = !open;
  $('phoneUnpairBtn').hidden = !paired;
  $('phoneUnpairBtn').disabled = !!hardLockActive;
  $('phoneLockNote').hidden = !(hardLockActive && paired);

  $('phoneAppRow').hidden = !paired;
  $('phoneInstallBtn').hidden = !paired || phone.companion === true || app.stage === 'noapk';
  $('phoneUseAppBtn').hidden = !paired || appMode || app.stage !== 'holding';
  $('phoneUseRemovalBtn').hidden = !appMode;
  $('phoneHint').textContent = appMode ? HINT_APP : HINT_REMOVE;

  let appLine = PHONE_APP_WORDS[app.stage] || app.stage;
  if (app.stage === 'holding' && Array.isArray(app.holds)) {
    appLine += ': ' + (app.holds.length ? app.holds.join(', ') : 'nothing yet');
    if (app.locked) appLine += ' · hard lock on';
  }
  if (phoneStatus && phoneStatus.appSeenAt) appLine += ' · last seen ' + clockTime(phoneStatus.appSeenAt);
  $('phoneAppLine').textContent = appLine;
  $('phoneAppLine').hidden = !paired;

  let line;
  if (!paired) {
    line = 'no phone is paired. plug it in with USB debugging on, then pair it: the Play Store is taken off at once.';
  } else {
    const stare = settings.disarmSeconds >= 60 ? Math.round(settings.disarmSeconds / 60) + ' min' : settings.disarmSeconds + 's';
    const stage = (phoneStatus && phoneStatus.stage) || 'unknown';
    line = (phone.model || phone.serial) + ' · ' + (PHONE_WORDS[stage] || stage);
    if (open) line += ' until ' + clockTime(phoneUntil) + '. it is taken off by itself.';
    else if (appMode) { /* the app's line says the rest */ }
    else if (phoneOpensLeft === 0) line += " · today's window is used.";
    else line += ' · ' + stare + ' stare · on for ' + settings.phoneMinutes + ' min' +
      (phoneOpensLeft == null ? '' : ' · ' + phoneOpensLeft + ' left today');
    if (phoneStatus && phoneStatus.error) line += ' · adb said: ' + phoneStatus.error;
  }
  $('phoneLine').textContent = line;
}

function renderStartup({ settings, hardLockActive }) {
  const box = $('autostart');
  box.checked = !!settings.autostart;
  box.disabled = !!hardLockActive && box.checked; // on is allowed under hard lock, off is not
}

function renderFilter({ keywords, settings, hardLockActive }) {
  const words = keywords || [];
  const adult = $('adultFilter');
  adult.checked = !!settings.adultFilter;
  adult.disabled = !!hardLockActive && adult.checked; // on is allowed under hard lock, off is not

  const list = $('wordList');
  list.textContent = '';
  if (!words.length) {
    list.appendChild(el('li', 'empty', 'no words — add one above'));
  }
  for (const word of words) {
    const li = el('li', 'site');
    li.appendChild(el('span', 'host', word)); // user input — textContent only
    const remove = el('button', 'danger', 'REMOVE');
    remove.disabled = !!hardLockActive;
    remove.addEventListener('click', () => mutate(window.wall.removeKeyword(word), 'filterStatus'));
    li.appendChild(remove);
    list.appendChild(li);
  }
}

const DAY_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S']; // index 0 = Sunday

function renderRules({ schedules, hardLockActive }) {
  const list = $('ruleList');
  list.textContent = '';
  if (!schedules.length) {
    list.appendChild(el('li', 'empty', 'no schedules — the list blocks all day'));
  }
  for (const rule of schedules) {
    const li = el('li', 'rule');

    const days = el('div', 'days');
    for (let i = 0; i < 7; i++) {
      const chip = el('button', 'day' + (rule.days.includes(i) ? ' on' : ''), DAY_LABELS[i]);
      chip.disabled = !!hardLockActive;
      if (hardLockActive) chip.style.opacity = '0.25'; // .day.on would beat button:disabled on specificity — dim explicitly
      chip.addEventListener('click', () => {
        const edited = schedules.map((r) => {
          if (r.id !== rule.id) return r;
          const d = r.days.includes(i)
            ? r.days.filter((x) => x !== i)
            : r.days.concat(i).sort((a, b) => a - b);
          return { ...r, days: d };
        });
        mutate(window.wall.setSchedules(edited), 'ruleStatus');
      });
      days.appendChild(chip);
    }
    li.appendChild(days);

    const wireTime = (value, key) => {
      const input = document.createElement('input');
      input.type = 'time';
      input.value = value;
      input.disabled = !!hardLockActive;
      input.addEventListener('change', () => {
        const edited = schedules.map((r) => (r.id === rule.id ? { ...r, [key]: input.value } : r));
        mutate(window.wall.setSchedules(edited), 'ruleStatus')
          .then((ok) => { if (!ok) input.value = value; }); // refused — revert the control
      });
      return input;
    };
    li.appendChild(wireTime(rule.start, 'start'));
    li.appendChild(el('span', null, '—'));
    li.appendChild(wireTime(rule.end, 'end'));

    // per-rule site subsets are a future feature — everything is "all sites" for now
    li.appendChild(el('span', 'scope', 'all sites'));

    const del = el('button', 'danger', 'DELETE');
    del.disabled = !!hardLockActive;
    del.addEventListener('click', () => {
      mutate(window.wall.setSchedules(schedules.filter((r) => r.id !== rule.id)), 'ruleStatus');
    });
    li.appendChild(del);

    list.appendChild(li);
  }
}

function renderSettings({ settings, hardLockActive }) {
  $('requiredSeconds').value = settings.requiredSeconds;
  $('unlockMinutes').value = settings.unlockMinutes;
  $('disarmSeconds').value = settings.disarmSeconds;
  for (const id of DOOR_FIELDS) $(id).value = settings[id];
  // the MEDITATION card is available under hard lock (a session is a timer, not
  // an easing), so its controls are set here but deliberately NOT added to the
  // disable list below
  $('medMinutes').value = settings.meditationMinutes;
  $('meditationStyle').value = settings.meditationStyle || 'void';
  $('kasinaOn').checked = !!settings.kasinaOn;
  $('kasinaSize').value = settings.kasinaSize;
  $('kasinaSizeVal').textContent = settings.kasinaSize + 'px';
  $('kasinaColor').value = settings.kasinaColor;
  $('recordSessions').checked = !!settings.recordSessions;
  $('sens').value = settings.sens;
  $('sensVal').textContent = Number(settings.sens).toFixed(2);
  $('shake').value = settings.shake;
  $('shakeVal').textContent = Number(settings.shake).toFixed(2);
  $('hard').checked = !!settings.hard;
  $('backgroundMode').value = settings.backgroundMode || 'auto';

  const locked = !!hardLockActive;
  for (const id of ['requiredSeconds', 'unlockMinutes', 'disarmSeconds', ...DOOR_FIELDS, 'sens', 'shake', 'hard', 'backgroundMode', 'saveSettings']) {
    $(id).disabled = locked;
  }
}

// just the "last seen" line — refreshed on the 30s timer without
// clobbering whatever the user has typed into the controls below
function renderCompanionStatus({ companionLastSeenMs }) {
  const line = $('companionStatus');
  line.classList.remove('okmsg', 'danger');
  if (companionLastSeenMs == null) {
    line.textContent = 'never checked in';
  } else if (companionLastSeenMs < 90000) {
    line.textContent = 'companion active — last seen ' + Math.floor(companionLastSeenMs / 1000) + 's ago';
    line.classList.add('okmsg');
  } else {
    line.textContent = 'companion silent for ' + Math.floor(companionLastSeenMs / 1000) + 's';
    line.classList.add('danger');
  }
}

function renderCompanion(payload) {
  renderCompanionStatus(payload);
  const { settings, hardLockActive } = payload;
  $('companionEnforcement').checked = !!settings.companionEnforcement;
  $('companionGraceSeconds').value = settings.companionGraceSeconds;

  const locked = !!hardLockActive;
  for (const id of ['companionEnforcement', 'companionGraceSeconds', 'saveCompanion']) {
    $(id).disabled = locked;
  }
}

// The hard-lock card: the lock itself, then its two doors. "Open the wall" is
// the same-day door (access only, never edits); "change settings" is the one
// that takes a day's notice. See "the door" in main.js.
function renderHardLock(p) {
  const { settings, hardLockActive } = p;
  $('hardlock').classList.toggle('active', !!hardLockActive);
  $('lockOff').hidden = !!settings.hardLock;
  $('lockOn').hidden = !settings.hardLock;
  if (!settings.hardLock) return;

  const now = Date.now();
  const wallOpen = p.openUntil > now;
  const settingsOpen = p.settingsUntil > now;

  $('lockState').textContent = settingsOpen ? 'SETTINGS OPEN · RE-ARMS ' + clockTime(p.settingsUntil)
    : hardLockActive ? 'HARD LOCK IS ON' : 'HARD LOCK IS ON · NOTHING HELD';
  // the plain off switch only works while the lock isn't holding (main refuses
  // it otherwise), which is exactly the settings window or an empty wall
  $('disarmBtn').hidden = !!hardLockActive;

  // --- open the wall ---
  $('doorBlock').hidden = !hardLockActive && !wallOpen;
  const left = p.opensLeftToday;
  const stare = settings.disarmSeconds >= 60 ? Math.round(settings.disarmSeconds / 60) + ' min' : settings.disarmSeconds + 's';
  let line;
  if (wallOpen) line = 'the wall is open until ' + clockTime(p.openUntil) + '. it closes by itself.';
  else if (p.doorStage) line = 'a request is running.';
  else if (left <= 0) line = "today's opening is used. credits still work, or tomorrow.";
  else line = settings.waitMinutes + ' min locked wait · ' + stare + ' stare · opens ' + settings.openMinutes + ' min · ' + left + ' left today';
  $('doorLine').textContent = line;
  $('doorBtn').hidden = wallOpen;
  $('doorBtn').disabled = !!p.doorStage || left <= 0;
  $('closeNowBtn').hidden = !wallOpen;

  // --- change settings ---
  const stage = p.disarmStage;
  const req = p.disarmRequest;
  $('settingsBlock').hidden = !hardLockActive && !settingsOpen;
  if (settingsOpen) {
    $('settingsLine').textContent = 'edit anything until ' + clockTime(p.settingsUntil) +
      '. turning hard lock off here is permanent; otherwise it re-arms by itself.';
  } else if (stage === 'pending' && req) {
    $('settingsLine').textContent = 'requested. ready ' + dayTime(req.ripeAt) + ', then open for 1 hour to confirm with a stare.';
  } else if (stage === 'ready' && req) {
    $('settingsLine').textContent = 'ready now. confirm before ' + clockTime(req.expiresAt) + ' or the request expires.';
  } else {
    $('settingsLine').textContent = 'needs ' + settings.disarmDelayHours + 'h notice: ask now, then confirm with a stare within the hour it becomes ready.';
  }
  const asking = !settingsOpen && (stage === 'none' || stage === 'expired');
  $('settingsAsk').hidden = !asking;
  $('settingsReqBtn').textContent = 'REQUEST · READY IN ' + settings.disarmDelayHours + 'H';
  $('settingsPending').hidden = settingsOpen || asking;
  $('settingsConfirmBtn').hidden = stage !== 'ready';
}

/* ----------------------------- wiring ----------------------------- */

async function addSiteFromInput() {
  const input = $('addInput');
  if (!input.value.trim()) return;
  const ok = await mutate(window.wall.addSite(input.value), 'siteStatus');
  if (ok) input.value = '';
}

async function addWordFromInput() {
  const input = $('wordInput');
  if (!input.value.trim()) return;
  const ok = await mutate(window.wall.addKeyword(input.value), 'filterStatus');
  if (ok) input.value = '';
}

async function armHardLock() {
  const input = $('armInput');
  if (input.value !== 'HOLD') {
    flash('lockStatus', 'type HOLD to arm', false);
    return;
  }
  input.value = '';
  const ok = await mutate(window.wall.setSettings({ hardLock: true }), 'lockStatus');
  if (ok) flash('lockStatus', 'armed', true);
}

function wireStatic() {
  $('addBtn').addEventListener('click', addSiteFromInput);
  $('addInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') addSiteFromInput(); });

  // main opens the file picker; a cancel comes back ok with nothing added
  $('appAddBtn').addEventListener('click', () => mutate(window.wall.addApp(), 'appStatus'));

  $('wordBtn').addEventListener('click', addWordFromInput);
  $('wordInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') addWordFromInput(); });
  $('adultFilter').addEventListener('change', async (e) => {
    const ok = await mutate(window.wall.setAdultFilter(e.target.checked), 'filterStatus');
    if (!ok && current) renderFilter(current); // refused — put the box back
  });
  $('autostart').addEventListener('change', async (e) => {
    const box = e.target;
    box.disabled = true; // registering the tasks takes a second or two
    const ok = await mutate(window.wall.setAutostart(box.checked), 'startupStatus');
    if (current) renderStartup(current); // re-enables, and puts the box back if refused
    if (ok) flash('startupStatus', box.checked ? 'on — starts at login' : 'off', true);
  });

  $('addRule').addEventListener('click', () => {
    if (!current) return; // additions stay allowed under hard lock
    const edited = current.schedules.concat({
      id: crypto.randomUUID(),
      days: [1, 2, 3, 4, 5],
      start: '09:00',
      end: '18:00',
      sites: null,
    });
    mutate(window.wall.setSchedules(edited), 'ruleStatus');
  });

  // mode switch — refused by the main process while hard lock is active, which
  // lands on the status line
  $('modeTimer').addEventListener('click', () => mutate(window.wall.setSettings({ mode: 'classic' }), 'modeStatus'));
  $('modeCredit').addEventListener('click', () => mutate(window.wall.setSettings({ mode: 'credit' }), 'modeStatus'));

  $('creditEarnRate').addEventListener('input', updateCreditExample); // live example, no round trip
  $('saveCredits').addEventListener('click', async () => {
    const partial = {
      creditEarnRate: Number($('creditEarnRate').value),
      creditDailyCap: Number($('creditDailyCap').value),
      creditSpendMinutes: Number($('creditSpendMinutes').value),
    };
    const ok = await mutate(window.wall.setSettings(partial), 'creditStatus');
    if (ok) flash('creditStatus', 'saved', true);
  });

  $('sens').addEventListener('input', () => { $('sensVal').textContent = Number($('sens').value).toFixed(2); });
  $('shake').addEventListener('input', () => { $('shakeVal').textContent = Number($('shake').value).toFixed(2); });

  $('saveSettings').addEventListener('click', async () => {
    // recover/softGrace/ready/hardLock are owned elsewhere, companion settings by
    // the companion card — never sent from this form
    const partial = {
      requiredSeconds: Number($('requiredSeconds').value),
      unlockMinutes: Number($('unlockMinutes').value),
      disarmSeconds: Number($('disarmSeconds').value),
      ...Object.fromEntries(DOOR_FIELDS.map((id) => [id, Number($(id).value)])),
      sens: Number($('sens').value),
      shake: Number($('shake').value),
      hard: $('hard').checked,
      backgroundMode: $('backgroundMode').value,
    };
    const ok = await mutate(window.wall.setSettings(partial), 'settingsStatus');
    if (ok) flash('settingsStatus', 'saved', true);
  });

  $('saveCompanion').addEventListener('click', async () => {
    const partial = {
      companionEnforcement: $('companionEnforcement').checked,
      companionGraceSeconds: Number($('companionGraceSeconds').value),
    };
    const ok = await mutate(window.wall.setSettings(partial), 'companionStatusLine');
    if (ok) flash('companionStatusLine', 'saved', true);
  });

  // Kasina controls: no SAVE button — the card has none, and these are the same
  // knobs the session itself exposes, so they apply the moment you move them.
  // A refusal would only come from the main process, and it has none for this
  // channel (see meditation:kasina), so the status line stays quiet in practice.
  const saveKasina = (patch) => mutate(window.wall.setKasina(patch), 'medStatus');

  $('kasinaOn').addEventListener('change', () => saveKasina({ kasinaOn: $('kasinaOn').checked }));

  $('kasinaSize').addEventListener('input', () => {
    $('kasinaSizeVal').textContent = $('kasinaSize').value + 'px'; // live readout, no round trip
  });
  // sizing a dot that is off is a dead end, so it comes on with the change —
  // visibly, since the checkbox is right there
  $('kasinaSize').addEventListener('change', () => {
    saveKasina({ kasinaSize: Number($('kasinaSize').value), kasinaOn: true });
  });

  // Chromium fires change continuously while the OS picker is open; one write
  // per pick is plenty.
  let colorTimer = null;
  $('kasinaColor').addEventListener('change', () => {
    if (colorTimer) clearTimeout(colorTimer);
    colorTimer = setTimeout(() => saveKasina({ kasinaColor: $('kasinaColor').value, kasinaOn: true }), 250);
  });

  // Style — applies immediately like the kasina, on its own channel for the
  // same reason (see meditation:style in main.js).
  $('meditationStyle').addEventListener('change', () => {
    mutate(window.wall.setMeditationStyle($('meditationStyle').value), 'medStatus');
  });

  // Recording toggle — same "no SAVE button, applies immediately" pattern as
  // the kasina controls above, on its own channel for the same reason.
  $('recordSessions').addEventListener('change', () => {
    mutate(window.wall.setRecordSessions($('recordSessions').checked), 'medStatus');
  });
  $('openRecordings').addEventListener('click', () => window.wall.openRecordings());
  $('openSessionLogs').addEventListener('click', () => window.wall.openSessionLogs());

  $('beginMed').addEventListener('click', async () => {
    const minutes = Number($('medMinutes').value);
    const ok = await mutate(window.wall.startMeditation(minutes), 'medStatus');
    if (ok) flash('medStatus', 'session started — rest your eyes on the void', true);
  });

  $('armBtn').addEventListener('click', armHardLock);
  $('armInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') armHardLock(); });

  // the same-day door: the wait room takes the screen from here
  $('doorBtn').addEventListener('click', () => mutate(window.wall.beginDoor(), 'lockStatus'));
  $('closeNowBtn').addEventListener('click', async () => {
    const ok = await mutate(window.wall.closeWallNow(), 'lockStatus');
    if (ok) flash('lockStatus', 'closed', true);
  });

  // the phone: a stare, no wait room — main opens the gate
  $('phonePairBtn').addEventListener('click', () => mutate(window.wall.pairPhone(), 'phoneMsg'));
  $('phoneUnpairBtn').addEventListener('click', () => mutate(window.wall.unpairPhone(), 'phoneMsg'));
  $('phoneOpenBtn').addEventListener('click', () => mutate(window.wall.beginPhoneWindow(), 'phoneMsg'));
  $('phoneInstallBtn').addEventListener('click', () => mutate(window.wall.installPhoneApp(), 'phoneMsg'));
  $('phoneUseAppBtn').addEventListener('click', () => mutate(window.wall.usePhoneApp(), 'phoneMsg'));
  $('phoneUseRemovalBtn').addEventListener('click', () => mutate(window.wall.usePhoneRemoval(), 'phoneMsg'));
  $('phoneCloseBtn').addEventListener('click', async () => {
    const ok = await mutate(window.wall.closePhoneNow(), 'phoneMsg');
    if (ok) flash('phoneMsg', 'taking it off', true);
  });

  // settings access: a reason now, a stare a day later
  $('settingsReqBtn').addEventListener('click', async () => {
    const ok = await mutate(window.wall.requestSettings($('settingsReason').value), 'lockStatus');
    if (ok) {
      $('settingsReason').value = '';
      flash('lockStatus', 'requested — the reason is saved with your door notes', true);
    }
  });
  $('settingsCancelBtn').addEventListener('click', () => mutate(window.wall.cancelSettings(), 'lockStatus'));
  $('settingsConfirmBtn').addEventListener('click', async () => {
    const ok = await mutate(window.wall.confirmSettings(), 'lockStatus');
    if (ok) flash('lockStatus', 'the gate is open — go hold it', true);
  });

  $('disarmBtn').addEventListener('click', () => {
    // when the main process refuses (the lock is holding), the message lands on the status line
    mutate(window.wall.setSettings({ hardLock: false }), 'lockStatus');
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  wireStatic();
  const res = await window.wall.getState();
  if (res && res.ok) render(res.state);
  window.wall.onState(render);
  // badge countdowns, the companion "last seen" line and the doors' times age
  // without any state change — refresh just those from the last payload
  setInterval(() => {
    if (!current) return;
    renderSites(current);
    renderApps(current);
    renderPhone(current);
    renderCompanionStatus(current);
    renderHardLock(current);
  }, 30000);
});
