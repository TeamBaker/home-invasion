// shadow79: (1) the per-plane pose poll is time-sliced (budget per frame, no 1 Hz burst, no per-frame
// XRPose garbage), (2) no Map-entry destructuring loops in per-frame code, (3) pose-ordering invariants
// of the frame loop: the head pose is pulled before anything that derives from it, and the darkness-mask
// passes take their eye cameras from the XR cameras of the same frame.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RoomModel, poseDue, POSE_BUDGET } from '../js/roommodel.js';
import { fakeFrame, horizPlane } from '../js/simroom.js';

test('poseDue: each plane polled once per stride, ~budget per frame, small scans every frame', () => {
  for (const n of [5, 9, 20, 33, 100]) {
    const stride = Math.ceil(n / POSE_BUDGET);
    const polled = new Array(n).fill(0);
    let worst = 0;
    for (let tick = 7; tick < 7 + stride; tick++) {   // any window of `stride` frames
      let due = 0;
      for (let i = 0; i < n; i++) if (poseDue(i, tick, n)) { polled[i]++; due++; }
      worst = Math.max(worst, due);
    }
    assert.ok(polled.every((c) => c === 1), `n=${n}: every plane exactly once per ${stride} frames`);
    assert.ok(worst <= POSE_BUDGET, `n=${n}: at most ${POSE_BUDGET} per frame (worst ${worst})`);
  }
  for (const n of [0, 1, POSE_BUDGET]) for (let i = 0; i < n; i++) assert.ok(poseDue(i, 123, n), `n=${n} polls everything`);
});

function manyPlanes(n) {
  const d = [horizPlane('floor', 0, -3, -3, 3, 3)];
  for (let i = 1; i < n; i++) d.push(horizPlane('table', 0.7, -2 + (i % 5) * 0.1, -2, -1.5 + (i % 5) * 0.1, -1.5));
  return d;
}

test('RoomModel.ingest: steady scan polls a budget of poses per frame; moved plane still found within one stride', () => {
  const N = 24, descs = manyPlanes(N), stride = Math.ceil(N / POSE_BUDGET);
  const { frame, refSpace, planes } = fakeFrame(descs);
  let calls = 0;
  const gp = frame.getPose;
  frame.getPose = (s, r) => { calls++; return gp(s, r); };
  const m = new RoomModel();
  m.ingest(frame, refSpace);                      // first sight: every plane is read
  assert.equal(calls, N);
  assert.ok(m.dirty); m.rebuild(); assert.ok(!m.dirty);
  calls = 0;
  const F = 60;
  for (let f = 0; f < F; f++) m.ingest(frame, refSpace);
  assert.ok(calls <= POSE_BUDGET * F, `${calls} getPose calls over ${F} steady frames (was ${N * F})`);
  assert.ok(calls >= (N - 1) * F / stride, 'every plane still polled periodically');
  assert.ok(!m.dirty, 'static scan stays clean');
  // a pose move with an unchanged lastChangedTime is picked up within one stride
  descs[3].matrix[12] += 0.5;
  let frames = 0;
  while (!m.dirty && frames < 2 * stride) { m.ingest(frame, refSpace); frames++; }
  assert.ok(m.dirty && frames <= stride, `moved plane noticed after ${frames} frames (stride ${stride})`);
  m.rebuild();
  // a lastChangedTime bump is processed the same frame (no slicing for real changes)
  for (const p of planes) if (p.semanticLabel === 'floor') p.lastChangedTime = 2;
  descs[0].matrix[12] += 0.25;
  m.ingest(frame, refSpace);
  assert.ok(m.dirty, 'changed plane handled immediately');
});

test('RoomModel.ingest: planes leaving the set are still dropped (takeGone)', () => {
  const descs = manyPlanes(10);
  const { frame, refSpace, planes } = fakeFrame(descs);
  const m = new RoomModel();
  m.ingest(frame, refSpace); m.rebuild();
  assert.equal(m.planes.size, 10);
  const victim = [...planes][4]; planes.delete(victim);
  m.ingest(frame, refSpace);
  assert.equal(m.planes.size, 9); assert.ok(m.dirty);
});

const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const code = (s) => s.replace(/\/\/.*$/gm, '');
const fn = (src, re) => { const m = src.match(re); assert.ok(m, 'function found: ' + re); return code(m[0]); };

test('per-frame code has no Map-entry destructuring loops (entry array + iterator result per element per frame)', () => {
  const bodies = [
    fn(main, /\nfunction renderFlashlightShadow\(r\) \{[\s\S]*?\n\}\n/),
    fn(main, /\nfunction _syncFloorProxies\(\) \{[\s\S]*?\n\}\n/),
    fn(readFileSync(new URL('../js/roommodel.js', import.meta.url), 'utf8'), /\n  ingest\(frame, refSpace\) \{[\s\S]*?\n  \}\n/),
  ];
  for (const b of bodies) assert.ok(!/for \(const \[/.test(b), 'no `for (const [k, v] of map)` in a per-frame body');
});

test('frame loop pose order: head pose first, then everything derived from it, render last', () => {
  const loop = fn(main, /\nfunction loop\(time, frame\) \{[\s\S]*?\n\}\n/);
  const at = (needle) => { const i = loop.indexOf(needle); assert.ok(i >= 0, 'loop has ' + needle); return i; };
  const pose = at('renderer.xr.updateCamera(camera)');
  for (const later of ['room.update(', 'readInput(', 'updateLocomotion(', 'updateHead()', 'updateFlashlightPosition()', 'updateMonster(', 'renderer.render(']) {
    assert.ok(pose < at(later), `updateCamera precedes ${later}`);
  }
  assert.ok(at('updateLocomotion(') < at('updateFlashlightPosition()') && at('updateFlashlightPosition()') < at('renderer.render('), 'locomotion → light pose → render');
});

test('mask consumers take this frame\'s XR eye cameras (visibility RT, pixel world pass)', () => {
  const vis = fn(main, /\nfunction renderFlashlightShadow\(r\) \{[\s\S]*?\n\}\n/);
  assert.ok(/const xrSub = r\.xr\.getCamera\(\)\.cameras;[\s\S]*visEyeL\.matrixWorld\.copy\(xrSub\[0\]\.matrixWorld\)[\s\S]*visEyeR\.matrixWorld\.copy\(xrSub\[1\]\.matrixWorld\)/.test(vis));
  // and it runs from scene.onBeforeRender, i.e. inside render() after three's own updateCamera
  assert.ok(/scene\.onBeforeRender = function[\s\S]*flashHook\.call/.test(main));
});
