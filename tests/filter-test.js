// Tests for the content filter: keyword normalisation (state.js), the
// extension's matcher and resolver parsing (../wall-extension/filter.js — a
// sibling clone, loaded as a plain CommonJS file), and hard lock treating a
// non-empty filter as "something blocked" (extracted from main.js like
// tests/blocklist-toggle-test.js does).
//
// The rule under test is "judge intent, not mentions": a word in the hostname
// or in a query value (a search) is a hit; the same word in a path is not.
const fs = require('node:fs');
const path = require('node:path');
const { normalizeKeyword, normalizeKeywords, DEFAULTS } = require('../state');

// The extension lives in its own repo; clone it next to this one to run these.
const FILTER = path.join(__dirname, '..', '..', 'wall-extension', 'filter.js');
if (!fs.existsSync(FILTER)) {
  console.log('SKIP — clone wall-extension next to wall-desktop to run the filter tests');
  process.exit(0);
}
const { keywordHit, familyQueryUrl, parseFamilyAnswer, skipAdultCheck } = require(FILTER);

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

// --- 1. keyword normalisation ------------------------------------------------
check('lowercased and trimmed', normalizeKeyword('  PoRn ') === 'porn');
check('inner whitespace collapsed', normalizeKeyword('free   porn') === 'free porn');
check('a single letter is refused', normalizeKeyword('x') === null);
check('too long is refused', normalizeKeyword('a'.repeat(41)) === null);
check('40 chars is allowed', normalizeKeyword('a'.repeat(40)) === 'a'.repeat(40));
check('non-strings are refused', normalizeKeyword(42) === null && normalizeKeyword(null) === null);
check('list: deduped after normalising, junk dropped',
  JSON.stringify(normalizeKeywords(['porn', 'PORN', ' nsfw', 7, '', 'x', null])) === '["porn","nsfw"]');
check('list: non-array is empty', normalizeKeywords('porn').length === 0);
check('fresh install: no words, adult check off',
  DEFAULTS.keywords.length === 0 && DEFAULTS.settings.adultFilter === false);

// --- 2. what a keyword catches -----------------------------------------------
const W = ['porn', 'nsfw', 'free cams'];
check('google search', keywordHit('https://www.google.com/search?q=porn+videos', W) === 'porn');
check('bing search', keywordHit('https://www.bing.com/search?q=NSFW&form=QBLH', W) === 'nsfw');
check('duckduckgo search', keywordHit('https://duckduckgo.com/?q=porn&ia=web', W) === 'porn');
check('youtube search', keywordHit('https://www.youtube.com/results?search_query=nsfw+compilation', W) === 'nsfw');
check('reddit search', keywordHit('https://www.reddit.com/search/?q=porn', W) === 'porn');
check('percent-encoded query', keywordHit('https://www.google.com/search?q=%50orn', W) === 'porn');
check('multi-word keyword across a + in the query',
  keywordHit('https://www.google.com/search?q=free+cams+tonight', W) === 'free cams');
check('word inside the hostname', keywordHit('https://www.youporn.com/', W) === 'porn');
check('word as a subdomain', keywordHit('https://nsfw.example.com/x', W) === 'nsfw');

// --- 3. what a keyword lets through ------------------------------------------
check('wikipedia article that mentions it', keywordHit('https://en.wikipedia.org/wiki/Pornography', W) === null);
check('news path that mentions it', keywordHit('https://www.bbc.co.uk/news/porn-age-checks-123', W) === null);
check('a fragment is not a query', keywordHit('https://example.com/page#porn', W) === null);
check('an innocent search', keywordHit('https://www.google.com/search?q=weather+paris', W) === null);
check('no keywords, no hits', keywordHit('https://www.youporn.com/', []) === null);
check('non-http(s) is ignored', keywordHit('chrome://settings/?q=porn', W) === null);
check('watching a youtube video', keywordHit('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLx&t=42s', W) === null);
check('a page title is not a search',
  keywordHit('https://en.wikipedia.org/w/index.php?title=Pornography&action=history', W) === null);

// --- 3b. a link inside a query is judged as a link, not as search text -------
// Redirects carry their destination in the query. The destination's PATH must
// stay out of it, or every redirect to an article that mentions the word walls.
check('google result redirect to an article',
  keywordHit('https://www.google.com/url?q=https://en.wikipedia.org/wiki/Pornography&sa=U', W) === null);
check('youtube description link to an article',
  keywordHit('https://www.youtube.com/redirect?q=https://plato.stanford.edu/entries/pornography-censorship/', W) === null);
check('percent-encoded redirect to an article',
  keywordHit('https://www.google.com/url?q=https%3A%2F%2Fen.wikipedia.org%2Fwiki%2FPornography', W) === null);
check('scheme-less redirect to an article',
  keywordHit('https://out.example.com/?u=en.wikipedia.org/wiki/Pornography', W) === null);
check('relative "next" path after a login',
  keywordHit('https://accounts.example.com/login?next=/wiki/Pornography', W) === null);
check('redirect to a porn host is still a hit',
  keywordHit('https://www.google.com/url?q=https://www.youporn.com/watch/123', W) === 'porn');
check('redirect to a search is still a hit',
  keywordHit('https://www.google.com/url?q=https://www.bing.com/search?q=nsfw', W) === 'nsfw');
check('a search that merely looks like a domain is judged as one',
  keywordHit('https://www.google.com/search?q=pornhub.com/', W) === 'porn');
check('junk url is ignored', keywordHit('not a url', W) === null);

// --- 4. the resolver's answer (real AdGuard responses captured 2026-10-04) ---
const ADULT = {"Question":[{"name":"pornhub.com.","type":1}],"Answer":[{"name":"pornhub.com.","data":"94.140.14.35","TTL":3600,"type":1,"class":1}],"Extra":null,"TC":false,"RD":true,"RA":true,"AD":false,"CD":false,"Status":0};
const AD = {"Question":[{"name":"doubleclick.net.","type":1}],"Answer":[{"name":"doubleclick.net.","data":"0.0.0.0","TTL":3600,"type":1,"class":1}],"Extra":null,"TC":false,"RD":true,"RA":true,"AD":false,"CD":false,"Status":0};
const LIBRARY = {"Question":[{"name":"annas-archive.gd.","type":1}],"Answer":[{"name":"annas-archive.gd.","data":"186.2.165.77","TTL":60,"type":1,"class":1}],"Extra":null,"TC":false,"RD":true,"RA":true,"AD":false,"CD":false,"Status":0};
// What Cloudflare's family resolver said about the same library — the reason it was dropped.
const CLOUDFLARE_FILTERED = {"Status":0,"TC":false,"RD":true,"RA":true,"AD":false,"CD":false,"Question":[{"name":"annas-archive.gd","type":1}],"Answer":[{"name":"annas-archive.gd","type":1,"TTL":60,"data":"0.0.0.0"}],"Comment":["EDE(17): Filtered"]};
check('the adult address reads as adult', parseFamilyAnswer(ADULT) === true);
check('an ad block (0.0.0.0) is not adult', parseFamilyAnswer(AD) === false);
check("Anna's Archive reads as clean", parseFamilyAnswer(LIBRARY) === false);
check("Cloudflare's catch-all 0.0.0.0 is not adult", parseFamilyAnswer(CLOUDFLARE_FILTERED) === false);
check('NXDOMAIN (no Answer) reads as clean', parseFamilyAnswer({ Status: 3 }) === false);
check('junk reads as clean', parseFamilyAnswer(null) === false && parseFamilyAnswer('x') === false);
check('query url names the host and asks for A',
  familyQueryUrl('pornhub.com') === 'https://family.adguard-dns.com/resolve?name=pornhub.com&type=A');

// --- 5. hosts never sent to the resolver -------------------------------------
check('localhost skipped', skipAdultCheck('localhost'));
check('IPv4 skipped', skipAdultCheck('192.168.1.10'));
check('IPv6 literal skipped', skipAdultCheck('[::1]'));
check('dev suffix skipped', skipAdultCheck('app.localhost') && skipAdultCheck('wall.test'));
check('single-label host skipped', skipAdultCheck('intranet'));
check('a real domain is asked about', !skipAdultCheck('example.com'));

// --- 6. hard lock counts the filter as "something blocked" -------------------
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
const code = `
  const desiredBlockedSet = () => new Set(state.__blocked || []);
  const walledSet = desiredBlockedSet; // hard lock measures the walls; no unlocks in these cases
  ${extractFunction('filterActive')}
  ${extractFunction('hardLockActive')}
  module.exports = { hardLockActive };
`;
const lockFor = (state) => {
  const mod = { exports: {} };
  new Function('module', 'state', code)(mod, state);
  return mod.exports.hardLockActive();
};
check('armed, nothing blocked, no filter → not active',
  lockFor({ keywords: [], settings: { hardLock: true, adultFilter: false } }) === false);
check('armed with keywords → active',
  lockFor({ keywords: ['porn'], settings: { hardLock: true, adultFilter: false } }) === true);
check('armed with the adult check → active',
  lockFor({ keywords: [], settings: { hardLock: true, adultFilter: true } }) === true);
check('not armed with keywords → not active',
  lockFor({ keywords: ['porn'], settings: { hardLock: false, adultFilter: true } }) === false);
check('legacy state without keywords still works',
  lockFor({ settings: { hardLock: true }, __blocked: ['x.com'] }) === true);

console.log(failures ? `\n${failures} FAILED` : '\nall filter tests passed');
process.exit(failures ? 1 : 0);
