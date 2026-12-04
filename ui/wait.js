/* THE WAIT — the door's wait room. Plain browser script (no modules).
   Main owns every timer and every decision (see "the door" in main.js); this
   page writes, counts down, and answers. Closing it is main's job too. */

'use strict';

const $ = (id) => document.getElementById(id);
const text = $('text');
const clockEl = $('clock');
const notnow = $('notnow');

let cfg = null;
let stage = 'waiting';
let savedText = '';
let saveTimer = null;
let busy = false; // an answer is on its way; ignore further clicks

function fmtLeft(ms) {
  return ms <= 60000 ? 'under a minute' : Math.ceil(ms / 60000) + ' min';
}

function fmtStare(seconds) {
  return seconds >= 60 ? Math.round(seconds / 60) + ' min' : seconds + 's';
}

// Every save sends the whole text: main rewrites the note from it, so a power
// cut keeps everything up to the last save.
function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 1500);
  tick();
}

async function save() {
  saveTimer = null;
  const value = text.value;
  if (value === savedText) return;
  const res = await window.wall.doorWrite(value);
  if (res && res.ok) savedText = value;
  tick();
}

function tick() {
  if (!cfg) return;
  const now = Date.now();
  const saved = text.value && text.value === savedText ? ' · saved' : '';
  if (stage === 'waiting') {
    clockEl.textContent = fmtLeft(cfg.ripeAt - now) + ' left in the wait' + saved;
  } else {
    clockEl.textContent = 'the wait is over' + saved;
    $('answerLeft').textContent = 'this question closes in ' + fmtLeft(cfg.answerBy - now);
  }
}

function showAsk() {
  stage = 'ripe';
  $('ask').hidden = false;
  notnow.hidden = true; // "no" says the same thing now
  $('askLine').textContent = 'the stare (' + fmtStare(cfg.stareSeconds) + '), then the wall opens for ' + cfg.openMinutes + ' min.';
  tick();
}

function stopSaving() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
}

async function decline() {
  if (busy) return;
  busy = true;
  stopSaving();
  await window.wall.doorDecline(text.value); // main ends the request and closes this room
}

async function accept() {
  if (busy) return;
  busy = true;
  stopSaving();
  $('yesBtn').disabled = true;
  $('noBtn').disabled = true;
  const res = await window.wall.doorAccept(text.value); // main closes this room and opens the gate
  if (!res || !res.ok) {
    busy = false;
    $('yesBtn').disabled = false;
    $('noBtn').disabled = false;
    $('answerLeft').textContent = (res && res.error) || 'that did not go through';
  }
}

async function init() {
  const res = await window.wall.doorConfig();
  if (!res || !res.ok) {
    clockEl.textContent = 'no request is open';
    return;
  }
  cfg = res.config;
  if (cfg.backgroundMode === 'light') document.documentElement.classList.add('lit');
  // a reloaded room picks up where it was
  text.value = cfg.text || '';
  savedText = text.value;
  if (cfg.stage === 'ripe') showAsk();
  tick();
  setInterval(tick, 5000);
  text.focus();
}

text.addEventListener('input', scheduleSave);
notnow.addEventListener('click', (e) => { e.preventDefault(); decline(); });
$('noBtn').addEventListener('click', decline);
$('yesBtn').addEventListener('click', accept);

// Main tells us when the wait is served. Before init has its config, init
// will read stage 'ripe' from main itself, so there is nothing to do here.
window.wall.onDoorRipe(() => { if (cfg) showAsk(); });

init().catch((err) => {
  console.error('wait room init error', err);
  clockEl.textContent = 'init error';
});
