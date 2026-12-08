// Flashlight light model — pure math + GLSL, no three.js import (unit-testable in node).
//
// The beam is a single direct spotlight with a real shadow map and NO bounce light:
//   1. Depth pass: room occluders + monster rendered depth-only from the flashlight
//      into a small depth texture (one pass per frame, not per eye).
//   2. Receiver pass: the same geometry is redrawn stencil-only (colorWrite off). Each
//      fragment survives — and writes stencil=1, erasing the darkness overlay — only if
//      it is inside the cone, within range, faces the light, and is not occluded in the
//      shadow map. So the lit region is computed per pixel on the actual surfaces:
//      raised features light up on their light-facing sides and cast real shadows.
//
// `isLit()` is the exact CPU mirror of the fragment shader's predicate; the shader is
// generated from the same constants, so the unit tests exercise the real decision logic.

export const FLASH = {
  coneAngle: 30,          // degrees, FULL cone angle (old disks effectively spread ~1.45x wider)
  range: 12,              // metres
  near: 0.1,              // shadow camera near plane (metres)
  shadowRes: 512,         // depth-map size; texel ≈ 2.3 mm at 2 m
  fovMargin: 4,           // degrees added to the shadow frustum so the cone edge never clips
  ndotlMin: 0.05,         // surfaces more grazing than ~87° to the beam stay dark (CPU bool twin)
  faceFadeEnd: 0.55,      // grazing faces fade smoothly to dark across this N·L range (shader only)
  biasConst: 0.004,       // metres of constant depth bias
  biasSlopeTexels: 1.5,   // slope-scaled bias, in shadow-map texels
  maxSlope: 8,            // clamp on tan(incidence) for the slope bias
  beamMarchSteps: 32,     // GPU budget: shadow-map taps along a sight ray's chord in the beam haze (lit length is interpolated between taps)
  pcfRadius: 3,           // soft shadow edge: (2r+1)^2 depth taps per lit fragment (r=3 -> 49)
  pcfSpacing: 2,          // shadow-map texels between taps
  pcfSigma: 2,            // Gaussian sigma of the tap weights, in taps (= 4 shadow texels): the edge ramp is ~10 texels, ~4 vis texels
};

export const shadowFov = (cfg = FLASH) => cfg.coneAngle + cfg.fovMargin;
export const coneCos = (cfg = FLASH) => Math.cos((cfg.coneAngle * Math.PI) / 360);
/** World size of one shadow texel per metre of light-space depth. */
export const texelScale = (cfg = FLASH) => (2 * Math.tan((shadowFov(cfg) * Math.PI) / 360)) / cfg.shadowRes;

/**
 * Cone scaled to `pct`% of the stock cone's DIAMETER at every distance (0-100;
 * 100 = the stock cone). Used for both LIGHT DIAMETER (lit area) and BEAM
 * DIAMETER (visible haze). At 100 the values are exactly the constants the
 * shaders used to bake in (toFixed(6)), so the default look is bit-identical.
 * The shadow frustum stays at the stock cone (shadowFov), which contains every
 * scaled cone, so shadows/bias need no change.
 */
export function scaledCone(pct, cfg = FLASH) {
  const p = Math.max(0, Math.min(100, +pct || 0)) / 100;
  const stockHalf = (cfg.coneAngle * Math.PI) / 360;
  if (p >= 1) {
    const tan = +Math.tan(stockHalf).toFixed(6);
    const t32 = Math.fround(tan);   // k as the old shader folded `1.0 + TAN_HALF * TAN_HALF` in float32
    return { half: +stockHalf.toFixed(6), cos: +Math.cos(stockHalf).toFixed(6), tan, k: Math.fround(1 + Math.fround(t32 * t32)) };
  }
  const tan = p * Math.tan(stockHalf);
  const half = Math.atan(tan);
  return { half, cos: Math.cos(half), tan, k: 1 + tan * tan };
}

/**
 * Per-frame form of scaledCone(): returns `(pct) → cone | null` that yields the
 * scaledCone(pct, cfg) values only when `pct` CHANGED since the last call (a
 * slider moved) and null otherwise. scaledCone() allocates a fresh object (plus
 * toFixed strings at 100%) on every call — run from the render loop that was
 * steady garbage every frame, i.e. periodic GC stutter. The steady state here is
 * one integer compare: nothing allocated, nothing (not even a double) boxed, in
 * any JIT tier; the caller writes its uniforms only when it gets a cone.
 */
export function coneOnChange(cfg = FLASH) {
  let last = NaN;
  return (pct) => {
    if (pct === last) return null;
    last = pct;
    return scaledCone(pct, cfg);
  };
}

/** Perspective depth-buffer value (0..1) → linear depth along the light axis. */
export function linearizeDepth(z, near, far) {
  const ndc = z * 2 - 1;
  return (2 * near * far) / (far + near - ndc * (far - near));
}
/** Linear depth along the light axis → depth-buffer value (0..1). Inverse of linearizeDepth. */
export function perspectiveDepth(viewZ, near, far) {
  const ndc = (far + near - (2 * near * far) / viewZ) / (far - near);
  return ndc * 0.5 + 0.5;
}

/** Depth bias (metres) for a receiver at light-space depth `w` with N·L = `ndl`. */
export function shadowBias(w, ndl, cfg = FLASH) {
  const tanT = Math.min(Math.sqrt(Math.max(1 - ndl * ndl, 0)) / ndl, cfg.maxSlope);
  return cfg.biasConst + cfg.biasSlopeTexels * texelScale(cfg) * w * tanT;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.sqrt(dot(a, a));

/**
 * Light-space projection (CPU twin of uLightVP). light = { pos, right, up, fwd } (unit,
 * orthonormal). Returns uv in 0..1 and w = depth along the light axis.
 */
export function lightProject(p, light, cfg = FLASH) {
  const r = sub(p, light.pos);
  const w = dot(r, light.fwd);
  const t = Math.tan((shadowFov(cfg) * Math.PI) / 360);
  return { u: (dot(r, light.right) / (w * t)) * 0.5 + 0.5, v: (dot(r, light.up) / (w * t)) * 0.5 + 0.5, w };
}

/**
 * The per-pixel light decision.
 *   p        world point on a visible surface
 *   n        its geometric normal (either orientation)
 *   eye      viewer position (normal is flipped to face the viewer, like the shader)
 *   light    { pos, right, up, fwd }
 *   sampleDepth(u, v) → raw 0..1 depth from the shadow map
 */
export function isLit(p, n, eye, light, sampleDepth, cfg = FLASH, lightPct = 100) {
  const toL = sub(light.pos, p);
  const d = len(toL);
  if (d > cfg.range) return false;
  const L = [toL[0] / d, toL[1] / d, toL[2] / d];
  if (lightPct < 100) {                 // LIGHT DIAMETER below stock: narrower lit cone
    const c = scaledCone(lightPct, cfg);
    if (c.half <= 0 || -dot(L, light.fwd) < c.cos) return false;
  } else if (-dot(L, light.fwd) < coneCos(cfg)) return false;
  let N = n;
  if (dot(N, sub(eye, p)) < 0) N = [-N[0], -N[1], -N[2]];
  const ndl = dot(N, L) / len(N);
  if (ndl < cfg.ndotlMin) return false;
  const { u, v, w } = lightProject(p, light, cfg);
  const occ = linearizeDepth(sampleDepth(u, v), cfg.near, cfg.range);
  return w - occ <= shadowBias(w, ndl, cfg);
}

/**
 * Soft shadow edge. The occlusion test used to be ONE nearest-sampled compare per
 * vis-field texel, i.e. a 100% hard step that the (much coarser) vis field then
 * sampled: a staircase on every shadow boundary. Now each lit fragment averages
 * (2r+1)^2 compares, Gaussian-weighted, `pcfSpacing` shadow texels apart, so the edge
 * becomes a ~10-texel ramp (a few vis texels) with no tap heavier than ~7%.
 *
 * Each tap compares the RECEIVER-PLANE depth at the tap's own position (the ray
 * through the tap meets the receiver's plane: w = N.(P-O) / N.(F + a R + b U)) against
 * the stored depth, with the same bias as the centre tap. A fixed per-fragment depth
 * would self-shadow (acne) on sloped surfaces as soon as taps leave the centre texel.
 */
export function pcfWeights(cfg = FLASH) {
  const r = cfg.pcfRadius, g = [];
  for (let k = -r; k <= r; k++) g.push(Math.exp(-0.5 * (k * k) / (cfg.pcfSigma * cfg.pcfSigma)));
  const tot = g.reduce((a, b) => a + b, 0);
  const row = g.map((x) => +(x / tot).toFixed(6));   // 1-D weights, sum ~1 (the 2-D kernel is the outer product)
  return { radius: r, spacing: cfg.pcfSpacing, row, reach: r * cfg.pcfSpacing * Math.SQRT2 };
}

/**
 * CPU mirror of the shader's soft shadow test: fraction (0..1) of the kernel that
 * reaches the light for a receiver point `p` with normal `n`. 0 when the cone / range /
 * facing gates fail (same gates as isLit). light = { pos, right, up, fwd }.
 */
export function shadowLitFraction(p, n, eye, light, sampleDepth, cfg = FLASH) {
  const toL = sub(light.pos, p);
  const d = len(toL);
  if (d > cfg.range) return 0;
  const L = [toL[0] / d, toL[1] / d, toL[2] / d];
  if (-dot(L, light.fwd) < coneCos(cfg)) return 0;
  let N = n;
  if (dot(N, sub(eye, p)) < 0) N = [-N[0], -N[1], -N[2]];
  const nl = len(N);
  N = [N[0] / nl, N[1] / nl, N[2] / nl];
  const ndl = dot(N, L);
  if (ndl <= 0) return 0;
  const { u, v, w } = lightProject(p, light, cfg);
  const tanT = Math.min(Math.sqrt(Math.max(1 - ndl * ndl, 0)) / ndl, cfg.maxSlope);
  const bias = cfg.biasConst + cfg.biasSlopeTexels * texelScale(cfg) * w * tanT;
  const t = Math.tan((shadowFov(cfg) * Math.PI) / 360), texA = (2 * t) / cfg.shadowRes;
  const nF = dot(N, light.fwd), nR = dot(N, light.right), nU = dot(N, light.up);
  const den0 = nF + (u * 2 - 1) * t * nR + (v * 2 - 1) * t * nU;
  const k = pcfWeights(cfg), lim = cfg.maxSlope * texelScale(cfg) * w * k.reach;
  let lit = 0;
  for (let j = -k.radius; j <= k.radius; j++) for (let i = -k.radius; i <= k.radius; i++) {
    const ox = i * k.spacing, oy = j * k.spacing;
    const den = den0 + (ox * nR + oy * nU) * texA;
    const dW = Math.max(-lim, Math.min(lim, w * (Math.abs(den) > 1e-5 ? den0 / den : 1) - w));
    const occ = linearizeDepth(sampleDepth(u + ox / cfg.shadowRes, v + oy / cfg.shadowRes), cfg.near, cfg.range);
    if (w + dW - occ <= bias) lit += k.row[i + k.radius] * k.row[j + k.radius];
  }
  return lit;
}

const f = (x) => (Number.isInteger(x) ? x.toFixed(1) : String(x));

/** GLSL for the receiver (stencil-writing) material — same predicate as isLit(). */
export function receiverShaders(cfg = FLASH, opts = {}) {
  const thru = opts.thru === true;
  const pcfK = pcfWeights(cfg);
  const vertexShader = /* glsl */ `
    varying vec3 vWorld;
    void main() {
      vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`;
  const fragmentShader = /* glsl */ `
    ${thru ? '#define THRU 1' : ''}
    uniform vec3 uLightPos;
    uniform vec3 uLightDir;
    uniform mat4 uLightVP;
    uniform sampler2D uShadow;
    varying vec3 vWorld;
    const float RANGE = ${f(cfg.range)};
    const float NEAR = ${f(cfg.near)};
    // LIGHT DIAMETER: the lit cone is live (uniforms from scaledCone(); at 100%
    // they equal the old baked constants exactly).
    uniform float uConeCos;
    uniform float uHalfAngle;
    uniform float uInnerConeCos;
    uniform float uInnerHalfAngle;
    #define CONE_COS uConeCos
    #define HALF_ANGLE uHalfAngle
    #define INNER_CONE_COS uInnerConeCos
    #define INNER_HALF_ANGLE uInnerHalfAngle
    const float BIAS_CONST = ${f(cfg.biasConst)};
    const float BIAS_SLOPE = ${(cfg.biasSlopeTexels * texelScale(cfg)).toExponential(6)};
    const float MAX_SLOPE = ${f(cfg.maxSlope)};
    // Soft shadow edge (see pcfWeights): binomial taps, receiver-plane depth per tap.
    const float SHADOW_RES = ${f(cfg.shadowRes)};
    const float TAN_HALF = ${(Math.tan((shadowFov(cfg) * Math.PI) / 360)).toExponential(6)};
    const float TEXEL_T = ${texelScale(cfg).toExponential(6)};
    const float PCF_STEP = ${f(cfg.pcfSpacing)};
    const float PCF_REACH = ${pcfK.reach.toFixed(4)};
    uniform vec3 uLightRight;
    uniform vec3 uLightUp;
    float pcfW(int k) {
      int a = abs(k);
${pcfK.row.slice(pcfK.radius, -1).map((wv, a) => '      if (a == ' + a + ') return ' + f(wv) + ';').join('\n')}
      return ${f(pcfK.row[2 * pcfK.radius])};
    }
    uniform float uDist;
    uniform float uOverReach;
    uniform float uClass;
    uniform float uFade;
    // Nearest-surface rule: the vis target has a depth buffer, so a receiver that is NOT
    // lit must still write (zero light + its depth) instead of discarding, otherwise the
    // lit wall BEHIND a creature / furniture leaks its light onto it. All the per-pixel
    // rejects below use this; only the uniform 0% LIGHT DIAMETER early-out still discards.
    #define REJECT { gl_FragColor = vec4(1.0, 0.0, uClass, 0.0); return; }
    float linZ(float z) {
      float ndc = z * 2.0 - 1.0;
      return 2.0 * NEAR * RANGE / (RANGE + NEAR - ndc * (RANGE - NEAR));
    }
    void main() {
      if (HALF_ANGLE <= 0.0) discard;   // LIGHT DIAMETER 0%: no lit area (also keeps smoothstep edges ordered)
      // Derivatives taken before any per-pixel early-out (uniform control flow).
      vec3 dN = cross(dFdx(vWorld), dFdy(vWorld));
      vec3 toL = uLightPos - vWorld;
      float d = length(toL);
      vec3 L = toL / d;
      
      // Distance attenuation: LINEAR fade to black from the flashlight to the
      // FALLOFF DISTANCE (uDist, metres). Fully lit at the lamp, zero exactly at
      // uDist. FLASH OVER is a shorter linear window inside this same distance.
      float falloffFactor = clamp(1.0 - d / uDist, 0.0, 1.0);
      
      // FLASH FADE = a DARK VEIL that fades IN over the beam from the cone edge
      // inward — the light itself never dims. The light contribution (A, G) is
      // full strength (distance falloff only) everywhere the cone reaches; the
      // veil opacity (R) ramps 0 → 1 from the inner fade radius out to the cone
      // edge and is composited as darkness ON TOP of the light by coneDarkness /
      // flashlightOver. uFade 0 = hard edge (no veil), 1 = veil spans the outer
      // 75% of the cone radius.
      float coneDot = dot(-L, uLightDir);
      float veil = 1.0 - step(CONE_COS, coneDot);
      if (uFade > 0.0) {
        float innerCos = cos(HALF_ANGLE * (1.0 - 0.75 * uFade));
        veil = 1.0 - smoothstep(CONE_COS, innerCos, coneDot);
      }
      float visibility = falloffFactor;
      float shape = 1.0;

      if (visibility <= 0.0 || veil >= 1.0 || d > RANGE || coneDot < CONE_COS) REJECT;
      
      // Flat geometric normal from screen derivatives (no normal attribute needed),
      // oriented toward the viewer: we can only see the lit side if the light is on our side.
      vec3 N = normalize(dN);
      if (dot(N, cameraPosition - vWorld) < 0.0) N = -N;
      float ndl = dot(N, L);
      #ifndef THRU
      if (ndl <= 0.0) REJECT;
      #endif
      vec4 lc = uLightVP * vec4(vWorld, 1.0);
      vec2 uv = lc.xy / lc.w * 0.5 + 0.5;
      float tanT = min(sqrt(max(1.0 - ndl * ndl, 0.0)) / ndl, MAX_SLOPE);
      float bias = BIAS_CONST + BIAS_SLOPE * lc.w * tanT;
      // Soft shadow edge: weighted fraction of the (2r+1)^2 taps that reach the light. Each tap
      // compares the receiver-plane depth at its own position (no acne on slopes) with
      // the same bias as the centre tap; the centre tap is exactly the old single test.
      float nF = dot(N, uLightDir), nR = dot(N, uLightRight), nU = dot(N, uLightUp);
      float den0 = nF + (uv.x * 2.0 - 1.0) * TAN_HALF * nR + (uv.y * 2.0 - 1.0) * TAN_HALF * nU;
      float texA = 2.0 * TAN_HALF / SHADOW_RES;
      float lim = MAX_SLOPE * TEXEL_T * lc.w * PCF_REACH;
      float lit = 0.0;
      for (int j = -${pcfK.radius}; j <= ${pcfK.radius}; j++) {
        for (int i = -${pcfK.radius}; i <= ${pcfK.radius}; i++) {
          vec2 o = vec2(float(i), float(j)) * PCF_STEP;
          float den = den0 + (o.x * nR + o.y * nU) * texA;
          float dW = clamp(lc.w * (abs(den) > 1e-5 ? den0 / den : 1.0) - lc.w, -lim, lim);
          float occ = linZ(texture2D(uShadow, uv + o / SHADOW_RES).r);
          lit += pcfW(i) * pcfW(j) * step(lc.w + dW - occ, bias);
        }
      }
      if (lit <= 0.0) REJECT;
      
      // G = over-bright amount: the beam's FULL shape (same dimensions as the main
      // light; the FLASH FADE veil is NOT baked in — it is laid over the white
      // downstream, like the darkness) scaled by the FLASH OVER linear reach
      // (white at the lamp, zero at uOverReach). A = full visibility (with the
      // distance falloff) for the darkness removal.
      float overShape = shape * clamp(1.0 - d / uOverReach, 0.0, 1.0) * step(0.0001, uOverReach);
      // B = surface class: 1 = dynamic mesh (furniture), 0 = structure
      // (walls / floor / ceiling / monster). Gates where the blur applies.
      // The FLASH FADE veil is folded INTO the light here (A and G are
      // premultiplied by 1 - veil) instead of being composited downstream from
      // a separate channel. Per pixel the result is identical
      // (mix(base·(1-m·a), base, veil) == base·(1 - m·a·(1-veil))), but the
      // vis texture is bilinearly filtered (and blurred) at a lower resolution
      // than the eye buffer: filtering light and veil SEPARATELY across the
      // cone edge mixed "lit, fully veiled" with "unlit, no veil" into "half
      // lit, half veiled" — a thin ring of mask removal just outside the fade.
      // The product filters to ~0 there, so the fade ends exactly at the edge.
      // R = veil opacity (diagnostic only — already applied to A and G).
      float unveiled = 1.0 - veil;
      // INNER LIGHT: additional contribution from inner cone
      float innerConeDot = dot(-L, uLightDir);
      float innerVeil = 1.0 - step(INNER_CONE_COS, innerConeDot);
      if (uFade > 0.0) {
        float innerInnerCos = cos(INNER_HALF_ANGLE * (1.0 - 0.75 * uFade));
        innerVeil = 1.0 - smoothstep(INNER_CONE_COS, innerInnerCos, innerConeDot);
      }
      float innerVisibility = falloffFactor;
      float innerShape = 1.0;
      
      if (innerVisibility > 0.0 && innerVeil < 1.0 && innerConeDot >= INNER_CONE_COS) {
        float innerUnveiled = 1.0 - innerVeil;
        // Add inner light contribution (hotspot)
        overShape += innerShape * clamp(1.0 - d / uOverReach, 0.0, 1.0) * step(0.0001, uOverReach) * innerUnveiled;
        visibility += innerVisibility * innerUnveiled;
      }
      
      gl_FragColor = vec4(veil, overShape * unveiled * lit, uClass, visibility * unveiled * lit);
    }`;
  return { vertexShader, fragmentShader };
}
