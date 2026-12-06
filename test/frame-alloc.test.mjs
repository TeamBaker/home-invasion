// Regression guard for the periodic stutter class: steady per-frame garbage in
// the render loop → periodic GC pauses (v=shadow56 killed it; shadow59/62 brought
// it back via a scaledCone() call per frame in renderFlashlightShadow).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PerformanceObserver, constants } from 'node:perf_hooks';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { scaledCone, coneOnChange } from '../js/flashlight.js';

test('coneOnChange: scaledCone values when the slider value changes, null while it is unchanged', () => {
  const get = coneOnChange();
  let prev = NaN;
  for (const pct of [100, 100, 50, 50, 0, 35, 100, 100, 75]) {
    const c = get(pct);
    if (pct === prev) assert.equal(c, null, `unchanged ${pct}% → null (nothing computed or allocated)`);
    else assert.deepEqual(c, scaledCone(pct), `changed → values identical to scaledCone(${pct})`);
    prev = pct;
  }
});

setFlagsFromString('--expose-gc');
const fullGC = runInNewContext('gc');   // start each window with an empty young generation
const tick = () => new Promise((r) => setTimeout(r, 50));

// Run `frame` n times; report minor GCs (scavenges) seen and JS heap growth per frame.
async function measure(frame, n) {
  fullGC();
  await tick();   // let that GC's entry drain before observing
  let scavenges = 0;
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) if (e.detail?.kind === constants.NODE_PERFORMANCE_GC_MINOR) scavenges++;
  });
  obs.observe({ entryTypes: ['gc'] });
  let sink = 0;
  const h0 = process.memoryUsage().heapUsed;
  for (let i = 0; i < n; i++) sink += frame();
  const h1 = process.memoryUsage().heapUsed;
  await tick();   // gc entries are delivered async
  obs.disconnect();
  assert.ok(Number.isFinite(sink));
  return { scavenges, bytesPerFrame: (h1 - h0) / n };
}

test('flashlight per-frame cone refresh allocates nothing in the steady state', async () => {
  const lightDiameter = 100, innerLightDiameter = 50;   // shipped defaults
  // The shadow62 code: a fresh scaledCone() per frame. Proves the probe sees this class.
  const before = await measure(() => {
    const lc = scaledCone(lightDiameter);
    const ic = scaledCone(Math.min(lightDiameter, innerLightDiameter));
    return lc.cos + ic.half;
  }, 300_000);
  assert.ok(before.scavenges > 0, `old per-frame scaledCone path must be caught (saw ${before.scavenges} scavenges)`);

  // Shape of renderFlashlightShadow's cone refresh, with the uniforms it writes.
  const u = { uConeCos: { value: 0 }, uHalfAngle: { value: 0 }, uInnerConeCos: { value: 0 }, uInnerHalfAngle: { value: 0 } };
  const light = coneOnChange(), inner = coneOnChange();
  const frame = () => {
    const lc = light(lightDiameter);
    if (lc) { u.uConeCos.value = lc.cos; u.uHalfAngle.value = lc.half; }
    const ic = inner(Math.min(lightDiameter, innerLightDiameter));
    if (ic) { u.uInnerConeCos.value = ic.cos; u.uInnerHalfAngle.value = ic.half; }
    return 1;
  };
  for (let i = 0; i < 50_000; i++) frame();   // warm-up / tier-up
  const after = await measure(frame, 100_000);
  assert.equal(after.scavenges, 0, 'no GC while the steady-state frames run');
  assert.ok(after.bytesPerFrame < 1, `steady-state cone refresh allocates ${after.bytesPerFrame.toFixed(2)} B/frame (old path: GC'd ${before.scavenges}x)`);
});

test('render-loop flashlight pass stays allocation-free in source (no per-frame scaledCone/toFixed/new)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
  const m = main.match(/\nfunction renderFlashlightShadow\(r\) \{[\s\S]*?\n\}\n/);
  assert.ok(m, 'renderFlashlightShadow found');
  const body = m[0].replace(/\/\/.*$/gm, '');   // code only
  assert.ok(!/scaledCone\(/.test(body), 'per-frame cone values must come from coneOnChange(), not scaledCone()');
  assert.ok(!/\.toFixed\(/.test(body), 'no string formatting per frame');
  assert.ok(!/\bnew\s+[A-Z]/.test(body), 'no object construction per frame');
});

// Monster nav runs every frame (setTarget + steer). A continuous chase on the user's real scan,
// through every steering mode. Allocation is attributed with V8's sampling heap profiler to
// code in navgrid.js (call wrappers are kept out of line so nav allocations cannot hide in the
// harness frame, and harness allocations cannot be blamed on nav).
test('monster nav per frame (setTarget + steer on the real scan, all modes) allocates nothing', async () => {
  const { Session } = await import('node:inspector/promises');
  const { NavGrid } = await import('../js/navgrid.js');
  const { RoomModel } = await import('../js/roommodel.js');
  setFlagsFromString('--allow-natives-syntax');
  const noInline = runInNewContext('(f) => %NeverOptimizeFunction(f)');
  const fx = JSON.parse(readFileSync(new URL('./fixtures/real-house-nav.json', import.meta.url), 'utf8'));
  const sh = new RoomModel().nav, g = new NavGrid({ cell: sh.cell, radius: sh.radius });
  g.build({ ...fx, points: Float32Array.from(fx.points) }, { x: 0, z: 0 });
  const stand = [];
  for (let k = 0; k < g.raw.length; k++) if (g.raw[k] === 0) stand.push(k);
  const P = [];
  for (let i = 0; i < 61; i++) { const k = stand[(i * 2654435761 >>> 0) % stand.length]; P.push(g.centerX(k), g.centerZ(k)); }
  const out = { x: 0, z: 0, mode: '' }, pos = { x: 0.5, z: 0.5 }, modes = new Set();
  const target = (x, z) => g.setTarget(x, z), steer = (x, z, tx, tz) => g.steer(x, z, tx, tz, out);
  noInline(target); noInline(steer);
  let f = 0, pi = 0;
  const respawn = () => { g.setTarget(P[pi], P[pi + 1]); const p = g.pickSpawn(P[pi], P[pi + 1], 1, 0, 6); pos.x = p.x; pos.z = p.z; };
  respawn();
  const frame = () => {
    if (++f % 288 === 0) { pi = (pi + 2) % P.length; if (f % 1440 === 0) return 0; }   // player moves on every 4 s; warm-up respawns every 20 s
    target(P[pi], P[pi + 1]);
    const wp = steer(pos.x, pos.z, P[pi], P[pi + 1]);
    const sx = wp.x - pos.x, sz = wp.z - pos.z, sl = Math.sqrt(sx * sx + sz * sz);
    if (sl > 1e-4) {
      const k = Math.min(0.0125, sl) / sl, x = pos.x + sx * k, z = pos.z + sz * k;
      if (wp.mode === 'escape' || g.passable(x, z)) { pos.x = x; pos.z = z; }
    }
    return 1;
  };
  for (let i = 0; i < 60000; i++) { if (!frame()) respawn(); modes.add(out.mode); }   // warm-up
  for (const m of ['direct', 'path', 'approach']) assert.ok(modes.has(m), `exercised '${m}' (saw ${[...modes]})`);

  const navBytes = async (fn, n) => {
    const ses = new Session(); ses.connect();
    await ses.post('HeapProfiler.startSampling', { samplingInterval: 64, includeObjectsCollectedByMinorGC: true, includeObjectsCollectedByMajorGC: true });
    for (let i = 0; i < n; i++) fn();
    const { profile } = await ses.post('HeapProfiler.stopSampling');
    ses.disconnect();
    let bytes = 0;
    const walk = (node) => { if (node.callFrame.url.endsWith('/navgrid.js')) bytes += node.selfSize; node.children.forEach(walk); };
    walk(profile.head);
    return bytes / n;
  };
  // The probe sees nav allocations: pickSpawn returns a fresh {x, z} each call.
  const caught = await navBytes(() => g.pickSpawn(P[0], P[1], 1, 0, 6), 300);
  assert.ok(caught > 8, `probe must catch nav allocations (pickSpawn: ${caught.toFixed(1)} B/call)`);
  const perFrame = await navBytes(frame, 100000);   // no respawns (pickSpawn is a spawn event, not per frame)
  assert.ok(perFrame < 0.5, `nav allocates ${perFrame.toFixed(2)} B/frame`);
});
