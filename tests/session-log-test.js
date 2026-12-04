// Tests for the meditation session log's gatekeeper, cleanLogEvent() in
// main.js. The meditation view and the style frame inside it send events that
// end up on disk; main treats them as untrusted page data, so only known event
// names and short primitive fields may pass. Extracted from main.js the same
// way the other suites do, since main.js itself needs Electron to load.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function extractFunction(name) {
  const start = SRC.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`function ${name} not found`);
  let i = SRC.indexOf('{', start), depth = 0;
  for (; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return SRC.slice(start, i);
}
const setLine = SRC.match(/const MED_LOG_EVENTS = new Set\([^)]*\);/);
if (!setLine) throw new Error('MED_LOG_EVENTS not found');

const sandbox = {};
vm.runInNewContext(`${setLine[0]}\n${extractFunction('cleanLogEvent')}\nthis.clean = cleanLogEvent;`, sandbox);
const clean = sandbox.clean;

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };
const json = (x) => JSON.stringify(x);

// --- 1. the events the view and the style actually send pass through --------
check('a noticing passes with its fields',
  json(clean({ ev: 'notice', phase: 'steady', glow: 0.12, held: 301.5 }))
    === json({ ev: 'notice', data: { phase: 'steady', glow: 0.12, held: 301.5 } }));
check('a phase change passes', clean({ ev: 'phase', from: 'steady', to: 'drifting' }).data.to === 'drifting');
check('a drift peak passes', clean({ ev: 'phase', from: 'drifting', to: 'steady', peak: 0.8 }).data.peak === 0.8);
check('a control key passes', clean({ ev: 'control', key: 'a' }).data.key === 'a');
check('a light flip keeps its boolean', clean({ ev: 'light', lit: false }).data.lit === false);
check('a tide passes', clean({ ev: 'tide', i: 12, dur: 10.8, sigh: true, dir: 'in' }).data.sigh === true);
check('the froth passes', clean({ ev: 'froth', i: 12 }).data.i === 12);
check('a retune passes whole',
  json(clean({ ev: 'retune', m: 4, n: 6, a: 0.8, b: -0.6, ratio: '2:3', fold: 2 }).data)
    === json({ m: 4, n: 6, a: 0.8, b: -0.6, ratio: '2:3', fold: 2 }));

// --- 2. unknown or malformed events are dropped whole ------------------------
check('an unknown event name is dropped', clean({ ev: 'session', minutes: 10 }) === null);
check('an end event cannot be forged', clean({ ev: 'end', reason: 'done' }) === null);
check('no event name is dropped', clean({ phase: 'steady' }) === null);
check('null is dropped', clean(null) === null);
check('a string is dropped', clean('notice') === null);
check('an array is dropped', clean(['notice']) === null);

// --- 3. fields are cut down to short primitives ------------------------------
check('the renderer cannot set its own timestamp', !('t' in clean({ ev: 'notice', t: -5 }).data));
check('objects are dropped', !('x' in clean({ ev: 'notice', x: { a: 1 } }).data));
check('arrays are dropped', !('x' in clean({ ev: 'notice', x: [1, 2] }).data));
check('NaN is dropped', !('glow' in clean({ ev: 'notice', glow: NaN }).data));
check('Infinity is dropped', !('glow' in clean({ ev: 'notice', glow: Infinity }).data));
check('long strings are cut to 40', clean({ ev: 'notice', phase: 'x'.repeat(500) }).data.phase.length === 40);
check('odd key names are dropped', Object.keys(clean({ ev: 'notice', 'a b': 1, __proto__x: 2, ok: 3 }).data).join() === 'ok');
{
  const many = { ev: 'notice' };
  for (let i = 0; i < 30; i++) many['k' + String.fromCharCode(97 + (i % 26)) + (i >= 26 ? 'z' : '')] = i;
  check('at most twelve fields are kept', Object.keys(clean(many).data).length === 12);
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
