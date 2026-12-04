// Tests for normalizeKasina() in state.js — the one place the kasina disc's
// values are validated. Two surfaces write them (the control panel before a
// session, the meditation view during one), and the second one is writing while
// someone is sitting in front of the result: the rule that matters is that a
// bad value is DROPPED, never defaulted, so nothing can blank or resize the
// disc out from under a session.
const { normalizeKasina, KASINA, DEFAULTS } = require('../state');

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + name); if (!cond) failures++; };

const CURRENT = { kasinaOn: true, kasinaSize: 40, kasinaColor: '#5c7cfa' };
const norm = (patch, current = CURRENT) => normalizeKasina(patch, current);

// --- 1. absent keys are untouched --------------------------------------------
check('an empty patch changes nothing', JSON.stringify(norm({})) === JSON.stringify(CURRENT));
check('null patch changes nothing', JSON.stringify(norm(null)) === JSON.stringify(CURRENT));
check('undefined patch changes nothing', JSON.stringify(norm(undefined)) === JSON.stringify(CURRENT));
check('a one-field patch touches one field',
  norm({ kasinaSize: 24 }).kasinaColor === '#5c7cfa' && norm({ kasinaSize: 24 }).kasinaOn === true);

// --- 2. the toggle -----------------------------------------------------------
check('off is off', norm({ kasinaOn: false }).kasinaOn === false);
check('truthy junk is on', norm({ kasinaOn: 'yes' }).kasinaOn === true);
check('falsy junk is off', norm({ kasinaOn: 0 }).kasinaOn === false);
check('a missing toggle keeps the current one',
  norm({ kasinaOn: undefined }, { ...CURRENT, kasinaOn: true }).kasinaOn === true);

// --- 3. size: clamped, integral, junk dropped --------------------------------
check('a plain size passes through', norm({ kasinaSize: 24 }).kasinaSize === 24);
check('a huge size clamps to the max', norm({ kasinaSize: 9999 }).kasinaSize === KASINA.maxSize);
check('a tiny size clamps to the min', norm({ kasinaSize: 0 }).kasinaSize === KASINA.minSize);
check('a negative size clamps to the min', norm({ kasinaSize: -40 }).kasinaSize === KASINA.minSize);
check('a fractional size rounds', norm({ kasinaSize: 20.6 }).kasinaSize === 21);
check('a numeric string is accepted', norm({ kasinaSize: '32' }).kasinaSize === 32);
check('NaN leaves the size alone', norm({ kasinaSize: NaN }).kasinaSize === 40);
check('a word leaves the size alone', norm({ kasinaSize: 'big' }).kasinaSize === 40);
check('null leaves the size alone', norm({ kasinaSize: null }).kasinaSize === 40);
check('Infinity leaves the size alone', norm({ kasinaSize: Infinity }).kasinaSize === 40);

// --- 4. colour: #rrggbb only -------------------------------------------------
check('a hex colour passes through', norm({ kasinaColor: '#ffd08a' }).kasinaColor === '#ffd08a');
check('a hex colour is lowercased', norm({ kasinaColor: '#FFD08A' }).kasinaColor === '#ffd08a');
check('surrounding space is trimmed', norm({ kasinaColor: '  #ffd08a ' }).kasinaColor === '#ffd08a');
check('shorthand hex is refused', norm({ kasinaColor: '#fff' }).kasinaColor === '#5c7cfa');
check('a bare hex is refused', norm({ kasinaColor: 'ffd08a' }).kasinaColor === '#5c7cfa');
check('a css name is refused', norm({ kasinaColor: 'red' }).kasinaColor === '#5c7cfa');
check('rgb() is refused', norm({ kasinaColor: 'rgb(255,0,0)' }).kasinaColor === '#5c7cfa');
check('an injection attempt is refused',
  norm({ kasinaColor: 'red; background: url(x)' }).kasinaColor === '#5c7cfa');
check('null leaves the colour alone', norm({ kasinaColor: null }).kasinaColor === '#5c7cfa');
check('too many digits are refused', norm({ kasinaColor: '#ffd08a1' }).kasinaColor === '#5c7cfa');

// --- 5. the defaults are themselves valid ------------------------------------
// If the shipped default were out of range or malformed, every fresh install
// would start from a value its own validator rejects.
const fromDefaults = normalizeKasina(
  { kasinaOn: DEFAULTS.settings.kasinaOn, kasinaSize: DEFAULTS.settings.kasinaSize, kasinaColor: DEFAULTS.settings.kasinaColor },
  { kasinaOn: false, kasinaSize: 1, kasinaColor: '#000000' },
);
check('the shipped defaults survive their own validator',
  fromDefaults.kasinaSize === DEFAULTS.settings.kasinaSize
  && fromDefaults.kasinaColor === DEFAULTS.settings.kasinaColor
  && fromDefaults.kasinaOn === DEFAULTS.settings.kasinaOn);
check('the disc is off on a fresh install', DEFAULTS.settings.kasinaOn === false);

console.log(failures ? `\n${failures} FAILED` : '\nall kasina tests passed');
process.exit(failures ? 1 : 0);
