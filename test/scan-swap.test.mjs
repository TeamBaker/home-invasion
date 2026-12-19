// Scan swap mid-game (Quest room-setup refresh): the monster keeps its position while the grid
// rebuilds under it. Headless mirror of main.js spawnMonster/updateMonster relocation logic over the
// real RoomModel/NavGrid. A = 7x7 room + table; B = floor moved +4 m in x with a couch where the
// monster stood.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomModel } from '../js/roommodel.js';
import { fakeFrame, horizPlane, vertPlane } from '../js/simroom.js';

const room = (ox, extra = []) => [
  horizPlane('floor', 0, ox - 3, -3, ox + 3, 3), horizPlane('ceiling', 2.5, ox - 3, -3, ox + 3, 3, true),
  vertPlane('wall', ox - 3, -3, ox + 3, -3), vertPlane('wall', ox + 3, -3, ox + 3, 3),
  vertPlane('wall', ox + 3, 3, ox - 3, 3), vertPlane('wall', ox - 3, 3, ox - 3, -3), ...extra,
];
const A = () => room(0, [horizPlane('table', 0.74, -2, -2, -1, -1.2)]);
const B = () => room(4, [horizPlane('couch', 0.5, 4.5, -0.5, 6, 0.8)]);
const feed = (m, d) => { const { frame, refSpace } = fakeFrame(d); m.ingest(frame, refSpace); };
const CFG = { stuckRespawn: 6, spawnDistance: 6 };

function game(m0) {
  const g = { m: m0, pos: { x: 0, z: 0, y: 0 }, head: { x: 1.5, z: 0 }, fwd: { x: 1, z: 0 }, stuck: 0, seen: 0, pend: false, hold: 0,
    spawns: [], bad: 0, nan: 0 };
  g.place = (x, z) => { const y = g.m.floorAt(x, z); g.pos = { x, z, y }; if (!Number.isFinite(y)) g.nan++; g.spawns.push({ x, z, y }); };
  g.spawn = (d) => {
    const nav = g.m.nav;
    if (nav.ok) {
      nav.setTarget(g.head.x, g.head.z);
      const p = nav.pickSpawn(g.head.x, g.head.z, g.fwd.x, g.fwd.z, d);
      if (p) { g.place(p.x, p.z); g.stuck = 0; g.pend = false; return; }
      const k = nav.nearestFreeCell(g.head.x - g.fwd.x * d, g.head.z - g.fwd.z * d, d);
      if (k >= 0) { g.place(nav.centerX(k), nav.centerZ(k)); g.stuck = 0; g.pend = false; return; }
    }
    g.place(g.head.x - g.fwd.x * d, g.head.z - g.fwd.z * d); g.stuck = 0; g.pend = false;
  };
  g.stale = (dt) => { if (!g.m.dirty) { g.hold = 0; return false; } return (g.hold += dt) < 1; };
  g.frame = (dt, looking) => {
    g.m.update(dt, g.head);
    const nav = g.m.nav;
    if (nav.ok && nav.version !== g.seen) { g.seen = nav.version; g.pend = !nav.passable(g.pos.x, g.pos.z); }
    if (g.pend && nav.passable(g.pos.x, g.pos.z)) g.pend = false;
    if (nav.ok && (g.stuck > CFG.stuckRespawn || g.pend) && !looking && !g.stale(dt)) { g.spawn(CFG.spawnDistance); return; }
    if (!nav.ok) return;
    nav.setTarget(g.head.x, g.head.z);
    const out = {}, wp = nav.steer(g.pos.x, g.pos.z, g.head.x, g.head.z, out);
    let sx = wp.x - g.pos.x, sz = wp.z - g.pos.z; const sl = Math.hypot(sx, sz); let moved = 0;
    if (sl > 1e-4) {
      sx /= sl; sz /= sl; const step = Math.min(0.9 * dt, sl);
      const [nx, nz] = wp.mode === 'escape' ? [g.pos.x + sx * step, g.pos.z + sz * step] : nav.move(g.pos.x, g.pos.z, sx * step, sz * step, false);
      moved = Math.hypot(nx - g.pos.x, nz - g.pos.z); g.pos.x = nx; g.pos.z = nz;
    }
    g.stuck = nav.targetMapped && (wp.mode === 'blocked' || moved < 0.9 * dt * 0.25) ? g.stuck + dt : Math.max(0, g.stuck - dt * 2);
    g.pos.y = g.m.floorAt(g.pos.x, g.pos.z);
  };
  return g;
}
const validNow = (g, p) => { const nav = g.m.nav, k = nav.cellOf(p.x, p.z); return k >= 0 && !nav.block[k] && nav.raw[k] === 0 && Number.isFinite(p.y) && p.y >= g.m.floorY - 1e-6; };
let m;

test('scan swap with monster alive: relocates to valid reachable floor of the new scan', () => {
  m = new RoomModel(); feed(m, A()); m.rebuild({ x: 1.5, z: 0 });
  const g = game(m); g.head = { x: 1.5, z: 0 };
  g.spawn(6); const first = g.spawns[0];
  for (let i = 0; i < 72 * 3; i++) g.frame(1 / 72, true);
  assert.ok(validNow(g, g.pos), 'valid in A');
  // swap: new scan arrives, player now stands in B's floor; monster still at its A position
  const v0 = g.m.nav.version; m = g.m = new RoomModel(); m.nav.version = v0; feed(m, B());   // same nav object in the game: version keeps counting g.head = { x: 5.5, z: 1.5 }; g.fwd = { x: -1, z: 0 };
  // keep monster position (world) across the swap
  const before = { ...g.pos }; let frames = 0, relocAt = -1, staleSpawns = 0;
  const nA = g.spawns.length;
  for (let i = 0; i < 72 * 12; i++, frames++) {
    g.frame(1 / 72, false);
    if (relocAt < 0 && g.spawns.length > nA) relocAt = frames;
  }
  const L = g.spawns.slice(nA); 
  console.log(`  swap: first spawn (${first.x.toFixed(2)},${first.z.toFixed(2)}), old pos (${before.x.toFixed(2)},${before.z.toFixed(2)}), relocations ${L.length}, first at frame ${relocAt} (${(relocAt / 72).toFixed(2)}s)`);
  assert.ok(L.length >= 1, 'relocated');
  assert.ok(relocAt / 72 < CFG.stuckRespawn, 'before the stuck budget');
  for (const p of L) { assert.ok(validNow(g, p), `valid spawn ${JSON.stringify(p)}`); console.log(`  reloc (${p.x.toFixed(2)},${p.z.toFixed(2)}) y=${p.y} cell=${m.nav.cellOf(p.x, p.z)}`); }
  assert.equal(g.nan, 0);
  const c = m.nav.counts(); console.log(`  new grid ${m.nav.w}x${m.nav.h}, reachable ${c.reachable}, obstacle ${c.obstacle}`);
  assert.ok(validNow(g, g.pos));
});

test('no scan data: first spawn still lands somewhere finite', () => {   // shadow85: no behind-you bias (fallback is test-local)
  const mm = new RoomModel(); const g = game(mm); g.head = { x: 0, z: 0 }; g.fwd = { x: 0, z: -1 };
  g.spawn(6); assert.ok(Math.abs(Math.hypot(g.spawns[0].x, g.spawns[0].z) - 6) < 1e-6 && Number.isFinite(g.spawns[0].y));
});

test('relocation waits while a rebuild is pending', () => {
  const mm = new RoomModel(); feed(mm, A()); mm.rebuild({ x: 1.5, z: 0 });
  const g = game(mm); g.spawn(6); g.stuck = 99; feed(mm, B()); mm.sinceBuild = 0; // dirty, interval not elapsed
  const n = g.spawns.length; g.frame(0.01, false);
  assert.equal(g.spawns.length, n, 'held');
  for (let i = 0; i < 80; i++) g.frame(1 / 72, false);
  assert.ok(g.spawns.length > n, 'then relocated on the rebuilt grid');
});
