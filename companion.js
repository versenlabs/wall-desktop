'use strict';

const http = require('http');

// Fixed port the extension expects; overridable only for isolated testing.
const COMPANION_PORT = Number(process.env.WALL_COMPANION_PORT) || 8737;
const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 4 * 1024;
const SITE_RE = /^[a-z0-9.-]+$/i;
const { EXE_RE } = require('./apps');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// The extension only ever sees these fields; main.js payload() is a superset
// (full settings, schedules, ...) that must not leak onto the wire. The credit
// fields are the block page's whole reason to differ: mode picks stare-vs-spend,
// creditBalance shows what's affordable, creditSpendMinutes seeds the amount.
function slim(fullPayload) {
  const p = fullPayload || {};
  const settings = (p.settings && typeof p.settings === 'object') ? p.settings : {};
  return {
    // state.sites may carry per-site objects ({host, stareSeconds,
    // unlockMinutes}); the extension's contract stays a plain hostname list.
    sites: Array.isArray(p.sites)
      ? p.sites.map((s) => (typeof s === 'string' ? s : s && s.host)).filter(Boolean)
      : [],
    blockedNow: Array.isArray(p.blockedNow) ? p.blockedNow : [],
    unlocks: p.unlocks && typeof p.unlocks === 'object' ? p.unlocks : {},
    hardLockActive: Boolean(p.hardLockActive),
    // content filter: matched by the extension against hostname + query values
    keywords: Array.isArray(p.keywords) ? p.keywords.filter((w) => typeof w === 'string') : [],
    adultFilter: settings.adultFilter === true,
    mode: settings.mode === 'credit' ? 'credit' : 'classic',
    creditBalance: Number.isFinite(p.creditBalance) ? p.creditBalance : 0, // seconds
    creditSpendMinutes: Number.isFinite(settings.creditSpendMinutes) ? settings.creditSpendMinutes : 15,
  };
}

// Who may talk to this server. A web page open in any browser can reach
// 127.0.0.1 too, so without this any site could read the blocklist or open
// gates. Allowed: the companion extension (chrome-extension:// or
// moz-extension://) and local programs that send no Origin at all
// (app-gate.ps1). The Host check stops DNS rebinding, where a page's own
// hostname is made to resolve to 127.0.0.1.
const EXTENSION_ORIGIN_RE = /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/i;

function trustedCaller(req, port = COMPANION_PORT) {
  const host = String(req.headers.host || '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  return EXTENSION_ORIGIN_RE.test(origin);
}

function sendJson(res, status, obj) {
  res.writeHead(status, Object.assign({}, CORS_HEADERS, {
    'Content-Type': 'application/json',
  }));
  res.end(JSON.stringify(obj));
}

function startCompanionServer({ getPayload, openGate, openAppGate, spendCredits, onHeartbeat }) {
  const clients = new Set(); // live /events responses
  let pingTimer = null;

  const currentSlim = () => {
    try { return slim(getPayload()); } catch { return slim(null); }
  };

  function stopPingIfIdle() {
    if (clients.size === 0 && pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function writeToAll(message) {
    for (const res of clients) {
      if (res.destroyed || res.writableEnded) {
        clients.delete(res);
        continue;
      }
      try { res.write(message); } catch { clients.delete(res); }
    }
    stopPingIfIdle();
  }

  function startPing() {
    if (pingTimer || clients.size === 0) return;
    pingTimer = setInterval(() => writeToAll(': ping\n\n'), 25000);
    if (pingTimer.unref) pingTimer.unref();
  }

  function handleEvents(req, res) {
    res.writeHead(200, Object.assign({}, CORS_HEADERS, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
    }));
    res.write('data: ' + JSON.stringify(currentSlim()) + '\n\n');
    clients.add(res);
    startPing();
    res.on('close', () => {
      clients.delete(res);
      stopPingIfIdle();
    });
  }

  function readBody(req, cb) {
    let size = 0;
    let done = false;
    const chunks = [];
    const finish = (err, raw) => {
      if (done) return;
      done = true;
      cb(err, raw);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        finish(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => finish(new Error('could not read body')));
  }

  function handleGate(req, res) {
    readBody(req, (err, raw) => {
      if (err) return sendJson(res, 400, { ok: false, error: err.message });
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { ok: false, error: 'invalid JSON' });
      }
      const site = body && body.site;
      if (typeof site !== 'string' || site.length === 0 || site.length > 253 || !SITE_RE.test(site)) {
        return sendJson(res, 400, { ok: false, error: 'invalid site' });
      }
      try {
        openGate(site);
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: String((e && e.message) || e) });
      }
    });
  }

  // A held app was launched: app-gate.ps1 (run by Windows in its place) asks
  // for its stare gate. Main decides whether the name is held at all.
  function handleAppGate(req, res) {
    readBody(req, (err, raw) => {
      if (err) return sendJson(res, 400, { ok: false, error: err.message });
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { ok: false, error: 'invalid JSON' });
      }
      const exe = body && body.exe;
      if (typeof exe !== 'string' || !EXE_RE.test(exe) || typeof openAppGate !== 'function') {
        return sendJson(res, 400, { ok: false, error: 'invalid exe' });
      }
      Promise.resolve()
        .then(() => openAppGate(exe))
        .then(() => sendJson(res, 200, { ok: true }))
        .catch((e) => sendJson(res, 400, { ok: false, error: String((e && e.message) || e) }));
    });
  }

  function handleSpend(req, res) {
    readBody(req, (err, raw) => {
      if (err) return sendJson(res, 400, { ok: false, error: err.message });
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { ok: false, error: 'invalid JSON' });
      }
      const site = body && body.site;
      if (typeof site !== 'string' || site.length === 0 || site.length > 253 || !SITE_RE.test(site)) {
        return sendJson(res, 400, { ok: false, error: 'invalid site' });
      }
      // minutes is optional; main clamps and defaults it to the credit-mode setting
      const minutes = (body && body.minutes != null) ? Number(body.minutes) : undefined;
      if (typeof spendCredits !== 'function') {
        return sendJson(res, 400, { ok: false, error: 'spending unavailable' });
      }
      Promise.resolve()
        .then(() => spendCredits(site, minutes))
        .then((result) => {
          const r = result || {};
          if (r.ok) sendJson(res, 200, { ok: true, minutes: r.minutes });
          else sendJson(res, 200, { ok: false, error: r.error || 'spend failed' });
        })
        .catch((e) => sendJson(res, 400, { ok: false, error: String((e && e.message) || e) }));
    });
  }

  function handleHeartbeat(req, res) {
    // No body is required; whatever arrives is ignored but drained so the
    // socket stays clean. A heartbeat failure must never take the server down.
    req.resume();
    req.on('error', () => {});
    req.on('end', () => {
      try { if (onHeartbeat) onHeartbeat(); } catch {}
      sendJson(res, 200, { ok: true });
    });
  }

  function route(req, res) {
    if (!trustedCaller(req)) return sendJson(res, 403, { ok: false });
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    const path = (req.url || '').split('?')[0];
    if (req.method === 'GET' && path === '/state') return sendJson(res, 200, currentSlim());
    if (req.method === 'GET' && path === '/events') return handleEvents(req, res);
    if (req.method === 'POST' && path === '/gate') return handleGate(req, res);
    if (req.method === 'POST' && path === '/app-gate') return handleAppGate(req, res);
    if (req.method === 'POST' && path === '/spend') return handleSpend(req, res);
    if (req.method === 'POST' && path === '/heartbeat') return handleHeartbeat(req, res);
    sendJson(res, 404, { ok: false });
  }

  const server = http.createServer((req, res) => {
    try {
      route(req, res);
    } catch (e) {
      // Last line of defense: a companion bug must never crash the app.
      try { sendJson(res, 400, { ok: false, error: String((e && e.message) || e) }); } catch {}
    }
  });

  const api = {
    broadcast(fullPayload) {
      if (clients.size === 0) return;
      writeToAll('data: ' + JSON.stringify(slim(fullPayload)) + '\n\n');
    },
    close() {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      for (const res of clients) {
        try { res.end(); } catch {}
      }
      clients.clear();
      try { server.close(); } catch {}
    },
  };

  server.on('error', (err) => {
    // A taken port (or any listen failure) is non-fatal: hosts-file blocking
    // keeps enforcing and the extension fails open, so we just go quiet.
    console.warn('[companion] server disabled:', err && err.message ? err.message : err);
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    for (const res of clients) { try { res.end(); } catch {} }
    clients.clear();
    api.broadcast = () => {};
    api.close = () => {};
  });

  server.listen(COMPANION_PORT, HOST);

  return api;
}

module.exports = { COMPANION_PORT, startCompanionServer, trustedCaller };
