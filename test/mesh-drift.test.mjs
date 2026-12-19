// A re-localisation moves every pose in the reference space. Planes were re-polled for it; scene
// meshes were frozen at their first pose, so mesh-derived nav obstacles drifted off the planes
// (red tiles on open floor). Meshes now follow on the same budgeted poll.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomModel, POSE_BUDGET } from '../js/roommodel.js';
import { fakeFrame, horizPlane } from '../js/simroom.js';

const CUBE_V = [], CUBE_I = [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 1, 1, 4, 5, 1, 5, 2, 2, 5, 6, 2, 6, 3, 3, 6, 7, 3, 7, 4, 3, 4, 0];
for (const y of [0, 1.2]) for (const [x, z] of [[-0.3, -0.3], [0.3, -0.3], [0.3, 0.3], [-0.3, 0.3]]) CUBE_V.push(x, y, z);
const mat = (x, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1];

function setup() {
  const { frame, refSpace } = fakeFrame([horizPlane('floor', 0, -4, -4, 4, 4)]);
  const space = { id: 'mesh' }, pose = { matrix: mat(1, 1) };
  frame.detectedMeshes = new Set([{ meshSpace: space, vertices: Float32Array.from(CUBE_V), indices: Uint32Array.from(CUBE_I), semanticLabel: '', lastChangedTime: 1 }]);
  const gp = frame.getPose;
  frame.getPose = (s, r) => (s === space ? { transform: pose } : gp(s, r));
  return { frame, refSpace, pose };
}
const blocked = (m, x, z) => !m.nav.passable(x, z, true);

test('a scene mesh follows a reference-space shift (no stale obstacle left on open floor)', () => {
  const { frame, refSpace, pose } = setup();
  const m = new RoomModel();
  m.ingest(frame, refSpace); m.rebuild({ x: 0, z: 0 });
  assert.ok(blocked(m, 1, 1) && !blocked(m, 2, 2));
  pose.matrix = mat(2, 2);                                  // Quest re-localises: same mesh, new pose
  for (let i = 0; i < 20; i++) m.ingest(frame, refSpace);
  m.rebuild({ x: 0, z: 0 });
  assert.ok(blocked(m, 2, 2), 'obstacle moved with the mesh');
  assert.ok(!blocked(m, 1, 1), 'old position is open floor again');
});

test('an unmoved mesh is not rebuilt by the poll', () => {
  const { frame, refSpace } = setup();
  const m = new RoomModel();
  m.ingest(frame, refSpace); m.rebuild({ x: 0, z: 0 });
  const rec = [...m.meshes.values()][0];
  for (let i = 0; i < 20; i++) m.ingest(frame, refSpace);
  assert.equal([...m.meshes.values()][0], rec);
  assert.equal(m.dirty, false);
  assert.ok(POSE_BUDGET > 0);
});
