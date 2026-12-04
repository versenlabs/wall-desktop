'use strict';

// Autostart at login, and relaunch if killed — two Windows scheduled tasks.
//
//  - "The Wall" runs at logon. It is a scheduled task rather than a Run key or
//    a Startup shortcut because those start the app UNelevated, and the hosts
//    file needs admin: that would be a UAC prompt at every login. A task with
//    RunLevel Highest starts elevated with no prompt.
//  - "The Wall watchdog" runs every WATCHDOG_MINUTES while you're logged on. If
//    the app is already up, the launch loses the single-instance lock and exits
//    at once (main.js ignores the second-instance ping for AUTOSTART_FLAG). If
//    it was killed — Task Manager, a crash — this is what brings it back.
//
// A deliberate tray Quit (refused under hard lock) DISABLES the watchdog, and
// every launch re-registers both tasks, which re-enables it. So a quit holds
// until the next login or manual start; a kill does not.
//
// Both tasks share one action, launched with AUTOSTART_FLAG so the app starts
// silently in the tray. ExecutionTimeLimit is zero because the app IS the
// task's running instance — the default (72h) would kill it on day three — and
// the battery switches stop a laptop from refusing to start or stopping it.

const { execFile, spawnSync } = require('node:child_process');

const TASKS = { logon: 'The Wall', watchdog: 'The Wall watchdog' };
const WATCHDOG_MINUTES = 5;
const AUTOSTART_FLAG = '--autostart';

// Who may manage the two tasks once they're registered: SYSTEM and an
// ELEVATED admin get everything, any signed-in user gets read (so health checks
// and Task Scheduler still show them), nothing else. An unelevated process,
// even one running as this same user, can't end, disable, change or delete
// them: `schtasks /end` from a normal shell used to stop the app in one line.
// OW (owner rights) is held to read too, or the owner could simply rewrite
// this list. P protects it from inherited entries.
const TASK_SDDL = 'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;AU)(A;;FR;;;OW)';

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

// The task hands -Argument to the process as one command line, so each
// argument carries its own double quotes (paths with spaces — see
// relaunchElevated in main.js for the same trap).
function commandLine(args) {
  return args.map((a) => `"${a}"`).join(' ');
}

// launch = { exe, args, cwd }: how to start this app (main.js launchSpec()).
function registerScript(launch) {
  const argument = commandLine([...(launch.args || []), AUTOSTART_FLAG]);
  return [
    "$ErrorActionPreference = 'Stop'",
    '$user = "$env:USERDOMAIN\\$env:USERNAME"',
    '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries ' +
      '-ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable',
    '$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest',
    `$action = New-ScheduledTaskAction -Execute ${psQuote(launch.exe)} -Argument ${psQuote(argument)} ` +
      `-WorkingDirectory ${psQuote(launch.cwd)}`,
    `Register-ScheduledTask -TaskName ${psQuote(TASKS.logon)} -Action $action ` +
      '-Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -Principal $principal -Settings $settings -Force | Out-Null',
    // no -RepetitionDuration: an empty duration repeats indefinitely
    `$every = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes ${WATCHDOG_MINUTES})`,
    `Register-ScheduledTask -TaskName ${psQuote(TASKS.watchdog)} -Action $action ` +
      '-Trigger $every -Principal $principal -Settings $settings -Force | Out-Null',
    // -Force re-registers with the default permissions, so the lock goes back
    // on every time, after both tasks exist
    '$scheduler = New-Object -ComObject Schedule.Service',
    '$scheduler.Connect()',
    ...Object.values(TASKS).map((name) =>
      `$scheduler.GetFolder('\\').GetTask(${psQuote(name)}).SetSecurityDescriptor(${psQuote(TASK_SDDL)}, 0)`),
  ].join('\n');
}

function unregisterScript() {
  return Object.values(TASKS)
    .map((name) => `Unregister-ScheduledTask -TaskName ${psQuote(name)} -Confirm:$false -ErrorAction SilentlyContinue`)
    .join('\n');
}

// -EncodedCommand (UTF-16LE base64) sidesteps every layer of quoting between
// Node, cmd and PowerShell. Progress records are silenced because PowerShell
// serialises them to stderr as CLIXML, which would bury the one line that
// matters; a failure is reported as its bare exception message, in UTF-8 so a
// localised one ("Accès refusé.") survives the trip back to Node.
function runPowerShell(script) {
  const wrapped = [
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'try {',
    script,
    '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
  ].join('\n');
  const encoded = Buffer.from(wrapped, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 30000 },
      (err, _stdout, stderr) => {
        if (!err) return resolve({ ok: true });
        const msg = String(stderr || err.message || err).split(/\r?\n/).find((l) => l.trim()) || 'failed';
        resolve({ ok: false, error: msg.trim() });
      });
  });
}

function registerAutostart(launch) { return runPowerShell(registerScript(launch)); }
function unregisterAutostart() { return runPowerShell(unregisterScript()); }

// Synchronous on purpose: called on the way out of a tray Quit, where an async
// call would race the process exit.
function pauseWatchdog() {
  return spawnSync('schtasks', ['/Change', '/TN', TASKS.watchdog, '/DISABLE'],
    { windowsHide: true, stdio: 'ignore' }).status === 0;
}

// schtasks prints status text in the system language ("Prêt", "Désactivé"), so
// health is read from the task XML instead. A disabled task carries
// <Enabled>false</Enabled> in its <Settings>; an enabled one omits it.
function taskEnabledInXml(xml) {
  const settings = String(xml || '').match(/<Settings>[\s\S]*?<\/Settings>/);
  return !!settings && !/<Enabled>\s*false\s*<\/Enabled>/i.test(settings[0]);
}

function queryTask(name) {
  return new Promise((resolve) => {
    execFile('schtasks', ['/Query', '/TN', name, '/XML'], { windowsHide: true, timeout: 15000 },
      (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

// true when both tasks exist and are enabled
async function autostartHealthy() {
  for (const name of Object.values(TASKS)) {
    const xml = await queryTask(name);
    if (!xml || !taskEnabledInXml(xml)) return false;
  }
  return true;
}

module.exports = {
  TASKS, WATCHDOG_MINUTES, AUTOSTART_FLAG, TASK_SDDL,
  registerScript, unregisterScript, taskEnabledInXml,
  registerAutostart, unregisterAutostart, pauseWatchdog, autostartHealthy,
};
