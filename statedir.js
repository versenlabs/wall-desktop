'use strict';

// Where an INSTALLED Wall keeps state.json, its logs and its own copy of adb:
// %ProgramData%\The Wall, locked so only SYSTEM and administrators can write.
//
// Why not %APPDATA%: the Wall runs elevated and runs its adb copy from this
// folder. In a folder the user can write, anything running as the user could
// swap that exe (or edit state.json) and have it run as admin on the next sync.
// ProgramData is also one place for every account, so a UAC prompt answered
// with another admin's credentials still finds the same state.
//
// secureStateDir() runs at every elevated start, before anything is read:
//  - a junction or symlink planted at the path is removed (it would redirect
//    elevated writes anywhere);
//  - a folder that already existed but isn't owned by Administrators or SYSTEM
//    was made by someone else: everything in it is deleted (a planted
//    state.json could point the phone sync at any program);
//  - the owner becomes Administrators, inheritance is cut, and the ACL is set to
//    SYSTEM + Administrators full, Users read, OWNER RIGHTS read (so ownership
//    alone grants no write), then every child is reset to inherit it.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SID = {
  SYSTEM: 'S-1-5-18',
  ADMINS: 'S-1-5-32-544',
  USERS: 'S-1-5-32-545',
  OWNER_RIGHTS: 'S-1-3-4',
};
const TRUSTED_OWNERS = new Set([SID.SYSTEM, SID.ADMINS]);

function packagedStateDir(env = process.env) {
  return path.join(env.ProgramData || 'C:\\ProgramData', 'The Wall');
}

// The owner's SID, '' when unknown. SIDs, not names: names are translated
// ("Administrateurs" on a French Windows).
function ownerSid(dir, run = spawnSync) {
  const quoted = "'" + dir.replace(/'/g, "''") + "'";
  const ps = `(Get-Acl -LiteralPath ${quoted}).GetOwner([System.Security.Principal.SecurityIdentifier]).Value`;
  const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { encoding: 'utf8', windowsHide: true });
  return r && r.status === 0 ? String(r.stdout || '').trim() : '';
}

function icaclsSteps(dir) {
  return [
    [dir, '/setowner', '*' + SID.ADMINS, '/T', '/C', '/Q'],
    [dir, '/inheritance:r', '/grant:r',
      `*${SID.SYSTEM}:(OI)(CI)F`, `*${SID.ADMINS}:(OI)(CI)F`,
      `*${SID.USERS}:(OI)(CI)RX`, `*${SID.OWNER_RIGHTS}:(OI)(CI)RX`, '/C', '/Q'],
  ];
}

// Returns { ok, steps: [what happened...], errors: [...] }. Never throws.
function secureStateDir(dir, { run = spawnSync, fsx = fs } = {}) {
  const steps = [];
  const errors = [];
  try {
    let st = null;
    try { st = fsx.lstatSync(dir); } catch { /* not there yet */ }

    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      // fs.rmSync without recursive removes the link itself, never its target
      fsx.rmSync(dir, { force: true });
      steps.push(st.isSymbolicLink() ? 'removed a link planted at the state path' : 'removed a file planted at the state path');
      st = null;
    }

    if (st) {
      const owner = ownerSid(dir, run);
      if (!TRUSTED_OWNERS.has(owner)) {
        // Nothing in it can be trusted: a planted state.json could name any
        // program as the phone tool. Start from an empty folder.
        fsx.rmSync(dir, { recursive: true, force: true });
        steps.push(`owner was ${owner || 'unknown'}: folder emptied and made again`);
      }
    }

    fsx.mkdirSync(dir, { recursive: true });

    for (const args of icaclsSteps(dir)) {
      const r = run('icacls', args, { windowsHide: true, encoding: 'utf8' });
      if (!r || r.status !== 0) errors.push(`icacls ${args[1]} failed (${r ? r.status : 'no result'})`);
    }
    // Children inherit the new ACL. An empty folder has no children, which
    // icacls reports as an error, so only run it when there is something.
    if (fsx.readdirSync(dir).length > 0) {
      const r = run('icacls', [path.join(dir, '*'), '/reset', '/T', '/C', '/Q'], { windowsHide: true, encoding: 'utf8' });
      if (!r || r.status !== 0) errors.push(`icacls /reset failed (${r ? r.status : 'no result'})`);
    }
    steps.push('locked: SYSTEM and Administrators write, Users read');
  } catch (e) {
    errors.push(String((e && e.message) || e));
  }
  return { ok: errors.length === 0, steps, errors };
}

module.exports = { packagedStateDir, secureStateDir, ownerSid, icaclsSteps, SID };
