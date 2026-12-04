// Owns ONE managed section of the Windows hosts file, between marker lines.
// Everything outside the markers is never touched.
const fs = require('node:fs');
const { execFile } = require('node:child_process');

const HOSTS_PATH = 'C:\\Windows\\System32\\drivers\\etc\\hosts';
const MARK_BEGIN = '# wall-desktop begin';
const MARK_END = '# wall-desktop end';

// hosts has no wildcards: cover the bare domain plus common prefixes, but if
// the user blocked a specific subdomain (3+ labels), block only that host.
function entriesFor(site) {
  if (site.split('.').length > 2) return [site];
  return [site, `www.${site}`, `m.${site}`, `mobile.${site}`];
}

function buildSection(sites) {
  const lines = [MARK_BEGIN];
  for (const site of [...sites].sort()) {
    for (const host of entriesFor(site)) lines.push(`0.0.0.0 ${host}`);
  }
  lines.push(MARK_END);
  return lines.join('\r\n');
}

function readHostsFile() {
  return fs.readFileSync(HOSTS_PATH, 'utf8');
}

// Split the file into { before, section, after }. If the marker pair is
// well-formed, `section` is the managed text (markers included). A stray
// begin-or-end marker without its partner is treated as OUR line to remove,
// but nothing else is — never delete user content outside a well-formed pair.
function splitManaged(text) {
  const lines = text.split(/\r?\n/);
  const b = lines.findIndex((l) => l.trim() === MARK_BEGIN);
  const e = lines.findIndex((l) => l.trim() === MARK_END);
  if (b !== -1 && e !== -1 && e > b) {
    return {
      before: lines.slice(0, b),
      section: lines.slice(b, e + 1),
      after: lines.slice(e + 1),
    };
  }
  // malformed or absent: drop any stray marker lines, keep everything else
  const kept = lines.filter((l) => l.trim() !== MARK_BEGIN && l.trim() !== MARK_END);
  return { before: kept, section: null, after: [] };
}

function readManagedSection() {
  try {
    const { section } = splitManaged(readHostsFile());
    return section ? section.join('\r\n') : null;
  } catch {
    return null;
  }
}

async function applyBlockedSites(sites) {
  const text = readHostsFile(); // throws if unreadable — caller surfaces it
  const { before, section, after } = splitManaged(text);
  const desired = sites.length ? buildSection(sites) : null;
  const current = section ? section.join('\r\n') : null;
  if (desired === current) return { changed: false };

  // reassemble: original content (trimmed of trailing blank run), one blank
  // line, then the managed section, then whatever followed the old section
  const rest = [...before, ...after];
  while (rest.length && rest[rest.length - 1].trim() === '') rest.pop();
  const parts = desired === null ? [...rest, ''] : [...rest, '', desired, ''];
  fs.writeFileSync(HOSTS_PATH, parts.join('\r\n'));
  return { changed: true };
}

function flushDns() {
  return new Promise((resolve) => {
    execFile('ipconfig', ['/flushdns'], (err) => {
      if (err) console.warn('flushdns failed:', err.message);
      resolve();
    });
  });
}

module.exports = { HOSTS_PATH, applyBlockedSites, flushDns, readManagedSection };
