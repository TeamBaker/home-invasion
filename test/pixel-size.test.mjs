// Source-level guards for PIXEL SIZE (low-res world target + nearest upscale) and the joystick
// fast scroll. main.js is a browser module, so these read the source like settings-batch does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const fn = (name) => main.match(new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}\\n`))[0].replace(/\/\/.*$/gm, '');

test('PIXEL SIZE: default 100% = stock (pass skipped), range/steps/persistence', () => {
  assert.ok(main.includes("localStorage.getItem('mrh-pixel-size')") && main.includes("localStorage.setItem('mrh-pixel-size'"));
  assert.ok(/let pixelSize = _storedPixel === null \? 100 :/.test(main), 'default 100');
  assert.ok(main.includes('const PIXEL_MIN_PCT = 100 / PIXEL_MAX_BLOCK_PX;'), 'minimum derived from the coarsest block');
  assert.ok(main.includes('pixelActive = pixelSize < 100 &&'), '100% never enters the pixel pass');
  assert.ok(/function adjustPixelSize\(dir\) \{\n  pixelSize = Math\.max\(PIXEL_MIN_PCT, Math\.min\(100, pixelSize \+ dir\)\);/.test(main), '1% steps');
  assert.ok(main.includes("'PIXEL SIZE: ' + pixelSize + '%', y: 1104"), 'panel row 18');
});

test('PIXEL SIZE: row 18 is adjustable from both the keyboard and the stick', () => {
  assert.ok(main.includes("settingsCursor === 18) {\n        adjustPixelSize(e.code === 'ArrowRight' ? 1 : -1);"));
  assert.ok(main.includes('settingsCursor === 18) {\n              adjustPixelSize(stickX > 0 ? 1 : -1);'));
});

test('PIXEL SIZE: composite shader is ASCII, owns its uniforms, nearest-filtered target', () => {
  for (const name of ['PIXEL_VERT', 'PIXEL_FRAG']) {
    const src = main.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`))[1];
    assert.ok(/^[\x00-\x7F]*$/.test(src), name + ' is pure ASCII');
  }
  const vert = main.match(/const PIXEL_VERT = `([\s\S]*?)`;/)[1], frag = main.match(/const PIXEL_FRAG = `([\s\S]*?)`;/)[1];
  assert.ok(/uniform vec4 uRect;/.test(vert) && /uniform sampler2D uTex;/.test(frag));
  assert.ok(main.includes('minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter'));
  for (const u of [...frag.matchAll(/uniform \w+ (\w+);/g)].map((m) => m[1])) {
    assert.ok(main.includes(`${u}: pixelUniforms.${u}`) || main.includes(`${u}: { value:`), u + ' is fed to the quads');
  }
  assert.ok(main.includes('pixelUniforms.uTex.value = pixelRT.texture;'));
});

test('PIXEL SIZE: one target, allocation-free per frame, UI panels stay on their own sharp layer', () => {
  assert.equal((main.match(/pixelRT = new THREE\.WebGLRenderTarget/g) || []).length, 1, 'allocated once');
  for (const f of ['updatePixelMode', 'preparePixelTarget', 'renderPixelWorld', 'fbWidth', 'fbHeight']) {
    assert.ok(!/\bnew\s+[A-Z]/.test(fn(f)) && !/\.toFixed\(|`/.test(fn(f)), f + ' allocates nothing per frame');
  }
  assert.ok(main.includes('mesh.layers.set(LAYER_UI)') && main.includes('settingsPanel.layers.set(LAYER_UI)'));
  assert.equal((main.match(/\br\.render\(scene,/g) || []).length, 1, 'exactly one extra world render');
  assert.ok(main.includes('if (pixelBusy) return;'), 're-entry guard');
});

test('JOYSTICK FAST SCROLL: down repeats after a hold delay at SCROLL SPEED rows/s; default = shadow73 rate', () => {
  const num = (n) => +main.match(new RegExp(`const ${n} = ([0-9.]+)[;,]`))[1];
  const last = num('SETTINGS_LAST_ROW'), delay = num('SCROLL_HOLD_DELAY_S'), def = num('SCROLL_SPEED_DEFAULT');
  assert.ok(Math.abs(1 / def - 1.2 / 18) < 1e-12, 'default step interval identical to shadow73 (1.2 s over 18 rows)');
  // Mirror of the readInput logic.
  const run = (holdS, speed, dt = 1 / 72, end = last) => {
    let cursor = 0, held = 0, acc = 0;
    cursor = Math.min(end, cursor + 1);   // edge step on the first deflection
    for (let t = 0; t < holdS; t += dt) {
      held += dt;
      if (held >= delay) { acc += dt; const r = 1 / speed; while (acc >= r) { acc -= r; if (cursor < end) cursor++; } }
    }
    return cursor;
  };
  assert.equal(run(0.1, def), 1, 'brief flick = exactly one row');
  assert.equal(run(delay - 0.02, def), 1);
  assert.equal(run(delay + last / def + 0.2, def), last, 'stops at the last row');
  for (const sp of [5, 15, 30]) {   // rows advanced in 1 s of repeating scales with the value
    const n = run(delay + 1.0, sp, 1 / 72, 1000) - 1;   // long list: measure the rate, not the clamp
    assert.ok(Math.abs(n - sp) <= 1, `${sp} rows/s -> ${n} rows in 1 s`);
  }
  assert.ok(main.includes('const repeatS = 1 / scrollSpeed;'), 'live rate read from the row value');
  assert.ok(/settingsDownHeld = 0;\n\s+settingsDownAcc = 0;/.test(main), 'release resets immediately');
  assert.ok(/stickMoved && stickY > 0 &&/.test(main), 'DOWN only');
  assert.ok(main.includes("settingsCursor = stickY < 0 ? Math.max(0, settingsCursor - 1) :"), 'UP path untouched');
});

test('FLICKER / SCROLL SPEED / PIXEL BLUR rows 19-21: keyboard + stick handlers, defaults, persisted', () => {
  for (const [row, f, step] of [[19, 'adjustPixelFlicker', 1], [20, 'adjustScrollSpeed', 1], [21, 'adjustPixelBlur', 5]]) {
    assert.ok(main.includes(`settingsCursor === ${row}) {\n        ${f}(e.code === 'ArrowRight' ? ${step} : -${step});`), row + ' keyboard');
    assert.ok(main.includes(`settingsCursor === ${row}) {\n              ${f}(stickX > 0 ? ${step} : -${step});`), row + ' stick');
  }
  assert.ok(/let pixelFlicker = _storedFlicker === null \? 15 :/.test(main), 'flicker on by default (slight)');
  assert.ok(/let pixelBlur = _storedPixBlur === null \? 0 :/.test(main), 'blur off by default');
  assert.ok(main.includes("'FLICKER: ' + pixelFlicker + '%', y: 1162") && main.includes("'SCROLL SPEED: ' + scrollSpeed + ' ROWS/S', y: 1220") && main.includes("'PIXEL BLUR: ' + pixelBlur + '%', y: 1278"));
  const frag = main.match(/const PIXEL_FRAG = `([\s\S]*?)`;/)[1];
  for (const u of ['uFlicker', 'uBlur', 'uSeed', 'uTexSize', 'uRect']) assert.ok(frag.includes('uniform ') && new RegExp(`uniform \\w+ ${u};`).test(frag), u + ' declared in the shader template');
  assert.ok(/if \(uBlur <= 0\.0\)/.test(frag) && /uFlicker > 0\.0 \? flick\(t, c\) : t/.test(frag), 'zero settings = plain copy');
});
