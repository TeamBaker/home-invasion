// Regression guards for: vis nearest-surface layering, MONSTER setting, flashlight-mode
// persistence, BEAM GLOW 1% steps, settings panel row count. Source-level, like the
// frame-alloc source guard (main.js is a browser module and cannot be imported in node).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { receiverShaders } from '../js/flashlight.js';

const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('vis field is depth-resolved: depth buffers, depth-writing receivers, unlit pixels write instead of discard', () => {
  assert.equal((main.match(/visRT2? = new THREE\.WebGLRenderTarget\(1024, 1024, \{\s*depthBuffer: true/g) || []).length, 2);
  for (const v of ['visUniforms(1),   // dynamic mesh class', 'visUniforms(1),                // shared values', 'visUniforms(0),']) {
    const i = main.indexOf(v);
    assert.ok(i > 0, v);
    assert.match(main.slice(i, i + 140), /colorWrite: false,\s*depthWrite: true/, v + ' writes depth');
  }
  assert.equal((main.match(/r\.clear\(true, true, false\)/g) || []).length, 2, 'both eyes clear depth each frame');
  assert.ok(!/_lightFrustum/.test(main), 'receivers are not culled by the light frustum (nearer unlit surfaces must occlude)');
  const { fragmentShader: fs } = receiverShaders();
  assert.ok(/#define REJECT \{ gl_FragColor = vec4\(1\.0, 0\.0, uClass, 0\.0\); return; \}/.test(fs));
  assert.equal((fs.match(/\) REJECT;/g) || []).length, 3, 'cone/range, facing and shadow rejects write zero light');
  assert.ok(fs.indexOf('dFdx') < fs.indexOf('REJECT;'), 'derivatives are taken before any per-pixel early-out');
  const { fragmentShader: thru } = receiverShaders(undefined, { thru: true });
  assert.ok(thru.includes('#define THRU 1'));
});

test('BEAM GLOW steps by 1 (keyboard + stick); every other slider keeps its step', () => {
  assert.ok(main.includes("beamGlowLevel + (e.code === 'ArrowRight' ? 1 : -1)"));
  assert.ok(main.includes('beamGlowLevel + dir)'), 'stick step 1 (adjustSettingValue)');
  assert.ok(!/beamGlowLevel \+ \([^)]*\? 5 : -5\)/.test(main));
  for (const v of ['maskStrength', 'flashFade', 'flashOver', 'beamDiameter', 'lightDiameter', 'innerBeamDiameter', 'innerLightDiameter']) {
    assert.ok(main.includes(`${v} + (e.code === 'ArrowRight' ? 5 : -5)`), v + ' keyboard step 5');
    assert.ok(main.includes(`${v} + dir * 5)`), v + ' stick step 5 (adjustSettingValue)');
  }
});

test('MONSTER setting: persisted toggle row, trigger/enter only, gates AI + render + audio', () => {
  assert.ok(main.includes("localStorage.getItem('mrh-monster')"));
  assert.match(main, /let monsterOn = _storedMonster === null \? false : _storedMonster === '1'/);
  assert.ok(main.includes("{ text: 'MONSTER: ' + (monsterOn ? 'ON' : 'OFF'), y: 988 }"));
  assert.equal((main.match(/else if \(settingsCursor === 16\) toggleMonster\(\);/g) || []).length, 2, 'Enter + trigger');
  assert.ok(!/settingsCursor === 16\) \{/.test(main) && !/row === 16\) \{/.test(main), 'no slider branch on row 16');
  assert.ok(main.includes('if (monsterOn) updateMonster(dt);') && main.includes('if (monsterOn) updateScare(dt);'));
  assert.ok(main.includes('if (monsterOn && needSpawn'));
  assert.ok(main.includes('if (monsterOn && monster.root) monster.root.traverse(_syncProxy)'));
  const fn = main.match(/function toggleMonster\(\) \{[\s\S]*?\n\}\n/)[0];
  assert.ok(/monster\.root\.visible = false/.test(fn) && /audio\.quiet\(\)/.test(fn) && /needSpawn = true/.test(fn));
  assert.ok(/mrh-monster', monsterOn \? '1' : '0'/.test(fn));
});

test('settings panel: 22 rows, canvas grew by three rows, cursor reaches row 21 (EDGE BLUR)', () => {
  assert.ok(main.includes('const SETTINGS_H = 1338;') && main.includes('settingsCanvas.height = SETTINGS_H;') && main.includes('1.036 * SETTINGS_H / 758') && main.includes('const W = 512, H = SETTINGS_H;'));
  const rows = main.match(/const rows = \[([\s\S]*?)\n  \];/)[1];
  const ys = [...rows.matchAll(/y: (\d+)/g)].map((m) => +m[1]);
  assert.equal(ys.length, 22);
  ys.forEach((y, i) => assert.equal(y, 60 + 58 * i, 'row ' + i + ' keeps the 58px pitch'));
  assert.ok(ys[21] + 26 < 1338 - 8, 'last row inside the card');
  assert.ok(main.includes('const SETTINGS_LAST_ROW = 21;'));
  assert.ok(main.includes("settingsCursor + (e.code === 'ArrowUp' ? -1 : 1), 0, SETTINGS_LAST_ROW)") && main.includes('Math.min(SETTINGS_LAST_ROW, settingsCursor + 1)'));
});

test('FLASHLIGHT MODE persists (new key), restored at the end of boot; every flashlight slider/toggle has a key', () => {
  assert.ok(/function toggleFlashlightMode\(\) \{\n  flashlightMode = !flashlightMode;\n  localStorage\.setItem\('mrh-flashlight-mode', flashlightMode \? '1' : '0'\);/.test(main));
  assert.ok(main.trimEnd().endsWith("if (localStorage.getItem('mrh-flashlight-mode') === '1') toggleFlashlightMode();"));
  for (const k of ['mrh-pixel-flicker', 'mrh-edge-blur', 'mrh-pixel-blur', 'mrh-room-brightness', 'mrh-mask-strength', 'mrh-flash-dist', 'mrh-flash-fade', 'mrh-flash-beam', 'mrh-flash-thru2',
    'mrh-light-blur', 'mrh-blur-dyn', 'mrh-beam-glow', 'mrh-flash-over2', 'mrh-beam-diam', 'mrh-light-diam', 'mrh-inner-beam-diam', 'mrh-inner-light-diam', 'mrh-beam-debug']) {
    assert.ok(main.includes(`localStorage.getItem('${k}')`) && main.includes(`localStorage.setItem('${k}'`), k);
  }
});

test('version stamp is shadow101 everywhere in index.html', () => {
  const stamps = new Set(html.match(/v=shadow\d+/g));
  assert.deepEqual([...stamps], ['v=shadow101']);
});
