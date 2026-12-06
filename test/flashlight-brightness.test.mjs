// FLASHLIGHT MODE OFF = the room is 100% lit, whatever the ROOM BRIGHTNESS slider says.
// ON = exactly the slider value again. The slider's stored value is never rewritten.
// Source-level (main.js is a browser module), plus a replay of the real toggle/apply code
// against stub objects so the behaviour is executed, not just pattern-matched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const grab = (startRe, endMarker) => { const i = main.search(startRe); assert.ok(i >= 0, String(startRe)); const j = main.indexOf(endMarker, i); assert.ok(j > i); return main.slice(i, j); };

function harness({ stored = null, mode = false } = {}) {
  const store = new Map(stored === null ? [] : [['mrh-room-brightness', String(stored)]]);
  const mk = () => ({ visible: true, material: { opacity: 1, uniforms: { uRoomBrightness: { value: -1 }, uMaskStrength: { value: -1 } } }, uniforms: undefined });
  const scope = {
    flashlightMode: mode, roomBrightness: +(store.get('mrh-room-brightness') || 0), maskStrength: 100, flashOver: 50,
    flashlightModel: null, spotGroup: { visible: true }, darknessOverlay: mk(), coneDarkness: mk(), flashlightOver: mk(),
    localStorage: { setItem: (k, v) => store.set(k, v) }, store,
    createFlashlight() { scope.flashlightModel = { visible: false }; }, updateBeamGlow() {},
  };
  scope.coneDarkness.material.uniforms = scope.coneDarkness.material.uniforms;
  const body = grab(/^function applyDarknessLevels\(\)/m, 'function createSettingsPanel()') + '\n' + grab(/^function toggleFlashlightMode\(\)/m, 'function toggleMonster()');
  const fn = new Function('s', `with (s) { ${body}; return { toggleFlashlightMode, applyDarknessLevels }; }`);
  return { s: scope, ...fn(scope) };
}
// effective brightness the room renders at: ON -> coneDarkness uses the slider; OFF -> static overlay hidden / opacity 0
const rendered = (s) => (s.flashlightMode ? 100 - (1 - s.coneDarkness.material.uniforms.uRoomBrightness.value / 100) * 100 * (s.coneDarkness.visible ? 1 : 0) : 100 - (s.darknessOverlay.visible ? s.darknessOverlay.material.opacity * 100 : 0));

test('OFF = 100% regardless of slider (0, 37, 100); ON restores the slider; stored value untouched', () => {
  for (const slider of [0, 37, 100]) {
    const h = harness({ stored: slider });
    h.s.darknessOverlay.material.opacity = 1 - slider / 100;            // as built by createFlashlight
    h.toggleFlashlightMode();                                            // OFF -> ON
    assert.equal(h.s.flashlightMode, true);
    assert.equal(h.s.coneDarkness.material.uniforms.uRoomBrightness.value, slider);
    assert.equal(h.s.darknessOverlay.visible, false);
    assert.equal(h.s.darknessOverlay.material.opacity, 1 - slider / 100);
    h.toggleFlashlightMode();                                            // ON -> OFF
    assert.equal(h.s.flashlightMode, false);
    assert.equal(rendered(h.s), 100, `slider ${slider}: room fully lit`);
    assert.equal(h.s.darknessOverlay.visible, false);
    assert.equal(h.s.darknessOverlay.material.opacity, 0);
    assert.equal(h.s.roomBrightness, slider, 'slider variable never overwritten');
    assert.equal(h.s.store.get('mrh-room-brightness'), slider === null ? undefined : String(slider), 'persisted slider never overwritten');
    h.toggleFlashlightMode();                                            // back ON: exactly the slider value
    assert.equal(h.s.coneDarkness.material.uniforms.uRoomBrightness.value, slider);
    assert.equal(h.s.darknessOverlay.material.opacity, 1 - slider / 100);
  }
});

test('moving the slider while OFF cannot darken the room; the new value applies on the next ON', () => {
  const h = harness({ stored: 20 });
  h.toggleFlashlightMode(); h.toggleFlashlightMode();                    // ON then OFF
  h.s.roomBrightness = 60; h.applyDarknessLevels();                      // what the slider handler does
  assert.equal(h.s.darknessOverlay.material.opacity, 0);
  assert.equal(h.s.darknessOverlay.visible, false);
  h.toggleFlashlightMode();
  assert.equal(h.s.coneDarkness.material.uniforms.uRoomBrightness.value, 60);
  assert.equal(h.s.darknessOverlay.material.opacity, 0.4);
});

test('boot: saved OFF renders a fully lit room from frame 1; saved ON applies the stored brightness from frame 1', () => {
  // No darkness object exists until the flashlight is first created, and the restore runs
  // at the end of module evaluation: OFF never builds one (nothing dark to flash), ON builds
  // coneDarkness with the stored slider value (uRoomBrightness: roomBrightness).
  assert.match(main, /uRoomBrightness: \{ value: roomBrightness \}/);
  assert.match(main, /if \(localStorage\.getItem\('mrh-flashlight-mode'\) === '1'\) toggleFlashlightMode\(\);\s*$/);
  const create = grab(/^function createFlashlight\(\)/m, 'function toggleFlashlightMode()');
  assert.ok(!/createFlashlight\(\)/.test(main.replace(/function createFlashlight\(\)/, '').replace(/if \(!flashlightModel\) createFlashlight\(\);/, '')), 'only the ON path builds the darkness');
  assert.match(create, /darknessOverlay\.visible = false;/, 'the static overlay is built hidden');
});

test('nothing else is coupled to the mode switch: other settings are not touched by toggle/apply', () => {
  const toggle = grab(/^function toggleFlashlightMode\(\)/m, 'function toggleMonster()');
  for (const name of ['maskStrength =', 'flashOver =', 'monsterOn =', 'lightBlur =', 'roomBrightness =']) assert.ok(!toggle.includes(name), name);
  const apply = grab(/^function applyDarknessLevels\(\)/m, 'function createSettingsPanel()');
  assert.ok(!/roomBrightness =/.test(apply));
  assert.match(main, /text: 'ROOM BRIGHTNESS: ' \+ roomBrightness \+ '%'/, 'the panel row keeps showing the slider value');
});
