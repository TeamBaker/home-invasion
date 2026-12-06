// Load a SAVE SCAN dump (scans/*.json, home-invasion-scan/1) through the real RoomModel
// ingest + rebuild path: planes AND meshes, exactly as the headset delivered them.
import { readFileSync } from 'node:fs';
import { RoomModel } from '../../js/roommodel.js';
import { fakeFrame } from '../../js/simroom.js';

export function model(path) {
  const d = JSON.parse(readFileSync(path, 'utf8'));
  const { frame, refSpace } = fakeFrame(d.planes.map((p) => ({ label: p.label, orientation: p.orientation, matrix: p.matrix, polygon: p.polygon })));
  const poses = new Map(), meshes = new Set();
  (d.meshes || []).forEach((m, i) => {
    if (!m.vertices || !m.indices) return;
    const space = { id: 'mesh-space-' + i };
    poses.set(space, { transform: { matrix: m.matrix } });
    meshes.add({ meshSpace: space, vertices: Float32Array.from(m.vertices), indices: Uint32Array.from(m.indices), semanticLabel: m.label, lastChangedTime: 1 });
  });
  frame.detectedMeshes = meshes;
  const getPose = frame.getPose;
  frame.getPose = (s, r) => poses.get(s) || getPose(s, r);
  const m = new RoomModel();
  m.ingest(frame, refSpace);
  m.rebuild({ x: 0, z: 0 });
  return m;
}
export const navOf = (m) => m.nav;
