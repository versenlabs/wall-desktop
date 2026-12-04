// Every local module the app requires must be in electron-builder's file list,
// or the installed app dies at start while the dev checkout runs fine.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const listed = new Set(pkg.build.files);
const covered = (rel) => listed.has(rel) || [...listed].some((g) => g.endsWith('/**/*') && rel.startsWith(g.slice(0, -4)));

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

const seen = new Set();
const queue = [pkg.main || 'main.js'];
while (queue.length) {
  const rel = queue.shift();
  if (seen.has(rel)) continue;
  seen.add(rel);
  check(`${rel} is packaged`, covered(rel));
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
    let dep = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
    if (!dep.endsWith('.js') && !dep.endsWith('.json')) dep += '.js';
    if (fs.existsSync(path.join(ROOT, dep))) queue.push(dep);
    else check(`${rel} requires ${m[1]}, which exists`, false);
  }
}

if (failures) { console.log(`${failures} FAILURES`); process.exit(1); }
console.log(`ALL PASS — all ${seen.size} modules the app loads are in the installer`);
