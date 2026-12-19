// Room model: WebXR frame → plane/mesh records → classification → NavGrid.
// Pure JS (no three.js, no DOM) so the exact code that runs on the headset is
// exercised by `node --test test/`.
//
// Real WebXR API used (Plane Detection + Mesh Detection modules, Quest Browser):
//   frame.detectedPlanes : XRPlaneSet (Set-like) of XRPlane
//     plane.planeSpace      XRSpace — +Y of this space is the plane normal
//     plane.polygon         DOMPointReadOnly[] in planeSpace (y ≈ 0)
//     plane.orientation     'horizontal' | 'vertical' (may be undefined)
//     plane.semanticLabel   'floor' | 'wall' | 'ceiling' | 'table' | 'couch' | 'door frame' | ...
//     plane.lastChangedTime DOMHighResTimeStamp
//   frame.detectedMeshes : XRMeshSet of XRMesh {meshSpace, vertices, indices, semanticLabel, lastChangedTime}
//   frame.getPose(space, refSpace).transform.matrix : Float32Array(16), column-major
//
// Everything here lives in *room space* = the XR reference space.

import { NavGrid } from '#navgrid';

export const BAND_LO = 0.12;   // horizontal surfaces lower than this above the floor are stepped over (rugs)
export const BAND_HI = 1.6;    // vertical planes must reach below this to block
export const MESH_LO = 0.45;   // scene mesh counts as an obstacle only between knee...
export const MESH_HI = 1.8;    // ...and head height
export const CEILING_MIN = 2.0;
export const DOOR_LABELS = new Set(['door', 'door frame', 'doorway', 'opening']);
const PASSABLE_VERTICAL = new Set([...DOOR_LABELS, 'window', 'window frame', 'wall art']);
const FURNITURE_MESH_SKIP = new Set([...DOOR_LABELS, 'floor', 'ceiling', 'wall', 'window frame', 'window', 'wall art']);
export const DOOR_SIDE = 0.1;    // m of jamb/trim either side of a door frame that also counts as doorway
export const DOOR_TOP = 0.05;    // m above the frame top
export const REBUILD_INTERVAL = 0.5;   // s — at most this often while the scan keeps changing
export const POSE_BUDGET = 4;           // known planes whose pose is re-polled per frame (round-robin)

/**
 * Time-slice for the per-plane pose poll: slot `i` of `n` unchanged planes is due on frame `tick` iff
 * i ≡ tick (mod stride), stride = ceil(n / budget). Every plane is polled once per `stride` frames,
 * about `budget` per frame, never a burst; n <= budget polls everything each frame (small scans unchanged).
 */
export function poseDue(i, tick, n, budget = POSE_BUDGET) {
  if (!(n > budget)) return true;
  const stride = Math.ceil(n / budget);
  return i % stride === tick % stride;
}

// ───────────── frame access (guarded) ─────────────

/** Plane set from a frame. active=false means the plane module isn't available in this session. */
export function framePlanes(frame) {
  try {
    if ('detectedPlanes' in frame) {
      const set = frame.detectedPlanes;
      if (set && typeof set[Symbol.iterator] === 'function') return { active: true, set };
      return { active: false, set: null, why: 'frame.detectedPlanes is ' + set };
    }
    if (typeof frame.getPlaneDetectionResults === 'function') {   // non-standard spelling, just in case
      const set = frame.getPlaneDetectionResults();
      if (set && typeof set[Symbol.iterator] === 'function') return { active: true, set };
      return { active: false, set: null, why: 'getPlaneDetectionResults() returned ' + set };
    }
    return { active: false, set: null, why: 'no plane API on XRFrame' };
  } catch (e) {
    return { active: false, set: null, why: 'plane API threw: ' + (e && e.message) };
  }
}

export function frameMeshes(frame) {
  if ('detectedMeshes' in frame) {
    const set = frame.detectedMeshes;   // may throw — caller catches
    return set && typeof set[Symbol.iterator] === 'function' ? set : null;
  }
  if (typeof frame.getMeshDetectionResults === 'function') return frame.getMeshDetectionResults() || null;
  return null;
}

const planeLabel = (p) => String(p.semanticLabel ?? p.planeSemanticLabel ?? '').toLowerCase();
const planeSpace = (p) => p.planeSpace ?? (typeof p.orientation === 'object' ? p.orientation : null);

// ───────────── math helpers (column-major 4×4) ─────────────
export function xform(m, x, y, z) {
  return {
    x: m[0] * x + m[4] * y + m[8] * z + m[12],
    y: m[1] * x + m[5] * y + m[9] * z + m[13],
    z: m[2] * x + m[6] * y + m[10] * z + m[14],
  };
}

function polyArea(pts) {
  let s = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += (pts[j].x + pts[i].x) * (pts[j].z - pts[i].z);
  return Math.abs(s) / 2;
}

export function pointInPolyXZ(x, z, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.z > z) !== (b.z > z) && x < (b.x - a.x) * (z - a.z) / (b.z - a.z) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * Plane record from a local polygon + pose matrix. `pts` are room-space points.
 * Orientation: WebXR's string if given, else from the normal (planeSpace +Y):
 *   n.y > 0.7 → 'horizontal' (floor / tabletop), n.y < -0.7 → 'horizontal' + down-facing (ceiling), else 'vertical'.
 */
export function makePlaneRecord(orientation, label, polygon, matrix) {
  const m = Array.from(matrix);
  const ny = m[5];                         // y component of local +Y (the normal)
  const facing = ny > 0.7 ? 'up' : ny < -0.7 ? 'down' : 'side';
  if (orientation !== 'horizontal' && orientation !== 'vertical') orientation = facing === 'side' ? 'vertical' : 'horizontal';
  const poly = polygon.map((p) => ({ x: p.x, y: p.y || 0, z: p.z }));
  const pts = poly.map((p) => xform(m, p.x, p.y, p.z));
  return { orientation, facing, label: (label || '').toLowerCase(), polygon: poly, matrix: m, pts, y: m[13], kind: 'ignore' };
}

// ------------- doorways -------------
// Quest reports a door as a 'door frame' plane lying ON a full-rectangle wall plane:
// the wall polygon spans the opening. A doorway zone is the box around each door
// plane: its width (+DOOR_SIDE), floor..top (+DOOR_TOP), and +/- one door width
// across the wall (covers the other room's wall, the frame and the swung-open door).
// Everything inside it is cut out of walls, scene mesh, occluders and nav.
// Zone = list of half-spaces {x,y,z,d}: inside iff x*p.x + y*p.y + z*p.z <= d.
export function doorZones(recs, floorY = 0) {
  const zones = [];
  for (const r of recs) {
    if (!DOOR_LABELS.has(r.label) || r.facing !== 'side' || r.pts.length < 3) continue;
    if (Math.min(...r.pts.map((p) => p.y)) > floorY + BAND_HI) continue;   // floating above head height: not a way through
    let nx = r.matrix[4], nz = r.matrix[6];
    const nl = Math.hypot(nx, nz);
    if (nl < 1e-6) continue;
    nx /= nl; nz /= nl;
    const lx = -nz, lz = nx;                       // along the wall
    let a = Infinity, b = -Infinity, top = -Infinity, n0 = 0;
    for (const p of r.pts) {
      const l = p.x * lx + p.z * lz;
      a = Math.min(a, l); b = Math.max(b, l); top = Math.max(top, p.y); n0 += (p.x * nx + p.z * nz) / r.pts.length;
    }
    const depth = Math.max(0.5, b - a) + 0.1;
    zones.push([
      { x: lx, y: 0, z: lz, d: b + DOOR_SIDE },
      { x: -lx, y: 0, z: -lz, d: -(a - DOOR_SIDE) },
      { x: nx, y: 0, z: nz, d: n0 + depth },
      { x: -nx, y: 0, z: -nz, d: -(n0 - depth) },
      { x: 0, y: 1, z: 0, d: top + DOOR_TOP },
    ]);
  }
  return zones;
}

/** XZ footprint polygon of a door zone (its four vertical half-spaces), for the nav grid. */
export function doorFootprint(zone) {
  const [l, , n] = zone;                       // along-wall and across-wall half-spaces
  const a = -zone[1].d, b = l.d, n0 = -zone[3].d, n1 = n.d;
  const P = (s, t) => ({ x: l.x * s + n.x * t, y: 0, z: l.z * s + n.z * t });
  return [P(a, n0), P(b, n0), P(b, n1), P(a, n1)];
}

const hsVal = (h, p) => h.x * p.x + h.y * p.y + h.z * p.z - h.d;
export const inDoor = (p, zones) => zones.some((z) => z.every((h) => hsVal(h, p) <= 0));
/** XZ-only test (nav points carry no height; they are already inside the body band). */
export const inDoorXZ = (x, z, zones) => zones.some((zn) => zn.every((h) => h.y !== 0 || hsVal(h, { x, y: 0, z }) <= 0));

function clipPoly(poly, h) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    const vp = hsVal(h, p), vq = hsVal(h, q);
    if (vp <= 0) out.push(p);
    if ((vp < 0 && vq > 0) || (vp > 0 && vq < 0)) {
      const t = vp / (vp - vq);
      out.push({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t, z: p.z + (q.z - p.z) * t });
    }
  }
  return out;
}
function area3(poly) {
  let x = 0, y = 0, z = 0;
  for (let i = 1; i + 1 < poly.length; i++) {
    const a = poly[0], b = poly[i], c = poly[i + 1];
    const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z, vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
    x += uy * vz - uz * vy; y += uz * vx - ux * vz; z += ux * vy - uy * vx;
  }
  return Math.hypot(x, y, z) / 2;
}
const solid = (poly) => poly.length >= 3 && area3(poly) > 1e-4;

/** Room-space polygon minus every doorway zone, as convex-ish pieces. null = untouched. */
export function cutDoorways(pts, zones) {
  let pieces = [pts], cut = false;
  for (const zone of zones) {
    const next = [];
    for (const piece of pieces) {
      let inside = piece;
      for (const h of zone) { inside = clipPoly(inside, h); if (!solid(inside)) break; }
      if (!solid(inside)) { next.push(piece); continue; }
      cut = true;
      let rest = piece;
      for (const h of zone) {
        const outside = clipPoly(rest, { x: -h.x, y: -h.y, z: -h.z, d: -h.d });
        if (solid(outside)) next.push(outside);
        rest = clipPoly(rest, h);
        if (!solid(rest)) break;
      }
    }
    pieces = next;
  }
  return cut ? pieces : null;
}

/** Scene-mesh index buffer without triangles touching a doorway (floor-level ones kept so the beam still lands). null = untouched. */
// Same test as inDoor / inDoorXZ over zones flattened by flatZones (no per-point objects:
// these run over every vertex of Quest's 60k-triangle room mesh).
// Layout per zone: [n, minX, maxX, minZ, maxZ, (x,y,z,d) × n]. The XZ box is a padded,
// conservative pre-reject (points outside it fail a vertical half-space anyway); points
// inside it get the exact half-space test, so results match inDoor / inDoorXZ exactly.
const ZONE_HDR = 5;
function flatZones(zones) {
  let n = 0;
  for (const z of zones) n += ZONE_HDR + z.length * 4;
  const f = new Float64Array(n);
  let o = 0;
  for (const z of zones) {
    f[o] = z.length;
    let x0 = -Infinity, x1 = Infinity, z0 = -Infinity, z1 = Infinity;
    if (z.length === 5 && z[4].y !== 0) {   // doorZones shape: 4 vertical half-spaces + top
      const fp = doorFootprint(z);
      x0 = Infinity; x1 = -Infinity; z0 = Infinity; z1 = -Infinity;
      for (const p of fp) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z); }
      const pad = 1e-6 * (1 + Math.abs(x0) + Math.abs(x1) + Math.abs(z0) + Math.abs(z1));
      x0 -= pad; x1 += pad; z0 -= pad; z1 += pad;
    }
    f[o + 1] = x0; f[o + 2] = x1; f[o + 3] = z0; f[o + 4] = z1;
    o += ZONE_HDR;
    for (const h of z) { f[o++] = h.x; f[o++] = h.y; f[o++] = h.z; f[o++] = h.d; }
  }
  return f;
}
/** Could anything in this XZ box be inside a zone? (box padded for interpolation rounding) */
function boxNearZone(f, x0, x1, z0, z1) {
  if (!(x0 <= x1 && z0 <= z1)) return true;   // NaN corner: no box, let the exact test decide
  const p = 1e-9 * (1 + Math.abs(x0) + Math.abs(x1) + Math.abs(z0) + Math.abs(z1));
  if (!(p < Infinity)) return true;
  for (let o = 0, n = f.length; o < n; o += ZONE_HDR + (f[o] | 0) * 4) {
    if (x1 + p >= f[o + 1] && x0 - p <= f[o + 2] && z1 + p >= f[o + 3] && z0 - p <= f[o + 4]) return true;
  }
  return false;
}
function inFlat(f, x, y, z) {
  for (let o = 0, n = f.length; o < n;) {
    const end = o + ZONE_HDR + (f[o] | 0) * 4;
    if (x >= f[o + 1] && x <= f[o + 2] && z >= f[o + 3] && z <= f[o + 4]) {
      let inside = true;
      for (let k = o + ZONE_HDR; k < end; k += 4) if (!(f[k] * x + f[k + 1] * y + f[k + 2] * z - f[k + 3] <= 0)) { inside = false; break; }
      if (inside) return true;
    }
    o = end;
  }
  return false;
}
function inFlatXZ(f, x, z) {   // inDoorXZ: only the vertical half-spaces (h.y === 0) count
  for (let o = 0, n = f.length; o < n;) {
    const end = o + ZONE_HDR + (f[o] | 0) * 4;
    if (x >= f[o + 1] && x <= f[o + 2] && z >= f[o + 3] && z <= f[o + 4]) {
      let inside = true;
      for (let k = o + ZONE_HDR; k < end; k += 4) if (f[k + 1] === 0 && !(f[k] * x + f[k + 2] * z - f[k + 3] <= 0)) { inside = false; break; }
      if (inside) return true;
    }
    o = end;
  }
  return false;
}

export function meshIndicesOutsideDoors(vertices, indices, matrix, zones, floorY) {
  if (!zones.length || !vertices || !indices) return null;
  const f = flatZones(zones), W = roomVerts(vertices, matrix), minY = floorY + BAND_LO;
  const keep = new Uint32Array(indices.length);
  let n = 0;
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const ia = indices[t] * 3, ib = indices[t + 1] * 3, ic = indices[t + 2] * 3;
    const ax = W[ia], ay = W[ia + 1], az = W[ia + 2];
    const bx = W[ib], by = W[ib + 1], bz = W[ib + 2];
    const cx = W[ic], cy = W[ic + 1], cz = W[ic + 2];
    const door = Math.max(ay, by, cy) > minY
      && boxNearZone(f, Math.min(ax, bx, cx), Math.max(ax, bx, cx), Math.min(az, bz, cz), Math.max(az, bz, cz))
      && (inFlat(f, ax, ay, az) || inFlat(f, bx, by, bz) || inFlat(f, cx, cy, cz)
      || inFlat(f, (ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz) / 3));
    if (!door) { keep[n++] = indices[t]; keep[n++] = indices[t + 1]; keep[n++] = indices[t + 2]; }
  }
  return n === indices.length ? null : keep.slice(0, n);
}

/**
 * Classify plane records in place (rec.kind = floor | wall | solid | ignore).
 * Returns the nav-grid input plus counts.
 */
export function classifyPlanes(recs) {
  const horiz = recs.filter((r) => r.orientation === 'horizontal');
  const isCeil = (r) => r.label === 'ceiling' || (!r.label && r.facing === 'down');

  // Floor: labelled floor planes, else the lowest big up-facing horizontal plane near y=0.
  let floors = horiz.filter((r) => r.label === 'floor');
  if (floors.length) {
    // Multi-storey scans label every level's floor 'floor'. Keep only the level the player stands on:
    // the cluster nearest the local-floor origin (y = 0). Averaging storeys put floorY in mid-air.
    const f0 = floors.reduce((a, r) => (Math.abs(r.y) < Math.abs(a.y) ? r : a));
    floors = floors.filter((r) => Math.abs(r.y - f0.y) < 0.5);
  } else {
    const big = horiz.filter((r) => !isCeil(r) && !r.label && polyArea(r.pts) > 1).sort((a, b) => a.y - b.y);
    if (big.length && big[0].y < 0.3) floors = big.filter((r) => Math.abs(r.y - big[0].y) < 0.12);
  }
  const floorY = floors.length ? floors.reduce((s, r) => s + r.y, 0) / floors.length : 0;

  const zones = doorZones(recs, floorY);
  const walls = [], solids = [];
  for (const r of recs) {
    r.pieces = null;
    if (floors.includes(r)) r.kind = 'floor';
    else if (r.orientation === 'horizontal') {
      const h = r.y - floorY;
      r.kind = !isCeil(r) && r.label !== 'floor' && h > BAND_LO && h < CEILING_MIN ? 'solid' : 'ignore';
    } else {
      let lo = Infinity, hi = -Infinity;
      for (const p of r.pts) { lo = Math.min(lo, p.y); hi = Math.max(hi, p.y); }
      r.kind = !PASSABLE_VERTICAL.has(r.label) && lo < floorY + BAND_HI && hi > floorY + BAND_LO ? 'wall' : 'ignore';
    }
    if (r.kind === 'solid') solids.push({ pts: r.pts });
    // Per-edge height filter. The plane itself already reaches into the blocking band,
    // so any edge that comes down below head height (bottom edges at the floor, jambs)
    // bounds that surface and blocks; edges entirely overhead (lintels, top edges) do not.
    // Doorways are cut out of the wall first (r.pieces, also used for occluders).
    if (r.kind === 'wall') r.pieces = cutDoorways(r.pts, zones);
    if (r.kind === 'wall') for (const q of r.pieces || [r.pts]) for (let i = 0, j = q.length - 1; i < q.length; j = i++) {
      const eLo = Math.min(q[j].y, q[i].y);
      if (eLo < floorY + BAND_HI) walls.push([q[j].x, q[j].z, q[i].x, q[i].z]);
    }
  }
  const count = (k) => recs.filter((r) => r.kind === k).length;
  return {
    floorY,
    floors: floors.map((r) => ({ pts: r.pts, y: r.y })),
    walls, solids, doorZones: zones,
    counts: { total: recs.length, floor: count('floor'), wall: count('wall'), furniture: count('solid'), ignored: count('ignore') },
  };
}

// Mesh → nav obstacle points. Sampling Quest's room mesh (3 × 50-67k triangles) is the
// expensive part, and its knee..head band moves with floorY, which jitters by fractions
// of a mm whenever Quest re-stamps the floor plane. So each mesh is sampled ONCE into a
// band padded by MESH_PAD (samples kept per triangle with the triangle's y range), and a
// floorY inside the pad is served by filtering that cache — bit-identical to sampling
// at that floorY directly (same triangles, same samples, same order, same cap).
export const MESH_PAD = 0.25;

// Room-space copy of a mesh's vertices — exactly xform() per vertex, done once instead of
// once per triangle corner. Scratch buffer reused across calls.
let _verts = new Float64Array(0), _seen = new Uint8Array(0);
const _scratch = { rep: new Uint8Array(8192), box: new Float64Array(8192), tri: new Float64Array(4096), triI: new Int32Array(4096), pts: new Float64Array(16384) };
function roomVerts(v, e) {
  if (_verts.length < v.length) _verts = new Float64Array(v.length);
  const W = _verts;
  for (let i = 0; i + 2 < v.length; i += 3) {
    const x = v[i], y = v[i + 1], z = v[i + 2];
    W[i] = e[0] * x + e[4] * y + e[8] * z + e[12];
    W[i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    W[i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
  }
  return W;
}
const SAMPLE_CAP = 400000;   // numbers (x,z pairs) per mesh, as before

// Barycentric weights of the n-subdivision sample lattice: for i in 0..n, j in 0..n-i:
// u = i/n, w = j/n, k = 1-u-w (computed exactly as the sampling loop always did).
// corner = which triangle vertex the sample IS (0 a, 1 b, 2 c), -1 for the rest.
const _bary = [];
function baryTable(n) {
  let B = _bary[n];
  if (B) return B;
  const kuw = [], corner = [];
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n - i; j++) {
    const u = i / n, w = j / n, k = 1 - u - w;
    kuw.push(k, u, w);
    corner.push(j === 0 ? (i === 0 ? 0 : i === n ? 1 : -1) : (i === 0 && j === n ? 2 : -1));
  }
  B = _bary[n] = { kuw: Float64Array.from(kuw), corner: Int8Array.from(corner), count: corner.length };
  return B;
}

/** Samples (x,y,z) of every triangle that can touch the knee..head band for floors within MESH_PAD of floorY. */
export function sampleMeshBand(m, floorY, cell) {
  const v = m.vertices, idx = m.indices, e = m.matrix;
  const lo = floorY + MESH_LO - MESH_PAD, hi = floorY + MESH_HI + MESH_PAD;
  const band = { lo, hi, cell, tri: new Float64Array(0), triI: new Int32Array(0), triN: 0, pts: new Float64Array(0), ptsN: 0, rep: new Uint8Array(0), box: new Float64Array(0) };
  if (!v || !idx) return band;
  const W = roomVerts(v, e);
  // A triangle's corner samples are exactly its vertices (k/u/w are 1 and 0s), so a
  // vertex shared by several triangles yields the same point several times. Repeats are
  // flagged (still counted toward the cap) and not handed to the nav grid twice.
  const nv = (v.length / 3) | 0;
  if (_seen.length < nv) _seen = new Uint8Array(nv); else _seen.fill(0, 0, nv);
  const seen = _seen;
  // Scratch buffers shared across calls (grown, never shrunk); the band keeps exact-size copies.
  let { rep, box, tri, triI, pts } = _scratch, sn = 0, tn = 0, pn = 0;   // sn = sample count (pn / 3)
  const step = cell * 0.7;
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const ia = idx[t] * 3, ib = idx[t + 1] * 3, ic = idx[t + 2] * 3;
    const a0 = W[ia], a1 = W[ia + 1], a2 = W[ia + 2];
    const b0 = W[ib], b1 = W[ib + 1], b2 = W[ib + 2];
    const c0 = W[ic], c1 = W[ic + 1], c2 = W[ic + 2];
    const ymax = Math.max(a1, b1, c1), ymin = Math.min(a1, b1, c1);
    if (ymax < lo || ymin > hi) continue;
    // n = ceil(max edge / step) with Math.hypot, as before. sqrt(x²+y²+z²) is within a couple
    // of ulps of hypot and ~20× cheaper, so it decides unless len/step sits next to an integer.
    const ex = a0 - b0, ey = a1 - b1, ez = a2 - b2, fx = a0 - c0, fy = a1 - c1, fz = a2 - c2;
    let q = Math.max(Math.sqrt(ex * ex + ey * ey + ez * ez), Math.sqrt(fx * fx + fy * fy + fz * fz)) / step;
    if (!(Math.abs(q - Math.round(q)) > 1e-9 * (1 + q))) q = Math.max(Math.hypot(ex, ey, ez), Math.hypot(fx, fy, fz)) / step;
    const n = Math.min(40, Math.max(1, Math.ceil(q)));
    if (tn + 2 > tri.length) {
      const g = new Float64Array(tri.length * 2); g.set(tri); tri = _scratch.tri = g;
      const gi = new Int32Array(triI.length * 2); gi.set(triI); triI = _scratch.triI = gi;
    }
    const start = pn;
    const B = baryTable(n), BC = B.corner;   // (k, u, w) per sample, same order as the i/j loops
    if (pn + B.count * 3 > pts.length) { const g = new Float64Array(Math.max(pts.length * 2, pn + B.count * 3)); g.set(pts); pts = _scratch.pts = g; }
    if (sn + B.count > rep.length) { const g = new Uint8Array(Math.max(rep.length * 2, sn + B.count)); g.set(rep); rep = _scratch.rep = g; }
    for (let q = 0, o = 0; q < B.count; q++, o += 3) {
      const k = B.kuw[o], u = B.kuw[o + 1], w = B.kuw[o + 2];
      const y = a1 * k + b1 * u + c1 * w;
      if (y < lo || y > hi) continue;
      const cq = BC[q];
      if (cq >= 0) { const vi = idx[t + cq]; if (seen[vi]) rep[sn] = 1; else seen[vi] = 1; }
      sn++;
      pts[pn++] = a0 * k + b0 * u + c0 * w; pts[pn++] = y; pts[pn++] = a2 * k + b2 * u + c2 * w;
    }
    if (tn * 2 + 4 > box.length) { const g = new Float64Array(box.length * 2); g.set(box); box = _scratch.box = g; }
    box[tn * 2] = Math.min(a0, b0, c0); box[tn * 2 + 1] = Math.max(a0, b0, c0);
    box[tn * 2 + 2] = Math.min(a2, b2, c2); box[tn * 2 + 3] = Math.max(a2, b2, c2);
    triI[tn] = start; triI[tn + 1] = pn;
    tri[tn++] = ymin; tri[tn++] = ymax;
  }
  band.tri = tri.slice(0, tn); band.triI = triI.slice(0, tn); band.triN = tn; band.pts = pts.slice(0, pn); band.ptsN = pn;
  band.rep = rep.slice(0, sn); band.box = box.slice(0, tn * 2);
  rep.fill(0, 0, sn);   // scratch rep flags are sparse writes: clear for the next call
  return band;
}

/** Does this band cache cover the knee..head band of floorY? */
export const bandCovers = (band, floorY, cell) => !!band && band.cell === cell
  && floorY + MESH_LO >= band.lo && floorY + MESH_HI <= band.hi;

// Fast path: samples bucketed by y into 0.1 mm bins (bin index is monotonic in y), so the
// knee..head band of any floorY is one contiguous run of whole bins plus per-sample checks
// in the two edge bins — no walk over the whole cache. A sample lies inside its triangle's
// y range, so "y in band" implies "triangle overlaps band"; rounding-edge samples (flat
// triangles whose interpolated y lands an ulp outside, NaN) are kept aside and tested
// exactly like the original loop.
const BIN_K = 1e4;
function binOf(band, y) {
  const b = Math.floor((y - band.lo) * BIN_K);
  return b < 0 ? 0 : b >= band.nb ? band.nb - 1 : b;
}
function bandSort(band) {
  const { tri, triI, triN, pts, ptsN } = band, ns = ptsN / 3;
  const normal = new Int32Array(ns), exc = [];
  let nn = 0;
  for (let t = 0; t < triN; t += 2) {
    const ymin = tri[t], ymax = tri[t + 1];
    for (let p = triI[t], end = triI[t + 1], si = (p / 3) | 0; p < end; p += 3, si++) {
      const y = pts[p + 1];
      if (ymin <= y && y <= ymax) normal[nn++] = si; else exc.push(si, t);
    }
  }
  const nb = band.nb = Math.max(1, Math.ceil((band.hi - band.lo) * BIN_K) + 2);
  const start = new Int32Array(nb + 1), bin = new Int32Array(nn);
  for (let i = 0; i < nn; i++) { const b = binOf(band, pts[normal[i] * 3 + 1]); bin[i] = b; start[b + 1]++; }
  for (let b = 0; b < nb; b++) start[b + 1] += start[b];
  const fill = start.slice(0, nb), ord = new Int32Array(nn);
  for (let i = 0; i < nn; i++) ord[fill[bin[i]]++] = normal[i];
  band.sorted = { ord, start, exc: Int32Array.from(exc), emitSig: null };
}

function bandDoors(band, zones) {
  const sig = zones.length ? JSON.stringify(zones) : '';
  if (band.doorSig === sig) return;
  band.doorSig = sig;
  band.door = null;
  if (zones.length) {
    const f = flatZones(zones), d = band.door = new Uint8Array(band.ptsN / 3), pts = band.pts, box = band.box, triI = band.triI;
    for (let t = 0; t < band.triN; t += 2) {
      if (!boxNearZone(f, box[t * 2], box[t * 2 + 1], box[t * 2 + 2], box[t * 2 + 3])) continue;   // all samples outside every doorway
      for (let p = triI[t], end = triI[t + 1], si = (p / 3) | 0; p < end; p += 3, si++) d[si] = inFlatXZ(f, pts[p], pts[p + 2]) ? 1 : 0;
    }
  }
}

function bandPointsSorted(band, floorY, zones) {
  if (!band.sorted) bandSort(band);
  bandDoors(band, zones);
  const S = band.sorted, door = band.door, rep = band.rep, pts = band.pts, tri = band.tri, nb = band.nb;
  if (S.emitSig !== band.doorSig) {        // samples the nav grid gets, same bin order
    const { ord, start } = S, es = new Int32Array(nb + 1), eo = new Int32Array(ord.length), exz = new Float32Array(ord.length * 2);
    let k = 0;
    for (let b = 0; b < nb; b++) {
      es[b] = k;
      for (let i = start[b]; i < start[b + 1]; i++) {
        const s = ord[i];
        if (rep[s] || (door && door[s])) continue;
        eo[k] = s; exz[k * 2] = pts[s * 3]; exz[k * 2 + 1] = pts[s * 3 + 2]; k++;
      }
    }
    es[nb] = k;
    S.es = es; S.eo = eo; S.exz = exz; S.emitSig = band.doorSig;
  }
  const lo = floorY + MESH_LO, hi = floorY + MESH_HI;
  const bl = binOf(band, lo), bh = binOf(band, hi);
  // count toward the cap (all samples in band, repeats and doorways included)
  let count = bh > bl + 1 ? S.start[bh] - S.start[bl + 1] : 0;
  for (const b of bl === bh ? [bl] : [bl, bh]) for (let i = S.start[b]; i < S.start[b + 1]; i++) {
    const y = pts[S.ord[i] * 3 + 1];
    if (!(y < lo || y > hi)) count++;
  }
  let extra = null;
  for (let i = 0; i < S.exc.length; i += 2) {
    const s = S.exc[i], t = S.exc[i + 1], y = pts[s * 3 + 1];
    if (tri[t + 1] < lo || tri[t] > hi || y < lo || y > hi) continue;
    count++;
    if (rep[s] || (door && door[s])) continue;
    (extra ||= []).push(pts[s * 3], pts[s * 3 + 2]);
  }
  if (count * 2 > SAMPLE_CAP) return null;   // the per-mesh cap would cut in: caller takes the ordered path
  for (const b of bl === bh ? [bl] : [bl, bh]) for (let i = S.es[b]; i < S.es[b + 1]; i++) {
    const s = S.eo[i], y = pts[s * 3 + 1];
    if (!(y < lo || y > hi)) (extra ||= []).push(pts[s * 3], pts[s * 3 + 2]);
  }
  const run = bh > bl + 1 ? S.exz.subarray(S.es[bl + 1] * 2, S.es[bh] * 2) : S.exz.subarray(0, 0);
  if (!extra) return run;
  const out = new Float32Array(run.length + extra.length);
  out.set(run); out.set(extra, run.length);
  return out;
}

/**
 * XZ of the cached samples between knee and head height above floorY, minus doorways,
 * as the Float32 the nav grid takes — the same point set as filtering
 * sampleMesh(m, floorY, cell) (order may differ; the grid is order-independent).
 */
export function bandPoints(band, floorY, zones) {
  return bandPointsSorted(band, floorY, zones) || bandPointsOrdered(band, floorY, zones, Float32Array);
}

/** Original triangle-order walk (exact incl. the per-mesh cap). */
function bandPointsOrdered(band, floorY, zones, Out) {
  const lo = floorY + MESH_LO, hi = floorY + MESH_HI;
  const { tri, triI, triN, pts } = band;
  bandDoors(band, zones);   // doorway verdict per sample, cached until the doorways change
  const door = band.door, rep = band.rep;
  let out = new Out(Math.min(band.ptsN / 3 * 2, SAMPLE_CAP + 82 * 41)), on = 0, taken = 0;
  for (let t = 0; t < triN && taken < SAMPLE_CAP; t += 2) {
    if (tri[t + 1] < lo || tri[t] > hi) continue;
    for (let p = triI[t], end = triI[t + 1]; p < end; p += 3) {
      const y = pts[p + 1];
      if (y < lo || y > hi) continue;
      taken += 2;
      const s = (p / 3) | 0;
      if (rep[s] || (door && door[s])) continue;
      const x = pts[p], z = pts[p + 2];
      if (on + 2 > out.length) { const g = new Out(out.length * 2 + 2); g.set(out); out = g; }
      out[on++] = x; out[on++] = z;
    }
  }
  return on === out.length ? out : out.slice(0, on);
}

/** Sample mesh triangles at ~cell spacing; keep XZ of points between knee and head height. */
export function sampleMesh(m, floorY, cell) {
  const band = sampleMeshBand(m, floorY, cell);
  band.rep = new Uint8Array(band.ptsN / 3);   // the plain list keeps repeated vertices
  return Array.from(bandPointsOrdered(band, floorY, [], Float64Array));
}

// Quest re-stamps lastChangedTime on planes/meshes whose data did not change. Rebuilding
// for those (new record → re-sample, re-triangulate, re-upload occluders) was the periodic
// hitch; a re-stamp with bit-identical data now just updates the stamp.
function samePlane(rec, orientation, label, polygon, m) {
  if (rec.srcOrientation !== orientation || rec.label !== label || rec.polygon.length !== polygon.length) return false;
  for (let i = 0; i < 16; i++) if (rec.matrix[i] !== m[i]) return false;
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i], q = rec.polygon[i];
    if (q.x !== p.x || q.y !== (p.y || 0) || q.z !== p.z) return false;
  }
  return true;
}
function sameArray(a, b) {
  if (!a || !b) return a === b;
  if (a.length !== b.length || a.constructor !== b.constructor) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !(a[i] !== a[i] && b[i] !== b[i])) return false;
  return true;
}
// Compared against copies taken when the record was made, so a buffer the runtime
// rewrote in place is still caught.
function sameMesh(rec, mesh, label, m) {
  if (rec.label !== label || !rec.vCopy || !rec.iCopy) return false;
  for (let i = 0; i < 16; i++) if (rec.matrix[i] !== m[i]) return false;
  return sameArray(rec.vCopy, mesh.vertices) && sameArray(rec.iCopy, mesh.indices);
}

const moved = (a, m) => Math.abs(a[12] - m[12]) + Math.abs(a[13] - m[13]) + Math.abs(a[14] - m[14]) > 0.02
  || Math.abs(a[0] - m[0]) + Math.abs(a[2] - m[2]) + Math.abs(a[8] - m[8]) + Math.abs(a[10] - m[10]) > 0.01;   // yaw ~0.3°+

// Records whose key left `set`, removed from `map` and returned (null if none). Map.forEach with a
// module-level callback: `for (const [k, v] of map)` allocates per element, every XR frame.
let _gSet = null, _gMap = null, _gOut = null;
function _gone(rec, key) { if (!_gSet.has(key)) { (_gOut ||= []).push(rec); _gMap.delete(key); } }
function takeGone(map, set) {
  _gSet = set; _gMap = map; _gOut = null;
  map.forEach(_gone);
  const out = _gOut;
  _gSet = _gMap = _gOut = null;
  return out;
}

// ───────────── the model ─────────────
export class RoomModel {
  /** hooks: { planeAdded(rec), planeRemoved(rec) } — for visualization. */
  constructor(hooks = {}) {
    this.hooks = hooks;
    // Body radius 0.12 m on a 0.10 m grid: the grid inflates by whole cells, so the old
    // 0.18 m on 0.15 m cells kept his centre 0.23-0.38 m off anything scanned — he caught on
    // gaps his slim body visibly fits (and the house split into islands he could not leave).
    // Now 0.15-0.25 m: about his torso half-width plus a hand.
    this.nav = new NavGrid({ cell: 0.10, radius: 0.12 });
    this.planes = new Map();   // XRPlane → record
    this.meshes = new Map();   // XRMesh → record
    this.reset();
  }

  reset() {
    for (const r of this.planes.values()) this.hooks.planeRemoved?.(r);
    this.planes.clear();
    this.meshes.clear();
    this.nav.ok = false;
    this.floorY = 0;
    this.floors = [];
    this.doorZones = [];
    this.dirty = false;
    this.sinceBuild = REBUILD_INTERVAL;    // first scan builds immediately
    this.counts = { total: 0, floor: 0, wall: 0, furniture: 0, ignored: 0 };
    // Diagnostics — straight from frame data, never inferred.
    this.diag = {
      framesRead: 0,
      planeModuleActive: false,
      planeWhy: 'no XR frame yet',
      planesInFrame: 0,          // size of the XRPlaneSet on the last frame
      meshModuleActive: false,
      meshDisabled: false,       // set if the mesh API errored → planes only
      meshError: '',
      meshesInFrame: 0,
      poseMisses: 0,             // planes whose getPose() returned null on the last frame
      builds: 0,
    };
  }

  get hasData() { return this.planes.size > 0 || this.meshes.size > 0; }
  /** The only condition under which the UI may claim it knows the room. */
  get knowsRoom() { return this.diag.planeModuleActive && this.planes.size > 0; }

  /** Ingest one XRFrame. Call every XR frame. */
  ingest(frame, refSpace) {
    const d = this.diag;
    d.framesRead++;

    const { active, set, why } = framePlanes(frame);
    d.planeModuleActive = active;
    d.planeWhy = active ? '' : why;
    d.planesInFrame = set ? set.size ?? [...set].length : 0;
    d.poseMisses = 0;
    if (set) {
      // Planes that left the set. If the runtime re-issued one as a new XRPlane with
      // bit-identical data this frame, its record is carried over (see below); the rest
      // are dropped after the scan, exactly as before.
      let gone = takeGone(this.planes, set);
      let slot = 0;
      for (const plane of set) {
        // Known plane, polygon unchanged: its pose is re-polled on a budgeted round-robin, not every
        // frame (each getPose allocates an XRPose + transform + matrix: steady garbage → GC stutter).
        const known = this.planes.get(plane);
        if (known && known.changed === plane.lastChangedTime && !poseDue(slot++, d.framesRead, d.planesInFrame, POSE_BUDGET)) continue;
        const space = planeSpace(plane);
        const pose = space && frame.getPose(space, refSpace);
        if (!pose) { d.poseMisses++; continue; }
        const m = pose.transform.matrix;
        let rec = this.planes.get(plane);
        if (!rec || rec.changed !== plane.lastChangedTime || moved(rec.matrix, m)) {
          const orientation = typeof plane.orientation === 'string' ? plane.orientation : undefined;
          const label = planeLabel(plane);
          if (rec && samePlane(rec, orientation, label, plane.polygon, m)) { rec.changed = plane.lastChangedTime; continue; }
          if (!rec && gone) {
            const i = gone.findIndex((g) => samePlane(g, orientation, label, plane.polygon, m));
            if (i >= 0) { const g = gone.splice(i, 1)[0]; g.changed = plane.lastChangedTime; this.planes.set(plane, g); continue; }
          }
          if (rec) this.hooks.planeRemoved?.(rec);
          rec = makePlaneRecord(orientation, label, plane.polygon, m);
          rec.srcOrientation = orientation;
          rec.changed = plane.lastChangedTime;
          this.planes.set(plane, rec);
          this.hooks.planeAdded?.(rec);
          this.dirty = true;
        }
      }
      if (gone) for (const rec of gone) { this.hooks.planeRemoved?.(rec); this.dirty = true; }
    }

    if (!d.meshDisabled) {
      try {
        const meshes = frameMeshes(frame);
        d.meshModuleActive = !!meshes;
        d.meshesInFrame = meshes ? meshes.size ?? [...meshes].length : 0;
        if (meshes) {
          let gone = takeGone(this.meshes, meshes);   // as for planes: identical re-issued meshes keep their record (and caches)
          let mslot = 0;
          for (const mesh of meshes) {
            const rec = this.meshes.get(mesh);
            if (rec && rec.changed === mesh.lastChangedTime) {
              // Same budgeted pose poll as planes: when Quest re-localises, every pose in the reference space
              // moves. A mesh frozen at its first pose drifts off the planes (red nav tiles on open floor).
              if (!poseDue(mslot++, d.framesRead, d.meshesInFrame, POSE_BUDGET)) continue;
              const p = frame.getPose(mesh.meshSpace, refSpace);
              if (!p || !moved(rec.matrix, p.transform.matrix)) continue;   // moved: falls through, new record
            }
            const pose = frame.getPose(mesh.meshSpace, refSpace);
            if (!pose) continue;
            const label = String(mesh.semanticLabel || '').toLowerCase();
            if (rec && sameMesh(rec, mesh, label, pose.transform.matrix)) { rec.changed = mesh.lastChangedTime; continue; }
            if (!rec && gone) {
              const i = gone.findIndex((g) => sameMesh(g, mesh, label, pose.transform.matrix));
              if (i >= 0) { const g = gone.splice(i, 1)[0]; g.changed = mesh.lastChangedTime; this.meshes.set(mesh, g); continue; }
            }
            this.meshes.set(mesh, {
              changed: mesh.lastChangedTime,
              label,
              matrix: Array.from(pose.transform.matrix),
              vertices: mesh.vertices,
              indices: mesh.indices,
              vCopy: mesh.vertices && mesh.vertices.slice ? mesh.vertices.slice() : null,   // for sameMesh
              iCopy: mesh.indices && mesh.indices.slice ? mesh.indices.slice() : null,
              band: null,     // sampleMeshBand cache
              points: null,   // bandPoints for (navFloorY, navDoors)
            });
            this.dirty = true;
          }
          if (gone && gone.length) this.dirty = true;
        }
      } catch (e) {
        // Mesh API misbehaved at runtime → drop meshes, carry on with planes alone.
        d.meshDisabled = true;
        d.meshModuleActive = false;
        d.meshError = String(e && e.message || e);
        if (this.meshes.size) { this.meshes.clear(); this.dirty = true; }
      }
    }
  }

  /** Call every frame. Rebuilds the nav grid (throttled) when the scan changed. */
  update(dt, player) {
    this.sinceBuild += dt;
    if (this.dirty && this.sinceBuild >= REBUILD_INTERVAL) this.rebuild(player);
  }

  rebuild(player = { x: 0, z: 0 }) {
    this.dirty = false;
    this.sinceBuild = 0;
    this.diag.builds++;
    const recs = [...this.planes.values()];
    const c = classifyPlanes(recs);
    this.floorY = c.floorY;
    this.floors = c.floors;
    this.counts = c.counts;
    this.doorZones = c.doorZones;

    // Mesh obstacle points: sampled once per mesh version, re-filtered only when floorY or
    // the doorways change, concatenated into one Float32Array (no per-point garbage).
    const doors = JSON.stringify(c.doorZones), cell = this.nav.cell;
    let total = 0;
    const use = this._meshPts || (this._meshPts = []);
    use.length = 0;
    for (const m of this.meshes.values()) {
      if (FURNITURE_MESH_SKIP.has(m.label)) continue;
      if (!m.points || m.navFloorY !== c.floorY || m.navDoors !== doors) {
        if (!bandCovers(m.band, c.floorY, cell)) m.band = sampleMeshBand(m, c.floorY, cell);
        m.points = bandPoints(m.band, c.floorY, c.doorZones);
        m.navFloorY = c.floorY; m.navDoors = doors;
      }
      if (m.points.length) { use.push(m.points); total += m.points.length; }
    }
    let pts = null;
    if (total) {
      pts = new Float32Array(total);
      for (let i = 0, o = 0; i < use.length; o += use[i].length, i++) pts.set(use[i], o);
    }
    use.length = 0;
    this.nav.build({ floors: c.floors, walls: c.walls, solids: c.solids, points: pts,
      open: c.doorZones.map((z) => ({ pts: doorFootprint(z) })) }, player);
    this.hooks.rebuilt?.(recs);
  }

  floorAt(x, z) {
    for (const f of this.floors) if (pointInPolyXZ(x, z, f.pts)) return f.y;
    return this.floorY;
  }
}
