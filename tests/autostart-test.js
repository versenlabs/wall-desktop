// Tests for autostart.js — the PowerShell that registers the two scheduled
// tasks, and the locale-proof reading of a task's enabled state. Pure string
// checks: nothing here touches Task Scheduler.
const {
  TASKS, WATCHDOG_MINUTES, AUTOSTART_FLAG, TASK_SDDL,
  registerScript, unregisterScript, taskEnabledInXml,
} = require('../autostart');

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

const DEV = {
  exe: 'C:\\Users\\Example User\\Code\\wall-desktop\\node_modules\\electron\\dist\\electron.exe',
  args: ['C:\\Users\\Example User\\Code\\wall-desktop'],
  cwd: 'C:\\Users\\Example User\\Code\\wall-desktop',
};
const s = registerScript(DEV);

// --- 1. the launch ------------------------------------------------------------
check('runs the exe', s.includes(`-Execute '${DEV.exe}'`));
check('each argument double-quoted (paths with spaces), flag last',
  s.includes(`-Argument '"${DEV.args[0]}" "${AUTOSTART_FLAG}"'`));
check('working directory set', s.includes(`-WorkingDirectory '${DEV.cwd}'`));
check('packaged build: the flag alone',
  registerScript({ exe: 'C:\\Apps\\The Wall.exe', args: [], cwd: 'C:\\Apps' })
    .includes(`-Argument '"${AUTOSTART_FLAG}"'`));
const quoted = registerScript({ exe: "C:\\O'Brien\\The Wall.exe", args: [], cwd: "C:\\O'Brien" });
check("an apostrophe in a path is doubled for PowerShell", quoted.includes("-Execute 'C:\\O''Brien\\The Wall.exe'"));

// --- 2. the task settings that keep it alive ----------------------------------
check('elevated, so no UAC at login', s.includes('-RunLevel Highest'));
check('only while the user is logged on', s.includes('-LogonType Interactive'));
check('no 72h execution limit — the app IS the running instance', s.includes('-ExecutionTimeLimit ([TimeSpan]::Zero)'));
check('starts and keeps running on battery',
  s.includes('-AllowStartIfOnBatteries') && s.includes('-DontStopIfGoingOnBatteries'));
check('a running instance is never doubled', s.includes('-MultipleInstances IgnoreNew'));
check('stops on the first error', s.startsWith("$ErrorActionPreference = 'Stop'"));

// --- 3. the two triggers --------------------------------------------------------
check('logon task registered by name', s.includes(`-TaskName '${TASKS.logon}'`));
check('logon trigger for this user', s.includes('New-ScheduledTaskTrigger -AtLogOn -User $user'));
check('watchdog task registered by name', s.includes(`-TaskName '${TASKS.watchdog}'`));
check('watchdog repeats every few minutes', s.includes(`-RepetitionInterval (New-TimeSpan -Minutes ${WATCHDOG_MINUTES})`));
check('watchdog repeats forever (no duration given)', !s.includes('RepetitionDuration'));
check('re-registering replaces (and re-enables) the old task', (s.match(/-Force/g) || []).length === 2);

// --- 4. removal -----------------------------------------------------------------
const u = unregisterScript();
check('removes both tasks', u.includes(`'${TASKS.logon}'`) && u.includes(`'${TASKS.watchdog}'`));
check('removing a missing task is not an error', (u.match(/-ErrorAction SilentlyContinue/g) || []).length === 2);

// --- 5. enabled state from XML (schtasks' text output is localised) ------------
const xml = (settingsBody) =>
  `<?xml version="1.0" encoding="UTF-16"?>\r\r\n<Task><Triggers><TimeTrigger><Enabled>true</Enabled></TimeTrigger></Triggers>` +
  `<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>${settingsBody}</Settings></Task>`;
check('no <Enabled> in Settings reads as enabled', taskEnabledInXml(xml('')) === true);
check('<Enabled>false</Enabled> reads as disabled', taskEnabledInXml(xml('<Enabled>false</Enabled>')) === false);
check('a trigger-level Enabled is not the task', taskEnabledInXml(
  '<Task><Triggers><Enabled>false</Enabled></Triggers><Settings></Settings></Task>') === true);
check('empty/junk reads as not healthy', taskEnabledInXml('') === false && taskEnabledInXml(null) === false);

// --- 6. only an elevated admin can manage the tasks -----------------------------
const aces = TASK_SDDL.match(/\([^)]*\)/g) || [];
const ace = (sid) => aces.find((a) => a.endsWith(`;;;${sid})`));
check('the permissions are locked on both tasks',
  Object.values(TASKS).every((n) => s.includes(`GetTask('${n}').SetSecurityDescriptor('${TASK_SDDL}', 0)`)));
check('locked after both are registered (-Force resets permissions)',
  s.lastIndexOf('Register-ScheduledTask') < s.indexOf('SetSecurityDescriptor'));
check('nothing inherited', TASK_SDDL.startsWith('D:P('));
check('SYSTEM and elevated admins keep full control', ace('SY') === '(A;;FA;;;SY)' && ace('BA') === '(A;;FA;;;BA)');
check('a signed-in user can only read', ace('AU') === '(A;;FR;;;AU)');
check("the owner can't rewrite the permissions", ace('OW') === '(A;;FR;;;OW)');
check('no other entries', aces.length === 4 && !/\(D;/.test(TASK_SDDL));

console.log(failures ? `\n${failures} FAILED` : '\nall autostart tests passed');
process.exit(failures ? 1 : 0);
