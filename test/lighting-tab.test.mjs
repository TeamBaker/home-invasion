// LIGHTING settings tab (shadow100): real functions copied out of main.js, run against stub state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clamp } from '../js/util.js';

const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
function extractFn(name) {
  const m = main.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}\\n'));
  assert.ok(m, name);
  return m[0];
}
function memStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), raw: m };
}
const mkLight = (k) => ({ intensity: k, color: { hex: 0xffffff, setHex(h) { this.hex = h; } } });

function make(storage) {
  const colors = main.match(/const MON_LIGHT_COLORS = \[[^\n]*\];/)[0];
  const src = ['loadMonLight', 'applyMonsterLight', 'stepMonLight', 'settingsComputerInput'].map(extractFn).join('\n');
  const f = new Function('d', `
    const { clamp, localStorage, MON_SIDE_LIGHT, MON_TOP_LIGHT, cycleCodeChar, LAPTOP_CODE_ALPHABET, submitComputerCode, updateSettingsPanel } = d;
    const MON_LIGHT_MAX = 4.0, SETTINGS_TABS = ['main', 'computers', 'lighting'];
    let settingsCursor = 0, settingsTab = 'main', computerEntry = null;
    const monster = { rig: d.rig };
    ${colors}
    let monLight = loadMonLight(localStorage);
    ${src}
    return { input: settingsComputerInput, apply: applyMonsterLight, load: loadMonLight, ml: () => monLight,
      st: () => ({ settingsCursor, settingsTab }), setCursor: (c) => { settingsCursor = c; }, setTab: (t) => { settingsTab = t; } };`);
  const rig = [mkLight(1.28), mkLight(0.8), mkLight(0.8)];
  const p = f({ clamp, localStorage: storage, MON_SIDE_LIGHT: 0.8, MON_TOP_LIGHT: 1.28, rig, cycleCodeChar: () => '0', LAPTOP_CODE_ALPHABET: '0', submitComputerCode() {}, updateSettingsPanel() {} });
  return { p, rig };
}

test('tab cycling covers 3 tabs both directions, wrapping', () => {
  const { p } = make(memStorage());
  p.setCursor(-1);
  const seq = [];
  for (let i = 0; i < 3; i++) { p.input('right'); seq.push(p.st().settingsTab); }
  assert.deepEqual(seq, ['computers', 'lighting', 'main']);
  seq.length = 0;
  for (let i = 0; i < 3; i++) { p.input('left'); seq.push(p.st().settingsTab); }
  assert.deepEqual(seq, ['lighting', 'computers', 'main']);
});

test('lighting rows step, clamp at 0.0 and 4.0; tab row <-> rows navigation', () => {
  const { p, rig } = make(memStorage());
  p.setTab('lighting'); p.setCursor(0);
  assert.equal(p.input('down'), true); assert.equal(p.st().settingsCursor, 1);
  p.input('down'); p.input('down'); assert.equal(p.st().settingsCursor, 2, 'clamps at last row');
  p.setCursor(0);
  p.input('right'); assert.equal(p.ml().side, 0.9); assert.equal(rig[1].intensity, 0.9);
  for (let i = 0; i < 60; i++) p.input('right');
  assert.equal(p.ml().side, 4.0);
  for (let i = 0; i < 60; i++) p.input('left');
  assert.equal(p.ml().side, 0);
  p.setCursor(1);
  for (let i = 0; i < 60; i++) p.input('right');
  assert.equal(p.ml().top, 4.0); assert.equal(rig[0].intensity, 4.0);
  p.setCursor(0);
  assert.equal(p.input('up'), true); assert.equal(p.st().settingsCursor, -1);
});

test('color cycles the full palette and wraps; sets color on every rig light', () => {
  const { p, rig } = make(memStorage());
  p.setTab('lighting'); p.setCursor(2);
  const seen = [];
  for (let i = 0; i < 6; i++) { p.input('right'); seen.push(p.ml().color); }
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 0], 'wraps after BLUE');
  p.input('left'); assert.equal(p.ml().color, 5);
  assert.deepEqual(rig.map(l => l.color.hex), [0x3050ff, 0x3050ff, 0x3050ff]);
});

test('each change writes its localStorage key', () => {
  const st = memStorage();
  const { p } = make(st);
  p.setTab('lighting');
  p.setCursor(0); p.input('right');
  p.setCursor(1); p.input('left');
  p.setCursor(2); p.input('right');
  assert.equal(st.raw.get('mrh-light-side'), '0.9');
  assert.equal(st.raw.get('mrh-light-top'), '1.2');
  assert.equal(st.raw.get('mrh-light-color'), 'WARM');
  assert.deepEqual(make(st).p.ml(), { side: 0.9, top: 1.2, color: 1 }, 'reload reads them back');
});

test('missing/corrupt stored values fall back to defaults', () => {
  const d = { side: 0.8, top: 1.28, color: 0 };
  assert.deepEqual(make(memStorage()).p.ml(), d);
  assert.deepEqual(make(memStorage({ 'mrh-light-side': 'abc', 'mrh-light-top': '', 'mrh-light-color': 'PINK' })).p.ml(), d);
  assert.deepEqual(make(memStorage({ 'mrh-light-side': '9', 'mrh-light-top': '-1' })).p.ml(), d, 'out of range');
});

test('rig application sets intensity + color on all lights; defaults retained', () => {
  const { p, rig } = make(memStorage({ 'mrh-light-side': '2', 'mrh-light-top': '3.5', 'mrh-light-color': 'RED' }));
  p.apply(rig);
  assert.deepEqual(rig.map(l => l.intensity), [3.5, 2, 2]);
  assert.ok(rig.every(l => l.color.hex === 0xff3030));
  assert.ok(main.includes('const MON_TOP_LIGHT = 0.8 * MON_LIGHT_K, MON_SIDE_LIGHT = 0.5 * MON_LIGHT_K;') || /MON_TOP_LIGHT = 0\.8 \* MON_LIGHT_K, MON_SIDE_LIGHT/.test(main));
  assert.ok(main.includes('applyMonsterLight(this.rig);'), 'applied at spawn');
});

test('ownership: stick and key paths own the lighting tab', () => {
  assert.ok(main.includes("settingsTab === 'computers' || settingsTab === 'lighting';"));
});
