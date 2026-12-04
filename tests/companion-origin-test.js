// The local server answers the companion extension and local scripts only.
// A web page can reach 127.0.0.1 as well, so it must be refused before any
// route runs: no blocklist read, no gate opened.
process.env.WALL_COMPANION_PORT = '18737';
const http = require('node:http');
const { startCompanionServer } = require('../companion');

let fails = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) fails++; };

let gates = 0;
const server = startCompanionServer({
  getPayload: () => ({ sites: [{ host: 'secret.example' }], settings: {} }),
  openGate: () => { gates++; return { ok: true }; },
  openAppGate: () => ({ ok: true }),
  spendCredits: () => ({ ok: true }),
  onHeartbeat: () => {},
});

function call(method, path, headers = {}, body) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: 18737, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', (e) => resolve({ status: 0, body: String(e) }));
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  await new Promise((r) => setTimeout(r, 200));
  const json = { 'Content-Type': 'application/json' };

  let r = await call('GET', '/state');
  check('a local program (no Origin) reads the state', r.status === 200 && r.body.includes('secret.example'));

  r = await call('GET', '/state', { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' });
  check('the Chrome extension reads the state', r.status === 200);

  r = await call('GET', '/state', { Origin: 'moz-extension://1b2c3d4e-0000-4000-8000-123456789abc' });
  check('a Firefox extension reads the state', r.status === 200);

  r = await call('GET', '/state', { Origin: 'https://evil.example' });
  check('a web page cannot read the blocklist', r.status === 403 && !r.body.includes('secret.example'));

  r = await call('OPTIONS', '/gate', { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' });
  check('a web page fails the preflight', r.status === 403);

  r = await call('POST', '/gate', { ...json, Origin: 'https://evil.example' }, JSON.stringify({ site: 'secret.example' }));
  check('a web page cannot open a gate', r.status === 403 && gates === 0);

  r = await call('GET', '/state', { Origin: 'null' });
  check('a sandboxed page (Origin: null) is refused', r.status === 403);

  r = await call('GET', '/state', { Host: 'rebind.evil.example:18737' });
  check('a rebound hostname is refused', r.status === 403);

  r = await call('GET', '/state', { Host: 'localhost:18737' });
  check('localhost by name is fine', r.status === 200);

  server.close();
  if (fails) { console.log(`${fails} FAILED`); process.exit(1); }
  console.log('ALL PASS — only the extension and local programs get answers');
})();
