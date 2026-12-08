// Pixel-profile check for the beam glow shader (run by hand: node test/beam-profile.check.mjs).
// Renders the REAL fragment shader extracted from js/main.js in headless Chromium against a
// synthetic shadow map (a blocker plane perpendicular to the light axis covering u > u0) and
// compares the pixel alpha with the analytic lit chord computed by brute force from the
// geometry. Also checks: continuity as the edge sweeps, no through-wall light, ASCII-only.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { FLASH } from '../js/flashlight.js';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW_CORE || 'playwright-core');

const src = fs.readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const i0 = src.indexOf('fragmentShader: `', src.indexOf('beamGlow = new THREE.Mesh'));
const i1 = src.indexOf('`,', i0 + 17);
const tpl = src.slice(i0 + 17, i1);
const beamBiasSlope = (FLASH.biasSlopeTexels * (2 * Math.tan(((FLASH.coneAngle + FLASH.fovMargin) * Math.PI) / 360)) / FLASH.shadowRes).toExponential(6);
const frag = new Function('FLASH', 'beamBiasSlope', 'return `' + tpl + '`')(FLASH, beamBiasSlope);
let bad = [...frag].filter((c) => c.charCodeAt(0) > 127);
console.log('gate4 ASCII-only fragment shader:', bad.length === 0 ? 'PASS' : 'FAIL ' + bad.join(''));

const UDIST = 5, OPAC = 0.9, TAN = 0.2, INNER_TAN = 0.1;
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 64, height: 64 } });
const errs = []; page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
page.on('pageerror', (e) => errs.push(String(e)));
await page.setContent('<canvas id=c width=64 height=64></canvas>');
await page.addScriptTag({ type: 'module', content: `
import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js';
const F = ${JSON.stringify(FLASH)};
window.render = (eye, tgtPx, u0, Wb) => {
  const r = window.__r || (window.__r = new THREE.WebGLRenderer({ canvas: document.getElementById('c'), antialias: false, preserveDrawingBuffer: true }));
  r.setSize(64, 64, false); r.setClearColor(0x000000, 1);
  const n = F.near, f = F.range, N = 256;
  const lc = new THREE.PerspectiveCamera(F.coneAngle + F.fovMargin, 1, n, f);
  lc.position.set(0, 0, 0); lc.updateMatrixWorld();
  const data = new Float32Array(N * N);
  const ndcOf = (lin) => (f + n - 2 * n * f / lin) / (f - n);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = (x + 0.5) / N;
    const lin = (Wb !== null && u > u0) ? Wb : f;       // blocker plane at depth Wb for u > u0, else far
    data[y * N + x] = (ndcOf(lin) + 1) / 2;
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RedFormat, THREE.FloatType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter; tex.needsUpdate = true;
  const VP = new THREE.Matrix4().multiplyMatrices(lc.projectionMatrix, lc.matrixWorldInverse);
  const cam = new THREE.PerspectiveCamera(30, 1, 0.05, 50);
  cam.position.set(...eye); cam.lookAt(...tgtPx); cam.updateMatrixWorld();
  const mat = new THREE.ShaderMaterial({
    transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
    uniforms: { uLightPos: { value: new THREE.Vector3() }, uLightDir: { value: new THREE.Vector3(0, 0, -1) },
      uLightVP: { value: VP }, uShadow: { value: tex }, uDist: { value: ${UDIST} }, uOpacity: { value: ${OPAC} },
      uBeamTan: { value: ${TAN} }, uBeamK: { value: 1 + ${TAN} * ${TAN} },
      uInnerBeamTan: { value: ${INNER_TAN} }, uInnerBeamK: { value: 1 + ${INNER_TAN} * ${INNER_TAN} } },
    vertexShader: 'varying vec3 vWorld; void main(){ vWorld=(modelMatrix*vec4(position,1.0)).xyz; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
    fragmentShader: ${JSON.stringify(frag)} });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);   // clip-space quad: every pixel, vWorld unprojected below
  quad.frustumCulled = false;
  mat.vertexShader = 'varying vec3 vWorld; uniform mat4 uInv; void main(){ vec4 p = uInv * vec4(position.xy, 0.5, 1.0); vWorld = p.xyz / p.w; gl_Position = vec4(position.xy, 0.0, 1.0);}';
  mat.uniforms.uInv = { value: new THREE.Matrix4().copy(cam.projectionMatrixInverse).premultiply(cam.matrixWorld) };
  cam.updateProjectionMatrix();
  mat.uniforms.uInv.value.copy(cam.projectionMatrixInverse).premultiply(cam.matrixWorld);
  const scene = new THREE.Scene(); scene.add(quad);
  // shader reads cameraPosition: three provides it for ShaderMaterial from the render camera
  r.render(scene, cam);
  const gl = r.getContext(); const px = new Uint8Array(64 * 64 * 4);
  gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return Array.from(px);
};
window.ready = true;
` });
await page.waitForFunction('window.ready === true', null, { timeout: 60000 });

// ---- analytic prediction from the geometry (independent brute-force integral) ----
function predict(eye, dir, u0, Wb) {
  const half = (FLASH.coneAngle + FLASH.fovMargin) * Math.PI / 360, th = Math.tan(half);
  const bias = (w, tn) => FLASH.biasConst + (FLASH.biasSlopeTexels * 2 * th / FLASH.shadowRes) * w * tn;
  const ds = 1e-4; let lit = 0, litIn = 0;
  for (let t = 0; t < 40; t += ds) {
    const q = eye.map((e, i) => e + (t + ds / 2) * dir[i]);
    const w = -q[2]; if (w < 0 || w > UDIST) continue;
    const perp = Math.hypot(q[0], q[1]); const tn = perp / w;
    if (tn > TAN) continue;
    let ok = true;
    if (Wb !== null) {
      const u = (q[0] / (w * th)) * 0.5 + 0.5;       // uv.x in the light's frustum
      if (u > u0 && w > Wb + bias(Wb, Math.min(tn, FLASH.maxSlope))) ok = false;
    }
    if (ok) { lit += ds; if (tn <= INNER_TAN) litIn += ds; }
  }
  return OPAC * (1 - Math.exp(-3 * (lit + 2 * litIn) / UDIST));
}
const eye = [1.5, 0.0, -1.0], tgt = [-0.5, 0.0, -3.5];
// centre pixel ray
// ray through the centre of pixel (32,32) of the 64x64 render (camera: fov 30, lookAt, up +y)
const pixelRay = (eye, tgt) => {
  const n = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
  const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const f = n(tgt.map((v, i) => v - eye[i])), r = n(cr(f, [0, 1, 0])), u = cr(r, f);
  const k = ((32.5 / 64) * 2 - 1) * Math.tan(15 * Math.PI / 180);
  return n(f.map((v, i) => v + k * r[i] + k * u[i]));
};
const fwd = pixelRay(eye, tgt);
const TOL = 0.02;   // alpha units: 8-bit readback (0.004) + 32-tap march error budget
let maxErr = 0, prev = null, maxStep = 0; const rows = [];
for (let k = 0; k <= 40; k++) {
  const u0 = 0.15 + 0.7 * k / 40;
  const px = await page.evaluate(([e, t, u, w]) => window.render(e, t, u, w), [eye, tgt, u0, 2.0]);
  const a = px[((32 * 64) + 32) * 4] / 255;       // centre pixel, R = alpha (black clear, white-ish colour)
  const p = predict(eye, fwd, u0, 2.0) * 1.0;     // colour.r = 1.0 -> R = alpha
  maxErr = Math.max(maxErr, Math.abs(a - p)); if (prev !== null) maxStep = Math.max(maxStep, Math.abs((a - prev[0]) - (p - prev[1]))); prev = [a, p];
  rows.push([u0.toFixed(3), a.toFixed(3), p.toFixed(3)].join('  '));
}
console.log('u0   measured predicted\n' + rows.join('\n'));
console.log(`gate1 max |measured - analytic| = ${maxErr.toFixed(4)} (tol ${TOL}):`, maxErr <= TOL ? 'PASS' : 'FAIL');
console.log(`gate2 max |d(measured) - d(analytic)| between sweep samples = ${maxStep.toFixed(4)} (edge moves 0.01 uv/step; a hard pop would be the full chord swing):`, maxStep <= 0.01 ? 'PASS' : 'FAIL');
// gate 3: blocker plane covering everything at w=1: nothing beyond may light
{
  const px = await page.evaluate(([e, t, u, w]) => window.render(e, t, u, w), [[0, 0, 4], [0, 0, 0], -1, 1.0]);   // looking down the axis from inside range
  const a = px[((32 * 64) + 32) * 4] / 255, p = predict([0, 0, 4], pixelRay([0, 0, 4], [0, 0, 0]), -1, 1.0);
  const full = predict([0, 0, 4], pixelRay([0, 0, 4], [0, 0, 0]), 2, null);
  console.log(`gate3 through-wall: measured ${a.toFixed(3)} predicted ${p.toFixed(3)} unblocked ${full.toFixed(3)}:`, Math.abs(a - p) <= TOL && a < full - 0.05 ? 'PASS' : 'FAIL');
}
console.log('console/page errors:', errs.length ? errs : 'none');
await browser.close();
