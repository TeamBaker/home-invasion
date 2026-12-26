// Pure gait helpers for the rigged monster: derive footstep timing and the clip's own ground speed
// from sampled foot-bone data, and map real ground speed to mixer timeScale. No three.js here.

// Foot-plant phase of a looping height series, as phases in [0,1). ys[i] is sampled at i/n of the loop.
// A foot lands once per loop: only the deepest dip is kept (ignores heel/toe and swing-phase wobble).
export function plantPhases(ys) {
  const n = ys.length;
  let out = null, best = Infinity;
  for (let i = 0; i < n; i++) {
    const p = ys[(i + n - 1) % n], c = ys[i], q = ys[(i + 1) % n];
    if (c <= p && c < q && c < best) {
      // parabolic refinement of the minimum position
      const d = p - 2 * c + q;
      const off = d > 1e-12 ? 0.5 * (p - q) / d : 0;
      best = c;
      out = (((i + off) / n) % 1 + 1) % 1;
    }
  }
  return out === null ? [] : [out];
}

// Ground speed (m/s) the clip itself implies: while a foot is planted (lowest quarter of its height
// range) it slides backwards under the body at exactly the walking speed. ys/zs sampled every dt.
export function stanceSpeed(ys, zs, dt) {
  const n = ys.length;
  let lo = Infinity, hi = -Infinity;
  for (const y of ys) { if (y < lo) lo = y; if (y > hi) hi = y; }
  const cut = lo + (hi - lo) * 0.25;
  let sum = 0, cnt = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    if (ys[i] <= cut && ys[j] <= cut) { sum += Math.abs(zs[j] - zs[i]) / dt; cnt++; }
  }
  return cnt ? sum / cnt : 0;
}

// Real ground speed -> mixer timeScale so the feet stay planted (no sliding). 0 below the pause threshold.
export function speedToTimeScale(speed, clipSpeed, minSpeed = 0.05, maxScale = 3) {
  if (!(clipSpeed > 0) || speed < minSpeed) return 0;
  return Math.min(speed / clipSpeed, maxScale);
}

// Did the loop phase pass any plant phase going prev -> cur (both in [0,1), cur may have wrapped)?
export function crossedPlant(prev, cur, phases) {
  for (let i = 0; i < phases.length; i++) {
    const p = phases[i];
    if (cur >= prev ? (p > prev && p <= cur) : (p > prev || p <= cur)) return true;
  }
  return false;
}

// Contact-shadow look from foot height h above its planted height (m): maxLift = height at which the shadow is gone.
// opacity 1 (planted) -> 0 (lifted), size 1 (planted, tight) -> 1+grow (lifted, soft). Smoothstep: continuous, no popping.
export function contactShadow(h, maxLift, grow = 0.5) {
  const t = maxLift > 0 ? Math.min(Math.max(h / maxLift, 0), 1) : 1;
  const k = t * t * (3 - 2 * t);
  return { opacity: 1 - k, size: 1 + grow * k };
}
