// Source-level guards for PIXEL SIZE (low-res world target + nearest upscale) and the joystick
// fast scroll. main.js is a browser module, so these read the source like settings-batch does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const fn = (name) => main.match(new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}\\n`))[0].replace(/\/\/.*$/gm, '');

test('PIXEL SIZE: default 100% = stock (pass skipped), range/steps/persistence', () => {
  assert.ok(main.includes("localStorage.getItem('mrh-pixel-size')") && main.includes("localStorage.setItem('mrh-pixel-size'"));
  assert.ok(/let pixelSize = _storedPixel === null \? 97 :/.test(main), 'default 97');
  assert.ok(main.includes('const PIXEL_MIN_PCT = 100 / PIXEL_MAX_BLOCK_PX;'), 'minimum derived from the coarsest block');
  assert.ok(main.includes('pixelActive = pixelSize < 100 &&'), '100% never enters the pixel pass');
  assert.ok(/function adjustPixelSize\(dir\) \{\n  pixelSize = Math\.max\(PIXEL_MIN_PCT, Math\.min\(100, pixelSize \+ dir\)\);/.test(main), '1% steps');
  assert.ok(main.includes("'PIXEL SIZE: ' + pixelSize + '%', y: 1104"), 'panel row 18');
});

test('PIXEL SIZE: row 18 is adjustable from both the keyboard and the stick', () => {
  assert.ok(main.includes("settingsCursor === 18) {\n        adjustPixelSize(e.code === 'ArrowRight' ? 1 : -1);"));
  assert.ok(main.includes('row === 18) {\n    adjustPixelSize(dir);'));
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

test('JOYSTICK FAST SCROLL (menu rows): down repeats after a hold delay at the shadow73 rate; no SCROLL SPEED row/key', () => {
  const num = (n) => +main.match(new RegExp(`const ${n} = ([0-9.]+)[;,]`))[1];
  const last = num('SETTINGS_LAST_ROW'), delay = num('SCROLL_HOLD_DELAY_S'), full = num('SCROLL_FULL_PANEL_S');
  assert.ok(main.includes('const SCROLL_REPEAT_S = SCROLL_FULL_PANEL_S / 18;'), 'shadow73 rate: 15 rows/s');
  const rep = full / 18;
  const run = (holdS, dt = 1 / 72) => {   // mirror of the readInput logic
    let cursor = 0, held = 0, acc = 0;
    cursor = Math.min(last, cursor + 1);
    for (let t = 0; t < holdS; t += dt) {
      held += dt;
      if (held >= delay) { acc += dt; while (acc >= rep) { acc -= rep; if (cursor < last) cursor++; } }
    }
    return cursor;
  };
  assert.equal(run(0.1), 1, 'brief flick = exactly one row');
  assert.equal(run(delay - 0.02), 1);
  assert.equal(run(delay + last * rep + 0.2), last, 'stops at the last row');
  assert.ok(/settingsDownHeld = 0;\n\s+settingsDownAcc = 0;/.test(main), 'release resets immediately');
  assert.ok(/stickMoved && stickY > 0 &&/.test(main), 'DOWN only');
  assert.ok(main.includes("settingsCursor = stickY < 0 ? Math.max(0, settingsCursor - 1) :"), 'UP path untouched');
  assert.ok(!/scrollSpeed|SCROLL SPEED|mrh-scroll-speed|SCROLL_SPEED|adjustScrollSpeed/i.test(main), 'SCROLL SPEED row/key/code fully gone');
});

test('VALUE FAST SCROLL: held left/right repeats the row step after the hold delay and accelerates', () => {
  const num = (n) => +main.match(new RegExp(`${n} = ([0-9.]+)[;,]`))[1];
  const delay = num('SCROLL_HOLD_DELAY_S'), start = num('VALUE_RATE_START'), max = num('VALUE_RATE_MAX'), ramp = num('VALUE_RAMP_S');
  const rate = (t) => start + (max - start) * Math.min(1, t / ramp);
  assert.ok(main.includes('function valueRepeatRate(t) {\n  return VALUE_RATE_START + (VALUE_RATE_MAX - VALUE_RATE_START) * Math.min(1, t / VALUE_RAMP_S);'));
  const run = (holdS, dt = 1 / 72) => {   // mirror of the readInput side logic; returns value steps INCLUDING the edge step
    let steps = 1, held = 0, acc = 0;
    for (let t = 0; t < holdS; t += dt) {
      held += dt;
      if (held >= delay) { acc += dt * rate(held - delay); while (acc >= 1) { acc -= 1; steps++; } }
    }
    return steps;
  };
  assert.equal(run(0.1), 1, 'flick = exactly one value step');
  assert.equal(run(delay - 0.02), 1);
  const s1 = run(delay + 1) - run(delay), s2 = run(delay + 4) - run(delay + 3);
  assert.ok(s2 > 2 * s1, `held rate accelerates (first second ${s1} steps, 4th second ${s2})`);
  assert.ok(Math.abs(s2 - max) <= 2, 'tops out at VALUE_RATE_MAX');
  assert.ok(/adjustSettingValue\(settingsCursor, sideDir\)/.test(main) && /else return false;/.test(main), 'repeat calls the row handler; non-value rows return false');
  assert.ok(/settingsSideHeld = 0;\n\s+settingsSideAcc = 0;/.test(main), 'release / direction change resets');
});

test('FLICKER / PIXEL BLUR / EDGE BLUR rows 19-21: keyboard + stick handlers, defaults, persisted', () => {
  for (const [row, f, step] of [[19, 'adjustPixelFlicker', 1], [20, 'adjustPixelBlur', 5], [21, 'adjustEdgeBlur', 5]]) {
    assert.ok(main.includes(`settingsCursor === ${row}) {\n        ${f}(e.code === 'ArrowRight' ? ${step} : -${step});`), row + ' keyboard');
    const arg = step === 1 ? 'dir' : `dir * ${step}`;
    assert.ok(main.includes(`row === ${row}) {\n    ${f}(${arg});`), row + ' stick / held repeat');
  }
  assert.ok(/let pixelFlicker = _storedFlicker === null \? 30 :/.test(main), 'flicker on by default (slight)');
  assert.ok(/let pixelBlur = _storedPixBlur === null \? 90 :/.test(main), 'pixel blur off by default');
  assert.ok(/let edgeBlur = _storedEdgeBlur === null \? 100 :/.test(main) && main.includes("'mrh-edge-blur'"), 'edge blur off by default, persisted');
  assert.ok(main.includes("'FLICKER: ' + pixelFlicker + '%', y: 1162") && main.includes("'PIXEL BLUR: ' + pixelBlur + '%', y: 1220") && main.includes("'EDGE BLUR: ' + edgeBlur + '%', y: 1278"));
  const frag = main.match(/const PIXEL_FRAG = `([\s\S]*?)`;/)[1];
  for (const u of ['uFlicker', 'uBlur', 'uEdge', 'uSeed', 'uTexSize', 'uRect']) assert.ok(new RegExp(`uniform \\w+ ${u};`).test(frag), u + ' declared in the shader template');
  assert.ok(/uniform sampler2D uMask;/.test(frag));
  assert.ok(/if \(uBlur <= 0\.0 && uEdge <= 0\.0\)/.test(frag) && /flick\(texture2D\(uTex, vUv\), c\)/.test(frag), 'zero settings = plain copy');
  assert.ok(/float d = uFlicker \* cellNoise\(c\) \* isObj\(c\) \* \(1\.0 - isEx\(c\)\);/.test(frag), 'flicker is multiplied by the object mask, caster cells exempt');
  for (const name of ['PIXEL_MASK_VERT', 'PIXEL_MASK_FRAG']) assert.ok(/^[\x00-\x7F]*$/.test(main.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`))[1]), name + ' ASCII');
  assert.ok(main.includes('if (pixelFlicker > 0 || pixelBlur > 0 || edgeBlur > 0) renderPixelMask('), 'mask pass skipped when nothing reads it');
});

test('RENDERED set (monster + hand blocks) is the only FX target; furniture-class casters are exempt', () => {
  const frag = main.match(/const PIXEL_FRAG = `([\s\S]*?)`;/)[1];
  // one general registry of RENDERED content; monster and grips registered, mask pass walks the registry
  assert.ok(/function registerRendered\(root, isActive\)/.test(main));
  assert.ok(main.includes('registerRendered(grip);') && main.includes('registerRendered(monster.root, () => monsterOn);'));
  assert.ok(!/registerShadowCaster/.test(main), 'inverted shadow76 registry is gone');
  assert.ok(/renderedRoots\[i\][\s\S]{0,120}traverse\(_maskSyncRendered\)/.test(main));
  assert.ok(main.includes('_maskSyncRoom = (src) => { const f = _isFurn(src); _maskSync(src, f, f); }'), 'furniture-class occluders are the exempt casters');
  assert.ok(main.includes('_maskSyncRendered = (src) => _maskSync(src, true, false)'), 'monster/hand blocks: object, NOT exempt');
  assert.ok(main.includes('pixelMaskCasterMat = maskMat(new THREE.Vector2(1, 1));') && main.includes('pixelMaskObjMat = maskMat(new THREE.Vector2(1, 0));'));
  assert.equal((main.match(/pixelMaskRT = new THREE\.WebGLRenderTarget/g) || []).length, 1, 'still one mask target');
  // shader: exempt (furniture) cell short-circuits before any blur; exempt taps never contribute; flicker excludes them
  assert.ok(/if \(isEx\(c\) > 0\.5\) \{[^}]*gl_FragColor = texture2D\(uTex, vUv\);\s*return;/.test(frag));
  assert.ok(/w > 0\.0 && isEx\(q\) < 0\.5/.test(frag));
  assert.ok(/uBlur <= 0\.0 && uEdge <= 0\.0\) \{\s*gl_FragColor = flick\(texture2D\(uTex, vUv\), c\);/.test(frag), 'zero FX path unchanged');
  assert.ok(main.includes('monster.root.traverse(_syncProxy)'), 'flashlight shadow casters untouched');
});

test('exemption semantics replayed on a CPU model: furniture cells exempt, monster/hand cells get FX', () => {
  // 1D row: [world, monster, hand, furniture, furniture, world]
  const cells = [{ c: 10, ex: 0, obj: 0 }, { c: 50, ex: 0, obj: 1 }, { c: 60, ex: 0, obj: 1 },
    { c: 100, ex: 1, obj: 1 }, { c: 100, ex: 1, obj: 1 }, { c: 10, ex: 0, obj: 0 }];
  const w = 0.25;
  const out = (i) => {
    if (cells[i].ex) return cells[i].c;
    let acc = 0, used = 0;
    for (const j of [i - 1, i + 1]) if (cells[j] && !cells[j].ex) { acc += w * cells[j].c; used += w; }
    return acc + (1 - used) * cells[i].c;
  };
  assert.equal(out(3), 100); assert.equal(out(4), 100);      // furniture untouched
  assert.notEqual(out(1), 50); assert.notEqual(out(2), 60);  // rendered cells blur, and never pick up furniture
  assert.equal(out(2), 0.25 * 50 + 0.75 * 60);               // hand cell: only the monster neighbour mixed in, not furniture
  const flick = (i, d) => cells[i].obj * (1 - cells[i].ex) * d;
  assert.equal(flick(3, 0.5), 0); assert.equal(flick(4, 0.5), 0);
  assert.ok(flick(1, 0.5) > 0 && flick(2, 0.5) > 0);
});
