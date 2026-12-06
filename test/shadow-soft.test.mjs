// Regression guard: shadow edges must be SOFT (a ramp a few vis texels wide) without
// touching shadow correctness. v=shadow66 decided occlusion with ONE nearest-sampled
// compare, i.e. a 100% step per vis texel that walls/floors (blur-exempt) sent straight
// to the screen: a staircase on every shadow boundary. The receiver now averages a
// Gaussian kernel of compares, each against the receiver-plane depth at the tap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FLASH, shadowFov, perspectiveDepth, isLit, shadowLitFraction, pcfWeights, receiverShaders } from '../js/flashlight.js';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => mul(a, 1 / Math.hypot(...a));
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function makeLight(pos, target) {
  const fwd = norm(sub(target, pos)), right = norm(cross(fwd, [0, 1, 0]));
  return { pos, fwd, right, up: cross(right, fwd) };
}
// CPU depth pass over planes: { point, normal, covers(X) } - exact depth at every texel centre, nearest lookup.
function bakeMap(light, planes, res = FLASH.shadowRes) {
  const t = Math.tan((shadowFov() * Math.PI) / 360), map = new Float32Array(res * res).fill(1);
  for (let y = 0; y < res; y++) for (let x = 0; x < res; x++) {
    const sx = ((x + 0.5) / res * 2 - 1) * t, sy = ((y + 0.5) / res * 2 - 1) * t;
    const d = add(add(light.fwd, mul(light.right, sx)), mul(light.up, sy));
    let best = Infinity;
    for (const p of planes) {
      const den = dot(p.normal, d); if (Math.abs(den) < 1e-9) continue;
      const w = dot(p.normal, sub(p.point, light.pos)) / den;
      if (w > FLASH.near && w < best && p.covers(add(light.pos, mul(d, w)))) best = w;
    }
    if (best < FLASH.range) map[y * res + x] = perspectiveDepth(best, FLASH.near, FLASH.range);
  }
  return (u, v) => map[Math.min(res - 1, Math.max(0, Math.floor(v * res))) * res + Math.min(res - 1, Math.max(0, Math.floor(u * res)))];
}
const eyeOf = (light) => add(light.pos, [0, 0, 0.5]);

test('kernel: normalised, symmetric, centre-heavy, no tap above 6%', () => {
  const k = pcfWeights();
  assert.equal(k.row.length, 2 * k.radius + 1);
  assert.ok(Math.abs(k.row.reduce((a, b) => a + b, 0) - 1) < 1e-5);
  k.row.forEach((w, i) => assert.equal(w, k.row[k.row.length - 1 - i]));
  assert.ok(k.row[k.radius] * k.row[k.radius] < 0.06);
});

test('shader: soft test is wired into the receiver and keeps the REJECT / nearest-surface rules', () => {
  for (const thru of [false, true]) {
    const fs = receiverShaders(FLASH, { thru }).fragmentShader;
    assert.match(fs, /uniform vec3 uLightRight;/);
    assert.match(fs, /lit \+= pcfW\(i\) \* pcfW\(j\) \* step\(lc\.w \+ dW - occ, bias\);/);
    assert.match(fs, /if \(lit <= 0\.0\) REJECT;/);          // fully shadowed = exactly the old REJECT
    assert.match(fs, /overShape \* unveiled \* lit, uClass, visibility \* unveiled \* lit/);
    assert.equal((fs.match(/texture2D\(uShadow/g) || []).length, 1);
  }
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
  assert.match(main, /u\.uLightRight\.value\.setFromMatrixColumn\(lightCam\.matrixWorld, 0\)/);   // in place: no per-frame allocation
  assert.match(main, /uLightRight: \{ value: new THREE\.Vector3/);
  assert.equal(FLASH.shadowRes, 512, 'sampling quality, not shadow-map resolution, is the fix');
});

// A wall 2.5 m away, an occluder plane 0.8 m from the light covering x > 0 (as seen on the wall).
const light = makeLight([0, 0, 0], [0, 0, -2.5]);
const wallN = [0, 0, 1];
const EDGE_X = 0.05;                                                      // occluder edge x at z=-0.8 -> wall x = EDGE_X * 2.5/0.8
const occ2 = { point: [0, 0, -0.8], normal: [0, 0, 1], covers: (X) => X[0] > EDGE_X };
const wallEdge = EDGE_X * 2.5 / 0.8;

test('edge ramp: monotone, step per vis texel <= 30% Quest / 35% desktop (was 100%), same 50% position', () => {
  const sm = bakeMap(light, [occ2]);                                       // only the occluder: the wall is the receiver
  const eye = eyeOf(light);
  const texelWorld = FLASH.shadowRes ? (2 * Math.tan((shadowFov() * Math.PI) / 360) * 2.5) / FLASH.shadowRes : 0;   // metres per shadow texel at the wall
  for (const visTexels of [1.6, 2.6]) {                                     // Quest-ish and desktop-ish vis texel, in shadow texels
    const step = visTexels * texelWorld;
    let prev = null, maxStep = 0, hardMax = 0, prevHard = null, cross50 = null;
    for (let x = wallEdge - 14 * texelWorld, i = 0; x < wallEdge + 14 * texelWorld; x += step, i++) {
      const P = [x, 0, -2.5];
      const fr = shadowLitFraction(P, wallN, eye, light, sm);
      const hard = isLit(P, wallN, eye, light, sm) ? 1 : 0;
      if (prev !== null) { assert.ok(fr <= prev + 1e-9, `monotone at x=${x}`); maxStep = Math.max(maxStep, prev - fr); hardMax = Math.max(hardMax, Math.abs(prevHard - hard)); }
      if (prev !== null && prev >= 0.5 && fr < 0.5) cross50 = x;
      prev = fr; prevHard = hard;
    }
    assert.equal(hardMax, 1, 'the old test is a full step');
    assert.ok(maxStep <= (visTexels < 2 ? 0.30 : 0.35), `vis texel ${visTexels}: max step ${maxStep.toFixed(3)}`);
    assert.ok(cross50 !== null && Math.abs(cross50 - wallEdge) <= 1.5 * texelWorld + step, '50% contour stays on the geometric edge');
  }
});

test('no acne: sloped surfaces stay fully lit wherever the old test lit them (incidence 0-80 deg, 1-6 m)', () => {
  for (const incDeg of [0, 30, 55, 70, 80]) for (const dist of [1, 3, 6]) {
    const n = [Math.sin(incDeg * Math.PI / 180), 0, Math.cos(incDeg * Math.PI / 180)];
    const lt = makeLight([0, 0, 0], [0, 0, -dist]);
    const pl = { point: [0, 0, -dist], normal: n, covers: () => true };
    const sm = bakeMap(lt, [pl]);
    const eye = eyeOf(lt);
    for (const off of [-0.12, 0, 0.1]) {
      // point on the plane along the ray through screen offset `off` (kept inside the cone)
      const d = norm([off, 0.03, -1]);
      const w = dot(n, sub(pl.point, lt.pos)) / dot(n, d);
      const P = add(lt.pos, mul(d, w));
      if (!isLit(P, n, eye, lt, sm)) continue;
      const fr = shadowLitFraction(P, n, eye, lt, sm);
      assert.ok(fr > 0.999, `acne at incidence ${incDeg} deg, ${dist} m, off ${off}: lit fraction ${fr}`);
    }
  }
});

test('occlusion unchanged: nothing leaks through, no peter-panning, shadow is exactly as deep as before', () => {
  const eye = eyeOf(light);
  // Receiver behind a full occluder: dark for any gap above the bias, lit for a contact-level gap - same call as isLit.
  for (const gap of [0.0015, 0.003, 0.02, 0.1, 0.5, 1.5]) {
    const z = -1.0 - gap;
    const pl = { point: [0, 0, -1.0], normal: [0, 0, 1], covers: () => true };
    const sm = bakeMap(light, [pl]);
    const P = [0.05, 0.02, z];
    const hard = isLit(P, wallN, eye, light, sm), fr = shadowLitFraction(P, wallN, eye, light, sm);
    assert.equal(fr > 0, hard, `gap ${gap} m: soft ${fr} vs hard ${hard}`);
    if (gap >= 0.02) assert.equal(fr, 0, `light leaks through a ${gap} m gap`);
  }
  // Fully inside a shadow region (>= 8 texels from the edge): exactly 0, so the interior is untouched.
  const sm = bakeMap(light, [occ2]);
  assert.equal(shadowLitFraction([wallEdge + 0.2, 0, -2.5], wallN, eye, light, sm), 0);
  assert.ok(shadowLitFraction([wallEdge - 0.2, 0, -2.5], wallN, eye, light, sm) > 1 - 1e-9);
});
