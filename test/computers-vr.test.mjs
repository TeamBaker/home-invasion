// Frame-accurate Quest simulation of the COMPUTERS connect flow (shadow92).
// Drives the REAL readInput() from main.js (plus the real settingsComputer* / submitComputerCode /
// toggleSettingsPanel) one frame at a time with synthetic xr-standard gamepad state, exactly as the
// XR frame loop feeds it: session.inputSources iterated once per frame, buttons[].pressed + axes[].
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  clamp, cycleCodeChar, LAPTOP_CODE_ALPHABET, connectComputer, loadComputers, laptopComputer, mirrorComputer, remoteFindComputer,
} from '../js/util.js';

const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');

function memStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), raw: m };
}
function extractFn(name) {
  const m = main.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}\\n'));
  assert.ok(m, name);
  return m[0];
}
const constLine = (re) => { const m = main.match(re); assert.ok(m, String(re)); return m[0]; };

// One simulated headset. Returns { frame(sources), st(), log }.
function makeHeadset(storage) {
  const fns = ['readInput', 'valueRepeatRate', 'toggleSettingsPanel', 'settingsComputerInput',
    'settingsComputerKey', 'settingsComputerStick', 'submitComputerCode'].map(extractFn).join('\n');
  const consts = [
    /const SETTINGS_LAST_ROW = \d+;/, /const SCROLL_FULL_PANEL_S = [\d.]+;/, /const SCROLL_REPEAT_S = [^;]+;/,
    /const SCROLL_HOLD_DELAY_S = [\d.]+;/, /const VALUE_RATE_START = [^;]+;/, /const COMPUTER_KEY_ACTS = \{[^}]*\};/,
  ].map(constLine).join('\n');
  const f = new Function('d', `
    const { clamp, cycleCodeChar, LAPTOP_CODE_ALPHABET, connectComputer, localStorage, computerScreens, log, mirrorComputer, remoteFindComputer, fetch } = d;
    let session = null;
    const renderer = { xr: { getSession: () => session } };
    const keys = new Set();
    let settingsPanelOpen = false, settingsCursor = 0, turnSuppressed = false, settingsPanel = null;
    let settingsDownHeld = 0, settingsDownAcc = 0, settingsSideHeld = 0, settingsSideAcc = 0, settingsSideDir = 0;
    let settingsBtnWasDown = false, settingsStickWasZero = true, settingsTriggerWasDown = false;
    let settingsTab = 'main', computerEntry = null, computerStatus = '';
    const input = { moveX: 0, moveY: 0, turnX: 0 };
    let debugBtnWasDown = false;
    let flashBeam = false, flashThruFurniture = false, blurDynOnly = false;
    function createSettingsPanel() { settingsPanel = { visible: false }; }
    function placeSettingsPanel() {}
    function updateSettingsPanel() {}
    function updateBeamGlow() {}
    function toggleDebug() { log.push('debug'); }
    function toggleFlashlightMode() { log.push('main:flashlight'); }
    function saveScan() { log.push('main:save'); }
    function toggleMonster() { log.push('main:monster'); }
    function toggleBeamDebug() { log.push('main:beamdbg'); }
    function adjustSettingValue(row, dir) { log.push('main:adjust' + row + ':' + dir); return true; }
    const SETTINGS_TABS = ['main', 'computers', 'lighting'];
    function stepMonLight() {}
    function spawnComputerScreen(c) { log.push('spawn:' + c.code + ':' + c.server); return {}; }
    ${consts}
    ${fns}
    const _submit = submitComputerCode;
    submitComputerCode = function () { log.push('submit:' + computerEntry.slots.join('')); return _submit(); };
    const _input = settingsComputerInput;
    settingsComputerInput = function (act) {
      const opening = act === 'select' && !computerEntry && settingsTab === 'computers' && settingsCursor === 0;
      const r = _input(act);
      if (opening && computerEntry) log.push('entry-open');
      return r;
    };
    return {
      frame(sources, dt) { session = { inputSources: sources }; return readInput(dt); },
      st: () => ({ settingsPanelOpen, settingsCursor, settingsTab, computerEntry, computerStatus }),
    };`);
  const log = [];
  const computerScreens = new Map();
  const h = f({ clamp, cycleCodeChar, LAPTOP_CODE_ALPHABET, connectComputer, localStorage: storage, computerScreens, log, mirrorComputer, remoteFindComputer,
    fetch: async () => ({ ok: true, json: async () => ({ found: false }) }) });
  return { ...h, log, computerScreens };
}

// xr-standard gamepad: buttons[0] trigger, [4] X/A, [5] Y/B; axes[2],[3] thumbstick.
function pad(p = {}) {
  const buttons = Array.from({ length: 7 }, (_, i) => ({ pressed: !!(p.btn && p.btn[i]), value: p.btn && p.btn[i] ? 1 : 0 }));
  return { buttons, axes: [0, 0, p.x || 0, p.y || 0] };
}

// Script of RIGHT-controller frames for the full connect: list of {btn, x, y}.
function connectScript(code, { hold = 3, rest = 3, noise = null } = {}) {
  const F = [];
  const idle = (n) => { for (let i = 0; i < n; i++) F.push({}); };
  const tap = (btn) => { for (let i = 0; i < hold; i++) F.push({ btn: { [btn]: 1 } }); idle(rest); };
  const flick = (x, y) => {
    for (let i = 0; i < hold; i++) F.push({ x, y });
    if (noise) for (const v of noise) F.push({ x: x * v, y: y * v });   // stick settling near the 0.3 dead zone
    idle(rest);
  };
  idle(2);
  tap(5);               // Y/B: panel opens
  flick(0, -1);         // up: tab row
  flick(1, 0);          // right: COMPUTERS tab
  flick(0, 1);          // down: ADD COMPUTER
  tap(0);               // trigger: entry opens
  for (let s = 0; s < code.length; s++) {
    for (let k = 0; k < Number(code[s]); k++) flick(0, -1);   // N up-flicks: 0 -> N
    if (s < code.length - 1) flick(1, 0);                       // next slot
  }
  tap(0);               // trigger: submit
  return F;
}

function run(code, storage, variant = {}) {
  const hs = makeHeadset(storage);
  const frames = connectScript(code, variant);
  const ctl = (p) => ({ handedness: 'right', gamepad: pad(p), profiles: ['oculus-touch-v3'] });
  let i = 0;
  for (const p of frames) {
    const sources = [];
    if (variant.left) sources.push({ handedness: 'left', gamepad: pad({ x: 0.05 * Math.sin(i), y: 0.05 }), profiles: ['oculus-touch-v3'] });
    if (variant.handFirst) sources.push({ handedness: 'right', gamepad: { buttons: [{ pressed: false, value: 0 }], axes: [] }, profiles: ['generic-hand'] });
    sources.push(ctl(p));
    if (variant.handAfter) sources.push({ handedness: 'right', gamepad: { buttons: [{ pressed: false, value: 0 }], axes: [] }, profiles: ['generic-hand'] });
    if (variant.handNoPad) sources.push({ handedness: 'right', gamepad: null, profiles: ['generic-hand'] });
    hs.frame(sources, 1 / 72);
    i++;
  }
  return hs;
}

function assertConnected(hs, code, server) {
  const opens = hs.log.filter((e) => e === 'entry-open');
  const submits = hs.log.filter((e) => e.startsWith('submit:'));
  assert.equal(opens.length, 1, 'exactly one entry open: ' + hs.log.join(' '));
  assert.deepEqual(submits, ['submit:' + code], 'exactly one submit with the intended digits: ' + hs.log.join(' '));
  assert.ok(!hs.log.some((e) => e.startsWith('main:')), 'no MAIN row action leaked: ' + hs.log.join(' '));
  assert.ok(!hs.log.includes('debug'), 'X/debug never toggled');
  assert.deepEqual(hs.log.filter((e) => e.startsWith('spawn:')), ['spawn:' + code + ':' + server]);
  assert.equal(hs.st().computerEntry, null, 'entry closed after connect');
  assert.equal(hs.st().computerStatus, 'CONNECTED ' + code + ' - SERVER ' + server);
}

const VARIANTS = {
  'clean right controller': {},
  'both controllers present': { left: true },
  'right hand source listed before the controller': { left: true, handFirst: true },
  'right hand source listed after the controller': { left: true, handAfter: true },
  'right source with no gamepad': { handNoPad: true },
  'stick noise around the 0.3 dead zone on release': { noise: [0.6, 0.31, 0.29, 0.32, 0.28, 0.31, 0.12] },
  'one-frame flicks': { hold: 1, rest: 1 },
  'long holds': { hold: 40, rest: 2 },
};

for (const [name, v] of Object.entries(VARIANTS)) {
  test('quest sim: full 6-digit connect to the laptop code - ' + name, () => {
    const st = memStorage();
    const comp = laptopComputer(st);
    const hs = run(comp.code, st, v);
    assertConnected(hs, comp.code, comp.server);
  });
}

test('quest sim: every digit 0-9 in every slot position lands exactly (no multi-step per flick)', () => {
  for (const code of ['012345', '678901', '999999', '000000', '516149']) {
    const st = memStorage({ 'mrh-computers': JSON.stringify([{ code, server: 4242 }]) });
    assertConnected(run(code, st, { left: true, noise: [0.31, 0.29, 0.31, 0.2] }), code, 4242);
  }
});

test('quest sim: wrong code keeps the entered slots and shows the entered code; X cancels cleanly', async () => {
  const st = memStorage({ 'mrh-computers': JSON.stringify([{ code: '516149', server: 4242 }]) });
  const hs = run('516148', st, { left: true });
  await new Promise((r) => setTimeout(r, 0));      // server lookup (stub: not found) settles
  const e = hs.st().computerEntry;
  assert.ok(e, 'entry stays open after a failed submit');
  assert.equal(e.slots.join(''), '516148', 'slots kept as entered');
  assert.equal(e.error, 'NO COMPUTER WITH THAT CODE (ENTERED 516148)');
  // left X: cancels entry (no debug toggle), back on the COMPUTERS tab
  const left = (b) => ({ handedness: 'left', gamepad: pad({ btn: { 4: b } }) });
  const right = { handedness: 'right', gamepad: pad() };
  hs.frame([left(1), right], 1 / 72);
  hs.frame([left(1), right], 1 / 72);
  hs.frame([left(0), right], 1 / 72);
  assert.equal(hs.st().computerEntry, null);
  assert.equal(hs.st().settingsTab, 'computers');
  assert.equal(hs.st().settingsPanelOpen, true);
  assert.ok(!hs.log.includes('debug'));
});

test('diagnostics: status line shows the registered code(s) when not connected', () => {
  assert.ok(extractFn('drawComputersTab').includes('computerRegisteredLine()'), 'drawn when not connected');
  const line = (storage) => new Function('loadComputers', 'localStorage', extractFn('computerRegisteredLine') + 'return computerRegisteredLine();')(loadComputers, storage);
  assert.equal(line(memStorage()), 'NONE REGISTERED ON THIS DEVICE');
  assert.equal(line(memStorage({ 'mrh-computers': '[{"code":"516149","server":4242}]' })), 'REGISTERED 516149');
  assert.equal(line(memStorage({ 'mrh-computers': '[{"code":"516149","server":4242},{"code":"111111","server":1111}]' })), 'REGISTERED 2 COMPUTERS');
});
