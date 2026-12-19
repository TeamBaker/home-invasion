// Regression: the monster got stuck on scanned furniture, ended up behind objects and kept
// walking into them (user report, v=shadow63). Proven causes, all fixed in navgrid.js:
//   1. 0.18 m radius on 0.15 m cells inflated by whole cells → his centre stayed 0.23-0.38 m off
//      anything scanned; the user's real scan split into islands he could not leave.
//   2. Player on an island he cannot reach → 'blocked' → beeline at the player → ground into
//      the furniture in between (55% of chase frames on the real scan).
//   3. lineFree sampled every half cell and missed clipped cell corners → waypoints he could not
//      walk to → corner grinding. 'direct' skipped the last 0.22 m unchecked → walked into a
//      scanned object sitting right in front of you.
//   4. Stand-in target / escape cell picked without line of sight → the far side of the object.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { NavGrid } from '../js/navgrid.js';
import { RoomModel } from '../js/roommodel.js';
import { fakeFrame, horizPlane, vertPlane } from '../js/simroom.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/real-house-nav.json', import.meta.url), 'utf8'));
const navInput = () => ({ ...fx, points: Float32Array.from(fx.points) });
const shipped = () => { const n = new RoomModel().nav; return new NavGrid({ cell: n.cell, radius: n.radius }); };
const inPoly = (x, z, pts) => {
  let r = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.z > z) !== (b.z > z) && x < (b.x - a.x) * (z - a.z) / (b.z - a.z) + a.x) r = !r;
  }
  return r;
};
const realNav = () => { const g = shipped(); g.build(navInput(), { x: 0, z: 0 }); return g; };

function components(g) {
  const lab = new Int32Array(g.block.length).fill(-1), sizes = [];
  for (let s = 0; s < lab.length; s++) {
    if (g.block[s] || lab[s] >= 0) continue;
    let n = 0; const st = [s]; lab[s] = sizes.length;
    while (st.length) {
      const k = st.pop(); n++;
      const x = k % g.w, z = (k - x) / g.w;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = x + dx, zz = z + dz;
        if (xx < 0 || zz < 0 || xx >= g.w || zz >= g.h) continue;
        const q = zz * g.w + xx;
        if (!g.block[q] && lab[q] < 0) { lab[q] = sizes.length; st.push(q); }
      }
    }
    sizes.push(n);
  }
  return sizes.sort((a, b) => b - a);
}

// The game's updateMonster() movement, headless. Player hops to a random standable spot
// (any floor cell not inside a scanned obstacle) every 4 s.
function chase(g, { seeds = 12, secs = 40, rebuildWith = null } = {}) {
  const R = { frames: 0, blocked: 0, grindMax: 0, inRaw: 0, catches: 0 };
  const dt = 1 / 72, speed = 0.9, out = {};
  let stand = [];
  const standable = () => { stand = []; for (let k = 0; k < g.raw.length; k++) if (g.raw[k] === 0) stand.push(k); };
  standable();
  for (let s = 1; s <= seeds; s++) {
    let rs = s * 7919;
    const rnd = () => ((rs = (rs * 16807) % 2147483647) / 2147483647);
    let pk = stand[Math.floor(rnd() * stand.length)], px = g.centerX(pk), pz = g.centerZ(pk);
    g.setTarget(px, pz);
    const sp = g.pickSpawn(px, pz, 1, 0, 6);
    let mx = sp.x, mz = sp.z, grind = 0, stuck = 0;
    for (let f = 0; f < secs * 72; f++) {
      if (rebuildWith && f && f % 720 === 0) { g.build((f / 720) % 2 ? rebuildWith[1] : rebuildWith[0], { x: px, z: pz }); standable(); }
      if (f % 288 === 0) { pk = stand[Math.floor(rnd() * stand.length)]; px = g.centerX(pk); pz = g.centerZ(pk); }
      const dist = Math.hypot(px - mx, pz - mz);
      const respawn = () => { g.setTarget(px, pz); const p = g.pickSpawn(px, pz, 1, 0, 6); if (p) { mx = p.x; mz = p.z; } grind = stuck = 0; };
      if (dist < 0.5 && g.lineFree(mx, mz, px, pz, true, g.cell)) { R.catches++; respawn(); continue; }
      if (stuck > 6) respawn();
      g.setTarget(px, pz);
      const wp = g.steer(mx, mz, px, pz, out);
      R.frames++;
      if (wp.mode === 'blocked') R.blocked++;
      let sx = wp.x - mx, sz = wp.z - mz;
      const sl = Math.hypot(sx, sz);
      let moved = 0;
      if (sl > 1e-4) {
        sx /= sl; sz /= sl;
        const step = Math.min(speed * dt, wp.mode === 'direct' ? dist : sl + speed * dt);
        const lunge = dist < 1.0 && g.lineFree(mx, mz, px, pz, true, g.cell);
        const [nx, nz] = wp.mode === 'escape' ? [mx + sx * step, mz + sz * step] : g.move(mx, mz, sx * step, sz * step, lunge);
        moved = Math.hypot(nx - mx, nz - mz); mx = nx; mz = nz;
      }
      if (!g.passable(mx, mz, true)) R.inRaw++;
      // grinding = he wants to move and collision eats the step
      grind = sl > 1e-4 && moved < speed * dt * 0.25 ? grind + dt : 0;
      R.grindMax = Math.max(R.grindMax, grind);
      stuck = (g.targetMapped && (wp.mode === 'blocked' || moved < speed * dt * 0.25)) ? stuck + dt : Math.max(0, stuck - dt * 2);
    }
  }
  return R;
}

test('hit box: body radius below 0.18 m, and he fits gaps his slim body visibly fits', () => {
  const n = new RoomModel().nav;
  assert.ok(n.radius < 0.18, `radius ${n.radius}`);
  // His torso is ~0.22 m wide. Old 0.18 m radius on the 0.15 m grid: no way through 0.40 m.
  // A wall along z=0 with a 0.40 m opening at x -0.2..0.2.
  const gap = (g) => {
    g.build({
      floors: [{ pts: [{ x: -3, z: -3 }, { x: 3, z: -3 }, { x: 3, z: 3 }, { x: -3, z: 3 }] }],
      walls: [[-3, 0, -0.2, 0], [0.2, 0, 3, 0]],
      solids: [], open: [], points: null,
    }, { x: 0, z: -1 });
    return g;
  };
  const now = gap(shipped()), old = gap(new NavGrid({ cell: 0.15, radius: 0.18 }));
  now.setTarget(0, -1.5); old.setTarget(0, -1.5);
  assert.ok(Number.isFinite(now.pathLength(0, 1.5)), 'fits through a 0.40 m opening');
  assert.equal(old.pathLength(0, 1.5), Infinity, 'old hit box could not (the bug)');
  // Effective clearance from a scanned surface: at most ~0.25 m (old grid: up to 0.375 m).
  for (const off of [0.26, 0.3]) assert.equal(now.passable(-1, off), true, `free ${off} m off the wall`);
});

test('real scan: the house is one walkable area (old hit box split it into islands)', () => {
  const now = components(realNav());
  const oldG = new NavGrid({ cell: 0.15, radius: 0.18 }); oldG.build(navInput(), { x: 0, z: 0 });
  const old = components(oldG);
  const share = (c) => c[0] / c.reduce((a, b) => a + b, 0);
  assert.ok(share(old) < 0.6, `old: largest island ${(share(old) * 100).toFixed(0)}% (the bug)`);
  assert.ok(share(now) > 0.85, `now: largest area ${(share(now) * 100).toFixed(0)}% of the walkable floor`);
});

test('real scan: furniture is unwalkable for both pathing and collision', () => {
  const g = realNav();
  let n = 0;
  for (const s of fx.solids) {
    const cx = s.pts.reduce((a, p) => a + p.x, 0) / s.pts.length, cz = s.pts.reduce((a, p) => a + p.z, 0) / s.pts.length;
    const k = g.cellOf(cx, cz);
    if (k < 0 || g.raw[k] === 2) continue;   // outside the floor polygon: blocked anyway
    if (fx.open.some((o) => inPoly(cx, cz, o.pts))) continue;   // door rule: doorways stay open floor
    n++;
    assert.equal(g.passable(cx, cz, true), false, `furniture at (${cx.toFixed(2)},${cz.toFixed(2)}) is an obstacle`);
    assert.equal(g.passable(cx, cz), false);
    assert.notEqual(g.move(cx + 0.3, cz, -0.3, 0)[0], cx, 'move() refuses a step onto the furniture');
  }
  assert.ok(n >= 20, `checked ${n} furniture pieces`);
});

test('real scan: sustained chase — never blocked, never grinding, never inside furniture', () => {
  const R = chase(realNav(), { seeds: 12, secs: 40 });
  assert.equal(R.blocked, 0, 'no beeline-into-geometry mode');
  assert.ok(R.grindMax < 0.5, `longest grind ${R.grindMax.toFixed(2)} s`);
  assert.equal(R.inRaw, 0, 'centre never inside a scanned obstacle');
  assert.ok(R.catches > 0, 'he still catches the player');
});

test('real scan: saving a new scan mid-chase (grid rebuilt around him) causes no stuck state', () => {
  const g = realNav();
  const full = navInput(), lite = { ...full, points: null };   // planes-only scan ↔ planes+mesh scan
  g.build(lite, { x: 0, z: 0 });
  const R = chase(g, { seeds: 8, secs: 40, rebuildWith: [lite, full] });
  assert.equal(R.blocked, 0);
  assert.ok(R.grindMax < 0.5, `longest grind ${R.grindMax.toFixed(2)} s`);
});

// 7x7 room, table across the middle (x -1.5..1.5, z -0.4..0.4), walls sealing both ends of it.
function sealed() {
  const descs = [
    horizPlane('floor', 0, -3.5, -3.5, 3.5, 3.5),
    vertPlane('wall', -3.5, -3.5, 3.5, -3.5), vertPlane('wall', 3.5, -3.5, 3.5, 3.5),
    vertPlane('wall', 3.5, 3.5, -3.5, 3.5), vertPlane('wall', -3.5, 3.5, -3.5, -3.5),
    vertPlane('wall', -3.5, 0, -1.5, 0), vertPlane('wall', 1.5, 0, 3.5, 0),
    horizPlane('table', 0.75, -1.5, -0.4, 1.5, 0.4),
  ];
  const m = new RoomModel();
  const { frame, refSpace } = fakeFrame(descs);
  m.ingest(frame, refSpace); m.rebuild({ x: 0, z: -2 });
  return m.nav;
}

test('player he cannot reach: walks to the closest reachable spot and holds — no grinding into the table', () => {
  const g = sealed();
  const P = { x: 0.3, z: -1.5 };
  g.setTarget(P.x, P.z);
  let x = 0.3, z = 2.5, held = 0;
  for (let i = 0; i < 1500; i++) {
    const wp = g.steer(x, z, P.x, P.z);
    assert.equal(wp.mode, 'approach');
    const dx = wp.x - x, dz = wp.z - z, l = Math.hypot(dx, dz);
    if (l < 1e-4) { held++; continue; }
    const s = Math.min(0.0125, l);
    const [nx, nz] = g.move(x, z, dx / l * s, dz / l * s);
    assert.ok(Math.hypot(nx - x, nz - z) > s * 0.25, `not grinding at (${x.toFixed(2)},${z.toFixed(2)})`);
    x = nx; z = nz;
  }
  assert.ok(held > 100, 'holds once there');
  assert.ok(z > 0.4 && z < 0.8 && Math.abs(x - 0.3) < 0.2, `waits right at the table edge (${x.toFixed(2)},${z.toFixed(2)})`);
});

test('player hugging furniture: stand-in target is on their side, never behind the object', () => {
  const g = sealed();
  for (const P of [{ x: 0, z: -0.47 }, { x: 1.0, z: -0.45 }, { x: -1.2, z: 0.46 }]) {
    g.setTarget(P.x, P.z);
    assert.equal(g.targetIsPlayer, false, 'player is inside the margin');
    assert.equal(g.targetMapped, true, 'but on mapped floor: the stuck timer still runs');
    const tz = g.centerZ(g.targetCell);
    assert.equal(Math.sign(tz), Math.sign(P.z), `stand-in on the player's side (${tz.toFixed(2)} vs ${P.z})`);
    assert.ok(g.lineFree(g.centerX(g.targetCell), tz, P.x, P.z, true, g.cell));
  }
});

test('new geometry lands on him (rescan): escapes out the near side, not through the object', () => {
  const g = sealed();
  // He stands in the table's margin on the north side; the nearest free cell overall could be
  // either side, the chosen one must be reachable in a straight line without crossing the table.
  for (const m of [{ x: 0, z: 0.42 }, { x: -0.6, z: -0.43 }]) {
    const wp = g.steer(m.x, m.z, 0, -3);
    assert.equal(wp.mode, 'escape');
    assert.equal(Math.sign(wp.z), Math.sign(m.z), 'escape cell on his side of the table');
    assert.ok(g.lineFree(wp.x, wp.z, m.x, m.z, true, g.cell));
  }
});

test('lineFree is exact: a line clipping only the corner of an obstacle cell is not free', () => {
  const g = new NavGrid({ cell: 0.1, radius: 0.05 });
  g.build({ floors: [], walls: [], solids: [], points: Float32Array.of(0.05, 0.05), open: [] }, { x: 0, z: 0 });
  const k = g.cellOf(0.05, 0.05), x0 = g.centerX(k) - 0.05, z0 = g.centerZ(k) - 0.05;   // cell's low corner
  // Diagonal lines (direction +x,-z) through a point 1 cm inside / outside that corner.
  const line = (px, pz) => g.lineFree(px - 0.21, pz + 0.21, px + 0.21, pz - 0.21, true);
  assert.equal(line(x0 + 0.01, z0 + 0.01), false, 'clips the corner: blocked');
  assert.equal(line(x0 - 0.01, z0 - 0.01), true, 'misses it: free');
});

test('target right behind a scanned object: no direct beeline into it', () => {
  const g = new NavGrid({ cell: 0.1, radius: 0.12 });
  g.build({ floors: [{ pts: [{ x: -2, z: -2 }, { x: 2, z: -2 }, { x: 2, z: 2 }, { x: -2, z: 2 }] }], walls: [[-0.3, 0, 0.3, 0]], solids: [], open: [], points: null }, { x: 0, z: 0 });
  g.setTarget(0, -0.16);   // you, standing just behind a short wall stub
  const wp = g.steer(0, 0.3, 0, -0.16);
  assert.notEqual(wp.mode, 'direct', 'skipped margin stretch contains a wall: route round it');
});

const scanDir = new URL('../scans/', import.meta.url);
const scans = existsSync(scanDir) ? readdirSync(scanDir).filter((f) => f.endsWith('.json')) : [];
test('every saved scan in scans/ (if present): sustained chase without blocked or grinding', { skip: !scans.length && 'no scans/ directory' }, async () => {
  const { model, navOf } = await import('./helpers/scan-load.mjs');
  for (const f of scans) {
    const g = navOf(model(new URL(f, scanDir)));
    const R = chase(g, { seeds: 6, secs: 30 });
    assert.equal(R.blocked, 0, f);
    assert.ok(R.grindMax < 0.5, `${f}: longest grind ${R.grindMax.toFixed(2)} s`);
    assert.equal(R.inRaw, 0, f);
  }
});

// v=shadow82 (owner: "non scanned areas are automatically not able to be walked on"). Two rooms
// whose floor polygons stop 15 cm apart at their shared wall, a real door in that wall, and a
// second door in room A's outer wall onto UNSCANNED space.
test('unscanned space is never walkable: door thresholds bridge scanned floor only, box rule at floor edges', () => {
  const rect = (x0, z0, x1, z1) => ({ pts: [{ x: x0, z: z0 }, { x: x1, z: z0 }, { x: x1, z: z1 }, { x: x0, z: z1 }] });
  // doorFootprint order: edge 0→1 along the wall, 1→2 across it (±1 m).
  const door = (x0, x1, zw) => ({ pts: [{ x: x0, z: zw - 1 }, { x: x1, z: zw - 1 }, { x: x1, z: zw + 1 }, { x: x0, z: zw + 1 }] });
  const g = shipped();
  g.build({ floors: [rect(-2, -3, 2.07, -0.075), rect(-2, 0.075, 2, 3)],   // 2.07: an edge off the cell lines
    walls: [[-2, -0.075, 2, -0.075], [-2, 0.075, 2, 0.075], [-2, -3, 2, -3]],
    solids: [], points: null,
    open: [door(-0.45, 0.45, 0), door(-0.45, 0.45, -3)] }, { x: 0, z: -1.5 });
  g.setTarget(0, -1.5);
  assert.ok(Number.isFinite(g.pathLength(0, 1.5)), 'the real door between the scanned rooms still connects them');
  assert.equal(g.passable(0, 0), true, 'threshold between the two floors is walkable');
  let walkOut = 0;
  for (let k = 0; k < g.raw.length; k++) {
    const x = g.centerX(k), z = g.centerZ(k);
    const inFloor = (z > -3 && z < -0.075 && x > -2 && x < 2.07) || (z > 0.075 && z < 3 && Math.abs(x) < 2);
    if (!g.block[k] && !inFloor && !(Math.abs(x) < 0.45 && Math.abs(z) < 0.075)) walkOut++;
  }
  assert.equal(walkOut, 0, 'no walkable cell outside the scanned floor except the door threshold');
  for (const z of [-3.1, -3.3, -3.6]) assert.equal(g.passable(0, z, true), false, `door onto unscanned space opens nothing at z=${z}`);
  // Box rule: a cell whose centre is on the floor but whose box pokes past its edge is unscanned.
  let straddle = 0;
  for (let k = 0; k < g.raw.length; k++) {
    const x = g.centerX(k), z = g.centerZ(k), hc = g.cell / 2;
    if (z > -2.5 && z < -0.5 && x < 2.07 && x + hc > 2.07) { straddle++; assert.equal(g.raw[k], 2, `cell at x=${x.toFixed(3)} straddles the floor edge`); }
  }
  assert.ok(straddle > 0, 'grid has cells straddling the floor edge');
});
