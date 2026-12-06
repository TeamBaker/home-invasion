// Regression guard: LIGHT BLUR must smooth, not block. Models the separable blur
// pass in js/main.js (kernel plan constants + the stepUv/uTaps/uSigTaps formulas are
// read from the shipped source) on the vis field's 6-texel edge ramp and checks the
// result: monotonic, no staircase, and softer with every extra step of blur.
// v=shadow65 used 5 sparse taps (1.4-3.2 steps apart, 1 texel wide each): the edge
// turned into a staircase whose treads grew with the setting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const num = (re) => { const m = re.exec(src); assert.ok(m, `missing in main.js: ${re}`); return +m[1]; };
const SIGMA = num(/BLUR_SIGMA = ([\d.]+)/), MAX_SP = num(/BLUR_MAX_SPACING = ([\d.]+)/), MAX_TAPS = num(/BLUR_MAX_TAPS = (\d+)/);
assert.match(src, /const spacing = Math\.min\(0\.5 \* sigma, BLUR_MAX_SPACING\);/);
assert.match(src, /uTaps\.value = Math\.min\(Math\.ceil\(3 \* sigma \/ spacing\), BLUR_MAX_TAPS\)/);

const sample = (a, p) => { const n = a.length, x = Math.min(Math.max(p - 0.5, 0), n - 1), i = Math.floor(x), f = x - i; return a[i] * (1 - f) + a[Math.min(i + 1, n - 1)] * f; };
const edgeRamp = (n = 512, edge = 256) => Float64Array.from({ length: n }, (_, i) => { const t = Math.min(Math.max((i - edge) / 6 + 0.5, 0), 1); return t * t * (3 - 2 * t); });

// One pass of the shipped dense Gaussian.
function blurDense(a, lightBlur) {
  const sigma = lightBlur * SIGMA, spacing = Math.min(0.5 * sigma, MAX_SP);
  const taps = Math.min(Math.ceil(3 * sigma / spacing), MAX_TAPS), sigTaps = sigma / spacing;
  return Float64Array.from(a, (_, i) => {
    let s = sample(a, i + 0.5), ws = 1;
    for (let k = 1; k <= taps; k++) { const w = Math.exp(-0.5 * k * k / (sigTaps * sigTaps)); s += w * (sample(a, i + 0.5 + k * spacing) + sample(a, i + 0.5 - k * spacing)); ws += 2 * w; }
    return s / ws;
  });
}
// The shadow65 pass: 5 taps at 1.3846/3.2308 x step, step = LIGHT BLUR * 0.64 texels.
function blurOld(a, lightBlur) {
  const st = lightBlur * 0.64;
  return Float64Array.from(a, (_, i) => { const p = i + 0.5; return 0.227027 * sample(a, p) + 0.316216 * (sample(a, p + 1.3846 * st) + sample(a, p - 1.3846 * st)) + 0.07027 * (sample(a, p + 3.2308 * st) + sample(a, p - 3.2308 * st)); });
}
function ramp(o, lo = 0.02, hi = 0.98) {
  const i0 = o.findIndex((v) => v > lo), i1 = o.findIndex((v) => v > hi);
  return { width: i1 - i0, seg: Array.from(o.slice(i0 - 1, i1 + 2)) };
}
const maxKink = (seg) => { let m = 0; for (let i = 2; i < seg.length; i++) m = Math.max(m, Math.abs(seg[i] - 2 * seg[i - 1] + seg[i - 2])); return m; };
const maxStep = (seg) => { let m = 0; for (let i = 1; i < seg.length; i++) m = Math.max(m, Math.abs(seg[i] - seg[i - 1])); return m; };
const LEVELS = [2, 4, 6, 8, 12, 16, 20];

test('LIGHT BLUR 2..20: the edge is a monotonic ramp with no staircase', () => {
  const a = edgeRamp(), inK = maxKink(ramp(a, 0.001, 0.999).seg);
  for (const b of LEVELS) {
    const { seg } = ramp(blurDense(a, b));
    for (let i = 1; i < seg.length; i++) assert.ok(seg[i] >= seg[i - 1] - 1e-9, `blur ${b}: ramp reverses at ${i}`);
    // never sharper-cornered than the input ramp itself; from blur 4 up, essentially kink-free
    assert.ok(maxKink(seg) <= inK + 1e-9, `blur ${b}: slope kink ${maxKink(seg).toFixed(4)} exceeds the input ramp's ${inK.toFixed(4)}`);
    if (b >= 4) assert.ok(maxKink(seg) < 0.015, `blur ${b}: slope kink ${maxKink(seg).toFixed(4)} (staircase)`);
  }
});

test('more LIGHT BLUR is strictly softer: wider ramp, shallower steepest step', () => {
  const a = edgeRamp();
  let pw = 0, ps = Infinity;
  for (const b of LEVELS) {
    const { width, seg } = ramp(blurDense(a, b)), st = maxStep(seg);
    assert.ok(width > pw, `blur ${b}: width ${width} must exceed ${pw}`);
    assert.ok(st < ps, `blur ${b}: steepest step ${st.toFixed(4)} must be below ${ps.toFixed(4)}`);
    pw = width; ps = st;
  }
});

test('the old sparse kernel (shadow65) is a staircase at default and above; the new one is smoother', () => {
  const a = edgeRamp();
  for (const b of [6, 8, 12, 20]) {
    const o = maxKink(ramp(blurOld(a, b)).seg), n = maxKink(ramp(blurDense(a, b)).seg);
    assert.ok(o > 0.025, `old kernel at blur ${b} should show a staircase kink (${o.toFixed(4)})`);
    assert.ok(n < o / 2, `blur ${b}: new kink ${n.toFixed(4)} must be under half the old ${o.toFixed(4)}`);
  }
});

test('blur cost stays bounded (Quest): at most 2*MAX_TAPS+1 fetches per pass', () => {
  assert.ok(MAX_TAPS <= 24);
  assert.ok(Math.min(Math.ceil(3 * 20 * SIGMA / MAX_SP), MAX_TAPS) <= MAX_TAPS);
});
