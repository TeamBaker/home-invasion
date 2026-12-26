// shadow100: structural guards for the lag pass (source-level; no GL headless).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const fn = (re) => { const m = main.match(re); assert.ok(m); return m[0]; };

test('beam depth pass only runs while the beam glow (its sole reader) is visible', () => {
  const body = fn(/\nfunction renderFlashlightShadow\(r\) \{[\s\S]*?\n\}\n/);
  assert.match(body, /if \(beamGlow && beamGlow\.visible\) \{\s*r\.setRenderTarget\(beamRT\);[\s\S]*?r\.render\(beamCasterScene, lightCam\)/);
  assert.equal((main.match(/uBeamDepth: \{ value: beamRT\.depthTexture/g) || []).length, 1, 'beamGlow is the only beamRT consumer');
});
test('flashlight passes run once per frame: hook only with FLASHLIGHT MODE, nested pixel render re-entry-guarded', () => {
  assert.match(main, /flashHook = function[\s\S]{0,80}if \(flashlightMode\) \{\s*renderFlashlightShadow\(r\);/);
  assert.match(main, /scene\.onBeforeRender = function[\s\S]{0,60}if \(pixelBusy\) return;/);
  assert.equal((main.match(/renderFlashlightShadow\(r\);/g) || []).length, 1);
  assert.match(main, /visFrameStamp !== performance\.now\(\)/);
});
test('perf hook exposed on __game; renderer.info totals span the whole frame', () => {
  assert.match(main, /window\.__game = \{[^}]*renderer, perf \}/);
  assert.match(main, /renderer\.info\.autoReset = false; renderer\.info\.reset\(\)/);
  for (const k of ['pixel', 'pixelMask', 'flashDepth', 'beamDepth', 'flashVis', 'blur']) assert.match(main, new RegExp('perf\\.' + k + '\\+\\+'));
});
test('monster foot sync is allocation-free (no array destructuring)', () => {
  assert.doesNotMatch(fn(/  syncSelfShadows\(\) \{[\s\S]*?\n  \}\n/), /const \[/);
  assert.doesNotMatch(fn(/  syncShadows\(\) \{[\s\S]*?\n  \}\n/), /const \[/);
});
