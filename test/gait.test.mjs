// Pure gait seam: foot plants, clip ground speed, speed -> timeScale, plant crossing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { plantPhases, stanceSpeed, speedToTimeScale, crossedPlant, contactShadow } from '../js/gait.js';

test('gait helpers: plants at foot-height minima, timeScale tracks speed, pause at rest', () => {
  const n = 64;
  const ys = Array.from({ length: n }, (_, i) => 0.1 + 0.1 * Math.cos((2 * Math.PI * (i - 16)) / n));   // minimum at i=16+32=48
  const ph = plantPhases(ys);
  assert.equal(ph.length, 1);
  assert.ok(Math.abs(ph[0] - 48 / 64) < 0.02);
  // foot planted (low) while z slides back at 1 m/s
  const zs = Array.from({ length: n }, (_, i) => -i / 32);
  assert.ok(Math.abs(stanceSpeed(ys, zs, 1 / 32) - 1) < 1e-6);
  assert.equal(speedToTimeScale(0.01, 1), 0);
  assert.equal(speedToTimeScale(0.5, 1), 0.5);
  assert.equal(speedToTimeScale(99, 1), 3);
  assert.ok(crossedPlant(0.7, 0.8, [0.75]));
  assert.ok(!crossedPlant(0.7, 0.74, [0.75]));
  assert.ok(crossedPlant(0.95, 0.05, [0.02]));   // wrapped loop
});

test('contactShadow: planted = dark+tight, lifted = faint+soft, monotone and clamped', () => {
  const a = contactShadow(0, 0.2), b = contactShadow(0.1, 0.2), c = contactShadow(0.5, 0.2);
  assert.equal(a.opacity, 1); assert.equal(a.size, 1);
  assert.ok(b.opacity < a.opacity && b.opacity > c.opacity && b.size > a.size && b.size < c.size);
  assert.equal(c.opacity, 0); assert.equal(c.size, 1.5);
});
