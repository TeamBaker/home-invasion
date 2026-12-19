// Occupancy grid + flow field for monster navigation. Pure JS (no three.js, no DOM)
// so it can be tested under node.
//
// All coordinates are on the XZ plane of "room space" (the WebXR reference space).
//
//   raw[]   0 = walkable floor, 1 = obstacle (wall / furniture / mesh), 2 = outside the floor
//   block[] raw obstacles inflated by the monster's radius → where its *centre* may not go
//   dist[]  BFS steps from the target (player) cell, -1 = unreachable

const FREE = 0, OBSTACLE = 1, OUTSIDE = 2;

function pointInPoly(x, z, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.z > z) !== (b.z > z) && x < (b.x - a.x) * (z - a.z) / (b.z - a.z) + a.x) inside = !inside;
  }
  return inside;
}

function polyArea(pts) {
  let s = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += (pts[j].x + pts[i].x) * (pts[j].z - pts[i].z);
  return Math.abs(s) / 2;
}

const setOut = (out, x, z, mode) => { out.x = x; out.z = z; out.mode = mode; return out; };

// 8-neighbourhood: [dx, dz]
const NB = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const NBX = Int32Array.from(NB, (d) => d[0]), NBZ = Int32Array.from(NB, (d) => d[1]);   // same order, flat
const DOOR_REACH = 0.35;   // m: a door threshold bridges scanned floor at most this far away on each side
const PATH_STEPS = 120, PATH_CAP = PATH_STEPS + 2;   // flow-field cells followed per steer() + start + target

export class NavGrid {
  constructor(opts = {}) {
    this.cell = 0.15;       // metres per cell
    this.radius = 0.25;     // monster body radius (obstacle inflation)
    this.maxSize = 30;      // metres; grids larger than this are cropped around the player
    this.margin = 1.0;      // metres of padding around the detected geometry
    Object.assign(this, opts);
    this.ok = false;
    this.version = 0;
    // Last planned path, for debug drawing: path[0..pathN). Fixed-size pools that never change
    // length — a JS array emptied and refilled with varying lengths is trimmed and regrown by V8
    // (garbage every frame on the long routes of a fine grid).
    this.path = Array.from({ length: PATH_CAP }, () => ({ x: 0, z: 0 }));
    this.pathN = 0;
    this._cells = new Int32Array(PATH_CAP);
    this._seg = new Float64Array(5);   // lineFree scratch
    this.targetCell = -1;
    this.targetVersion = -1;
    this.targetIsPlayer = false;
    this.targetMapped = false;   // target is the player or a stand-in right next to them on mapped floor
    this.lastTargetCell = -1;
    this.lastTargetX = 0;
    this.lastTargetZ = 0;
  }

  /**
   * @param room {floors:[{pts:[{x,z}]}], walls:[[x0,z0,x1,z1]], solids:[{pts:[{x,z}]}], points?:Float32Array(x,z,...),
   *              open?:[{pts:[{x,z}]}]}  open = doorway footprints: walkable floor, nothing rasterizes inside them
   * @param focus {x,z} a point that must be inside the grid (the player)
   */
  build(room, focus = { x: 0, z: 0 }) {
    const { floors = [], walls = [], solids = [], points = null, open = [] } = room;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    const grow = (x, z) => {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    };
    for (const f of floors) for (const p of f.pts) grow(p.x, p.z);
    for (const s of solids) for (const p of s.pts) grow(p.x, p.z);
    for (const w of walls) { grow(w[0], w[1]); grow(w[2], w[3]); }
    for (const o of open) for (const p of o.pts) grow(p.x, p.z);
    if (points) {   // same as grow() per point, as a tight loop (Quest scene mesh: ~10^5 points)
      let x0 = minX, x1 = maxX, z0 = minZ, z1 = maxZ;
      for (let i = 0; i < points.length; i += 2) {
        const x = points[i], z = points[i + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
      minX = x0; maxX = x1; minZ = z0; maxZ = z1;
    }

    if (minX === Infinity) { this.ok = false; return false; }   // no room data at all
    grow(focus.x, focus.z);
    minX -= this.margin; minZ -= this.margin; maxX += this.margin; maxZ += this.margin;
    const half = this.maxSize / 2;
    minX = Math.max(minX, focus.x - half); maxX = Math.min(maxX, focus.x + half);
    minZ = Math.max(minZ, focus.z - half); maxZ = Math.min(maxZ, focus.z + half);

    const c = this.cell;
    this.minX = minX; this.minZ = minZ;
    this.w = Math.max(1, Math.ceil((maxX - minX) / c));
    this.h = Math.max(1, Math.ceil((maxZ - minZ) / c));
    const n = this.w * this.h;
    const raw = this.raw = new Uint8Array(n);

    // Floor: Meta's floor polygon is authoritative — any detected floor makes everything
    // outside it off-limits (no invented minimum-area threshold).
    const floorArea = floors.reduce((s, f) => s + polyArea(f.pts), 0);
    this.outsideBlocked = floorArea > 0;
    if (this.outsideBlocked) {
      raw.fill(OUTSIDE);
      for (const f of floors) this._fillPoly(f.pts, FREE);
      this._boxFloor(floors);
    }
    const floor = open.length ? raw.slice() : null;   // scanned floor (FREE) before anything is drawn on it
    for (const s of solids) { this._fillPoly(s.pts, OBSTACLE); this._strokePoly(s.pts); }
    for (const w of walls) this._stroke(w[0], w[1], w[2], w[3]);
    if (points) {   // cellOf() inlined
      const w = this.w, h = this.h, x0 = this.minX, z0 = this.minZ;
      for (let i = 0; i < points.length; i += 2) {
        const cx = Math.floor((points[i] - x0) / c), cz = Math.floor((points[i + 1] - z0) / c);
        if (!(cx < 0 || cz < 0 || cx >= w || cz >= h)) raw[cz * w + cx] = OBSTACLE;
      }
    }
    // Doorways last: the floor polygons of the two rooms stop at their walls (the doorway
    // threshold is outside both), and furniture planes / jamb strokes reach into it.
    // Unscanned space stays off-limits: a door only opens the threshold between two scanned floors.
    for (const o of open) this._carveDoor(o.pts, floor);

    // Inflate by the monster's radius.
    const block = this.block = new Uint8Array(n);
    const r = Math.ceil(this.radius / c);
    const offs = [];
    for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
      if ((dx * dx + dz * dz) * c * c <= this.radius * this.radius) offs.push(dx, dz);
    }
    for (let z = 0; z < this.h; z++) for (let x = 0; x < this.w; x++) {
      if (raw[z * this.w + x] === FREE) continue;
      for (let i = 0; i < offs.length; i += 2) {
        const xx = x + offs[i], zz = z + offs[i + 1];
        if (xx >= 0 && zz >= 0 && xx < this.w && zz < this.h) block[zz * this.w + xx] = 1;
      }
    }

    this.dist = new Int32Array(n).fill(-1);
    this.queue = new Int32Array(n);
    this.adist = new Int32Array(n).fill(-1);   // BFS from the monster (approach routing), see _approach()
    this.aFrom = -1; this.aTarget = -1; this.aVersion = -1; this.aCell = -1; this.aWp = -1;
    this.targetCell = -1;
    this.ok = true;
    this.version++;
    return true;
  }

  // ── rasterizers ──
  _fillPoly(pts, value) {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const p of pts) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z); }
    const c = this.cell;
    const cx0 = Math.max(0, Math.floor((x0 - this.minX) / c)), cx1 = Math.min(this.w - 1, Math.floor((x1 - this.minX) / c));
    const cz0 = Math.max(0, Math.floor((z0 - this.minZ) / c)), cz1 = Math.min(this.h - 1, Math.floor((z1 - this.minZ) / c));
    for (let z = cz0; z <= cz1; z++) for (let x = cx0; x <= cx1; x++) {
      const k = z * this.w + x;
      if (value === FREE && this.raw[k] === OBSTACLE) continue;
      if (pointInPoly(this.minX + (x + 0.5) * c, this.minZ + (z + 0.5) * c, pts)) this.raw[k] = value;
    }
  }
  /** Box rule: a cell is floor only if its whole box is scanned floor — a cell poking past the
   *  floor polygon (into unscanned space) is unscanned. Corner test against the union of floors. */
  _boxFloor(floors) {
    const c = this.cell, w = this.w, raw = this.raw;
    const corner = new Int8Array((w + 1) * (this.h + 1)).fill(-1);
    const inF = (x, z) => {
      const i = z * (w + 1) + x;
      if (corner[i] < 0) {
        const px = this.minX + x * c, pz = this.minZ + z * c;
        corner[i] = floors.some((f) => pointInPoly(px, pz, f.pts)) ? 1 : 0;
      }
      return corner[i];
    };
    for (let z = 0; z < this.h; z++) for (let x = 0; x < w; x++) {
      const k = z * w + x;
      if (raw[k] === FREE && !(inF(x, z) && inF(x + 1, z) && inF(x, z + 1) && inF(x + 1, z + 1))) raw[k] = OUTSIDE;
    }
  }
  /** Doorway footprint (doorFootprint order: edge 0→1 along the wall, 1→2 across it): scanned
   *  geometry inside is cleared as before. An unscanned cell opens only on the threshold itself —
   *  inside the door's width with scanned floor within DOOR_REACH on BOTH sides across the wall.
   *  A door onto unscanned space opens nothing past its own floor (it was a 1 m pocket into the void). */
  _carveDoor(pts, floor) {
    const c = this.cell, raw = this.raw;
    let vx = pts[2].x - pts[1].x, vz = pts[2].z - pts[1].z;
    const vl = Math.hypot(vx, vz) || 1; vx /= vl; vz /= vl;
    const reach = (x, z, sg) => {
      for (let t = c * 0.5; t <= DOOR_REACH + 1e-9; t += c * 0.5) {
        const k = this.cellOf(x + vx * t * sg, z + vz * t * sg);
        if (k >= 0 && floor[k] === FREE) return true;
      }
      return false;
    };
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const p of pts) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z); }
    const cx0 = Math.max(0, Math.floor((x0 - this.minX) / c)), cx1 = Math.min(this.w - 1, Math.floor((x1 - this.minX) / c));
    const cz0 = Math.max(0, Math.floor((z0 - this.minZ) / c)), cz1 = Math.min(this.h - 1, Math.floor((z1 - this.minZ) / c));
    for (let z = cz0; z <= cz1; z++) for (let x = cx0; x <= cx1; x++) {
      const k = z * this.w + x, px = this.minX + (x + 0.5) * c, pz = this.minZ + (z + 0.5) * c;
      if (!pointInPoly(px, pz, pts)) continue;
      if (!this.outsideBlocked || floor[k] === FREE || (reach(px, pz, 1) && reach(px, pz, -1))) raw[k] = FREE;
    }
  }
  _stroke(ax, az, bx, bz) {
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / (this.cell * 0.5)));
    for (let i = 0; i <= steps; i++) {
      const k = this.cellOf(ax + (bx - ax) * i / steps, az + (bz - az) * i / steps);
      if (k >= 0) this.raw[k] = OBSTACLE;
    }
  }
  _strokePoly(pts) {
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) this._stroke(pts[j].x, pts[j].z, pts[i].x, pts[i].z);
  }

  // ── cell helpers ──
  cellOf(x, z) {
    const cx = Math.floor((x - this.minX) / this.cell), cz = Math.floor((z - this.minZ) / this.cell);
    return cx < 0 || cz < 0 || cx >= this.w || cz >= this.h ? -1 : cz * this.w + cx;
  }
  centerX(k) { return this.minX + ((k % this.w) + 0.5) * this.cell; }
  centerZ(k) { return this.minZ + (Math.floor(k / this.w) + 0.5) * this.cell; }

  /** Can the monster's centre be here? raw=true ignores inflation (only real obstacles). */
  passable(x, z, raw = false) {
    if (!this.ok) return true;
    const k = this.cellOf(x, z);
    if (k < 0) return !this.outsideBlocked;
    return raw ? this.raw[k] === FREE : this.block[k] === 0;
  }

  /** Straight line a→b stays passable. Samples within `skipEnd` metres of b are ignored.
   *  Exact grid traversal: every cell the segment touches is tested (sampling every half cell
   *  missed the corners of cells it clipped; he then picked a waypoint he could not walk to
   *  and ground against that corner). The cell containing a is not tested (he is in it). */
  lineFree(ax, az, bx, bz, raw = false, skipEnd = 0) {
    if (!this.ok) return true;
    // Arguments go through a Float64Array: the traversal is too big to inline, and computed
    // doubles passed to a non-inlined call are boxed — garbage on every steer().
    const S = this._seg;
    S[0] = ax; S[1] = az; S[2] = bx; S[3] = bz; S[4] = skipEnd;
    return this._lineFree(raw);
  }
  _lineFree(raw) {
    const S = this._seg, ax = S[0], az = S[1], skipEnd = S[4];
    const dx = S[2] - ax, dz = S[3] - az;
    const len = Math.sqrt(dx * dx + dz * dz);   // not Math.hypot: its variadic call allocates per call
    const tEnd = len > 0 ? 1 - skipEnd / len : 0;
    if (tEnd <= 0) return true;
    const c = this.cell;
    const fx = (ax - this.minX) / c, fz = (az - this.minZ) / c;
    let cx = Math.floor(fx), cz = Math.floor(fz);
    const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sz = dz > 0 ? 1 : dz < 0 ? -1 : 0;
    const ddx = sx ? c / Math.abs(dx) : Infinity, ddz = sz ? c / Math.abs(dz) : Infinity;   // t per cell
    let tx = sx > 0 ? (cx + 1 - fx) * ddx : sx < 0 ? (fx - cx) * ddx : Infinity;
    let tz = sz > 0 ? (cz + 1 - fz) * ddz : sz < 0 ? (fz - cz) * ddz : Infinity;
    for (let i = 0; i < 100000; i++) {
      const t = tx < tz ? tx : tz;
      if (t > tEnd) return true;
      if (tx < tz - 1e-12) { cx += sx; tx += ddx; }
      else if (tz < tx - 1e-12) { cz += sz; tz += ddz; }
      else {   // exactly through a grid corner: both side cells count (no squeezing past a corner)
        if (!this._cellOk(cx + sx, cz, raw) || !this._cellOk(cx, cz + sz, raw)) return false;
        cx += sx; cz += sz; tx += ddx; tz += ddz;
      }
      if (!this._cellOk(cx, cz, raw)) return false;
    }
    return true;
  }
  _cellOk(cx, cz, raw) {
    if (cx < 0 || cz < 0 || cx >= this.w || cz >= this.h) return !this.outsideBlocked;
    const k = cz * this.w + cx;
    return raw ? this.raw[k] === FREE : this.block[k] === 0;
  }

  /** Closest non-blocked cell within maxR metres, or -1. seen=true: only cells with a straight
   *  obstacle-free (raw) line to (x,z) — never the far side of a table / couch / wall. The last
   *  cell before (x,z) is not tested: it may itself be occupied (hugging / inside new geometry). */
  nearestFreeCell(x, z, maxR = 2, seen = false) {
    if (!this.ok) return -1;
    const c = this.cell, r = Math.ceil(maxR / c);
    const cx = Math.floor((x - this.minX) / c), cz = Math.floor((z - this.minZ) / c);
    let best = -1, bestD = Infinity;
    for (let zz = Math.max(0, cz - r); zz <= Math.min(this.h - 1, cz + r); zz++) {
      for (let xx = Math.max(0, cx - r); xx <= Math.min(this.w - 1, cx + r); xx++) {
        const k = zz * this.w + xx;
        if (this.block[k]) continue;
        const ex = this.minX + (xx + 0.5) * c - x, ez = this.minZ + (zz + 0.5) * c - z, d = ex * ex + ez * ez;
        if (d < bestD && d <= maxR * maxR && (!seen || this._lineFreeCell(k, x, z, true, c))) { bestD = d; best = k; }
      }
    }
    return best;
  }

  // ── flow field ──
  /** BFS outward from the target (player). Cheap to call every frame: only recomputes on change. */
  setTarget(x, z) {
    if (!this.ok) return;
    let k = this.cellOf(x, z);
    let isPlayer = false, mapped = false;
    if (k >= 0 && !this.block[k]) {
      isPlayer = mapped = true;
    } else {
      // Player inside a margin (hugging furniture / a wall): stand-in cell on THEIR side of it.
      // A cell behind the object made him walk round to its back and grind into it.
      const k0 = k;
      if (k0 >= 0 && k0 === this.fbCell && this.fbVersion === this.version) k = this.fbFree;   // same spot: cached
      else {
        k = this.nearestFreeCell(x, z, 1.5, true);
        if (k < 0) k = this.nearestFreeCell(x, z, 1.5);
        this.fbCell = k0; this.fbVersion = this.version; this.fbFree = k;
      }
      mapped = k >= 0 && k0 >= 0 && this.raw[k0] !== OUTSIDE;
      if (k < 0 && this.lastTargetCell >= 0) {
        // Player is in unmapped space: keep chasing the last known target (by position,
        // since cell indices change when the grid rebuilds). Drop it if now blocked.
        const lk = this.cellOf(this.lastTargetX, this.lastTargetZ);
        if (lk >= 0 && !this.block[lk]) k = lk;
        else this.lastTargetCell = -1;
      }
    }
    if (k >= 0) {
      this.lastTargetCell = k;
      const kx = k % this.w;   // centre of k, computed in place (see _ptCell)
      this.lastTargetX = this.minX + (kx + 0.5) * this.cell;
      this.lastTargetZ = this.minZ + ((k - kx) / this.w + 0.5) * this.cell;
    }
    this.targetMapped = mapped;
    if (k === this.targetCell && this.targetVersion === this.version && isPlayer === this.targetIsPlayer) return;
    this.targetIsPlayer = isPlayer;
    this.targetCell = k;
    this.targetVersion = this.version;
    const { dist, queue, block, w, h } = this;
    dist.fill(-1);
    if (k < 0) return;
    let head = 0, tail = 0;
    dist[k] = 0; queue[tail++] = k;
    while (head < tail) {
      const cur = queue[head++];
      const x0 = cur % w, z0 = (cur - x0) / w, d = dist[cur] + 1;
      for (let q = 0; q < 8; q++) {
        const dx = NBX[q], dz = NBZ[q], xx = x0 + dx, zz = z0 + dz;
        if (xx < 0 || zz < 0 || xx >= w || zz >= h) continue;
        const nk = zz * w + xx;
        if (block[nk] || dist[nk] >= 0) continue;
        if (dx && dz && (block[z0 * w + xx] || block[zz * w + x0])) continue;  // no corner cutting
        dist[nk] = d; queue[tail++] = nk;
      }
    }
  }

  /** Approximate walking distance (m) from here to the target, Infinity if unreachable.
   *  A point inside the body-radius margin (wall corners, floor-polygon corners) is
   *  measured from the nearest cell the monster's centre can occupy within that radius. */
  pathLength(x, z) {
    if (!this.ok) return Math.hypot(x, z);
    let k = this.cellOf(x, z);
    if (k < 0) return Infinity;
    if (this.block[k]) {
      const f = this.nearestFreeCell(x, z, this.radius + this.cell);
      if (f < 0 || this.dist[f] < 0) return Infinity;
      return this.dist[f] * this.cell + Math.hypot(this.centerX(f) - x, this.centerZ(f) - z);
    }
    return this.dist[k] < 0 ? Infinity : this.dist[k] * this.cell;
  }

  /** Append to the pooled path (steer runs every frame; no per-frame garbage). */
  _pt(x, z) {
    if (this.pathN >= PATH_CAP) return;
    const p = this.path[this.pathN++];
    p.x = x; p.z = z;
  }
  // Cell-index forms of _pt / setOut / lineFree. steer() is too big for V8 to inline
  // centerX()/centerZ() into, and a double returned from a call that is not inlined is boxed
  // (garbage); these compute the centre where it is stored.
  _ptCell(k) {
    if (this.pathN >= PATH_CAP) return;
    const p = this.path[this.pathN++], x = k % this.w;
    p.x = this.minX + (x + 0.5) * this.cell; p.z = this.minZ + ((k - x) / this.w + 0.5) * this.cell;
  }
  _outCell(out, k, mode) {   // via the path pool (the centre is also the path's last point)
    this._ptCell(k);
    const p = this.path[this.pathN - 1];
    return setOut(out, p.x, p.z, mode);
  }
  _setCell(out, k, mode) {   // setOut at the centre of cell k (= path[i] for flow-field cell i), computed where stored
    const x = k % this.w;
    out.x = this.minX + (x + 0.5) * this.cell; out.z = this.minZ + ((k - x) / this.w + 0.5) * this.cell; out.mode = mode;
    return out;
  }
  /** lineFree from the centre of cell k (a) to (bx,bz). */
  _lineFreeCell(k, bx, bz, raw, skipEnd) {
    if (!this.ok) return true;
    const S = this._seg, x = k % this.w;
    S[0] = this.minX + (x + 0.5) * this.cell; S[1] = this.minZ + ((k - x) / this.w + 0.5) * this.cell;
    S[2] = bx; S[3] = bz; S[4] = skipEnd;
    return this._lineFree(raw);
  }
  /** lineFree from (ax,az) to the centre of cell k. */
  _lineFreeToCell(ax, az, k) {
    if (!this.ok) return true;
    const S = this._seg, x = k % this.w;
    S[0] = ax; S[1] = az;
    S[2] = this.minX + (x + 0.5) * this.cell; S[3] = this.minZ + ((k - x) / this.w + 0.5) * this.cell; S[4] = 0;
    return this._lineFree(false);
  }

  /**
   * Where should a monster at (mx,mz) head next to reach the target at (tx,tz)?
   * Returns {x, z, mode}:
   *   'direct'  — clear line to the target, go straight
   *   'path'    — farthest visible point along the flow-field path
   *   'escape'   — monster is inside an obstacle's margin, get out first
   *   'approach' — the target is in a part of the map he cannot reach (behind furniture, a
   *                gap narrower than his body): walk to the reachable spot closest to it and
   *                hold there. (Heading straight at it ground him into the furniture.)
   *   'blocked'  — he is off the grid entirely; head straight and let collision slide it
   */
  steer(mx, mz, tx, tz, out = {}) {
    this.pathN = 0;
    if (!this.ok) return setOut(out, tx, tz, 'direct');
    const mk = this.cellOf(mx, mz);
    if (mk >= 0 && this.block[mk]) {
      // Out the side he can actually walk out of — not through the object onto its far side.
      let f = this.nearestFreeCell(mx, mz, 3, true);
      if (f < 0) f = this.nearestFreeCell(mx, mz, 3);
      if (f >= 0) return this._outCell(out, f, 'escape');
    }
    // The body-margin test skips the last stretch (you may stand inside a margin); the raw test
    // makes sure nothing scanned sits in that stretch — else he walked into it, not round it.
    // (Segment written straight into the lineFree scratch: no computed double crosses a call.)
    const S = this._seg;
    S[0] = mx; S[1] = mz; S[2] = tx; S[3] = tz; S[4] = this.radius + this.cell;
    let clear = this._lineFree(false);
    if (clear) { S[4] = this.cell; clear = this._lineFree(true); }
    if (clear) {
      this._pt(mx, mz); this._pt(tx, tz);
      return setOut(out, tx, tz, 'direct');
    }
    if (mk < 0) return setOut(out, tx, tz, 'blocked');
    if (this.dist[mk] < 0) return this._approach(mk, mx, mz, tx, tz, out);

    // Follow the gradient down to the target, then string-pull to the farthest visible point.
    const { w, h, dist, block, minX, minZ, cell: c } = this;
    const cells = this._cells;
    let nc = 0, cur = mk;
    cells[nc++] = mk;
    for (let i = 0; i < PATH_STEPS && dist[cur] > 0; i++) {
      const x0 = cur % w, z0 = (cur - x0) / w;
      let best = -1, bestD = dist[cur], bestE = Infinity;
      for (let q = 0; q < 8; q++) {
        const dx = NBX[q], dz = NBZ[q], xx = x0 + dx, zz = z0 + dz;
        if (xx < 0 || zz < 0 || xx >= w || zz >= h) continue;
        const nk = zz * w + xx;
        if (block[nk] || dist[nk] < 0) continue;
        if (dx && dz && (block[z0 * w + xx] || block[zz * w + x0])) continue;
        const ex = minX + (xx + 0.5) * c - tx, ez = minZ + (zz + 0.5) * c - tz, e = ex * ex + ez * ez;  // tie-break toward target
        if (dist[nk] < bestD || (dist[nk] === bestD && best >= 0 && e < bestE)) { best = nk; bestD = dist[nk]; bestE = e; }
      }
      if (best < 0) break;
      cells[nc++] = best; cur = best;
    }
    this._pt(mx, mz);
    for (let i = 1; i < nc; i++) this._ptCell(cells[i]);
    if (dist[cur] === 0) this._pt(tx, tz);

    for (let i = this.pathN - 1; i > 0; i--) {
      const p = this.path[i];
      const isTarget = i === this.pathN - 1 && dist[cur] === 0;
      S[0] = mx; S[1] = mz; S[2] = p.x; S[3] = p.z; S[4] = isTarget ? this.radius + c : 0;
      let ok = this._lineFree(false);
      if (ok && isTarget) { S[4] = c; ok = this._lineFree(true); }
      // Not setOut(out, p.x, p.z): re-boxing doubles read back from the pool allocated per frame.
      if (ok) return isTarget ? setOut(out, tx, tz, 'path') : this._setCell(out, cells[i], 'path');
    }
    // Already at the stand-in cell and you are past something scanned (inside clutter / behind
    // an edge): wait at its centre rather than push into it.
    if (dist[mk] === 0) return this._outCell(out, mk, 'path');
    const p = this.path[Math.min(1, this.pathN - 1)];
    return setOut(out, p.x, p.z, 'path');
  }

  /**
   * Target unreachable from the monster's cell: BFS over HIS part of the map (cached until he
   * changes cell, the target changes or the grid rebuilds), pick the cell closest to the target,
   * walk there along that field and stand still once there. Allocation-free.
   */
  _approach(mk, mx, mz, tx, tz, out) {
    const { w, h, adist, block, queue, minX, minZ, cell: c } = this, n = adist.length;
    if (this.aFrom !== mk || this.aTarget !== this.targetCell || this.aVersion !== this.version) {
      this.aFrom = mk; this.aTarget = this.targetCell; this.aVersion = this.version;
      adist.fill(-1);
      let head = 0, tail = 0, best = mk, bestE = Infinity, bestD = 0;
      adist[mk] = 0; queue[tail++] = mk;
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % w, ex = minX + (cx + 0.5) * c - tx, ez = minZ + ((cur - cx) / w + 0.5) * c - tz, e = ex * ex + ez * ez;
        if (e < bestE - 1e-9 || (e < bestE + 1e-9 && adist[cur] < bestD)) { best = cur; bestE = e; bestD = adist[cur]; }
        const x0 = cur % w, z0 = (cur - x0) / w, d = adist[cur] + 1;
        for (let q = 0; q < 8; q++) {
          const dx = NBX[q], dz = NBZ[q], xx = x0 + dx, zz = z0 + dz;
          if (xx < 0 || zz < 0 || xx >= w || zz >= h) continue;
          const nk = zz * w + xx;
          if (block[nk] || adist[nk] >= 0) continue;
          if (dx && dz && (block[z0 * w + xx] || block[zz * w + x0])) continue;
          adist[nk] = d; queue[tail++] = nk;
        }
      }
      this.aCell = best;
      // Waypoint: walk the field back from the goal (strictly decreasing adist); the first
      // cell he can see in a straight line is the farthest visible point of the route.
      let cur = best, wp = best;
      for (let i = 0; i < n && adist[cur] > 0; i++) {
        if (this._lineFreeToCell(mx, mz, cur)) { wp = cur; break; }
        const x0 = cur % w, z0 = (cur - x0) / w;
        let next = -1;
        for (let q = 0; q < 8; q++) {
          const dx = NBX[q], dz = NBZ[q], xx = x0 + dx, zz = z0 + dz;
          if (xx < 0 || zz < 0 || xx >= w || zz >= h) continue;
          const nk = zz * w + xx;
          if (adist[nk] !== adist[cur] - 1) continue;
          if (dx && dz && (block[z0 * w + xx] || block[zz * w + x0])) continue;
          next = nk; break;
        }
        if (next < 0) break;
        cur = wp = next;
      }
      this.aWp = wp;
    }
    const goal = this.aCell, wp = this.aWp;
    this._pt(mx, mz);
    if (goal === mk) return setOut(out, mx, mz, 'approach');   // there: hold, don't grind into what is in the way
    this._ptCell(wp);
    if (wp !== goal) this._ptCell(goal);
    return this._outCell(out, wp, 'approach');
  }

  /** Move with axis-separated sliding collision. Returns [x, z]. */
  move(x, z, dx, dz, raw = false) {
    if (!this.ok) return [x + dx, z + dz];
    if (this.passable(x + dx, z + dz, raw)) return [x + dx, z + dz];
    if (dx && this.passable(x + dx, z, raw)) return [x + dx, z];
    if (dz && this.passable(x, z + dz, raw)) return [x, z + dz];
    return [x, z];
  }

  /**
   * Pick a reachable spawn point around `desired` metres from the player, preferring
   * directions opposite (fx,fz) — i.e. behind them. Call setTarget(player) first.
   */
  pickSpawn(px, pz, fx, fz, desired, minD = 1.8) {
    if (!this.ok || this.targetCell < 0) return null;
    let best = -1, bestS = -Infinity, far = -1, farD = 0;
    for (let k = 0; k < this.dist.length; k++) {
      if (this.dist[k] < 0) continue;
      const x = this.centerX(k) - px, z = this.centerZ(k) - pz;
      const d = Math.hypot(x, z);
      if (d > farD) { farD = d; far = k; }
      if (d < minD) continue;
      const behind = -(x * fx + z * fz) / d;     // 1 = directly behind
      const s = behind * 2 - Math.abs(d - desired) * 0.5 + Math.random() * 0.4;
      if (s > bestS) { bestS = s; best = k; }
    }
    const k = best >= 0 ? best : far;
    return k >= 0 ? { x: this.centerX(k), z: this.centerZ(k) } : null;
  }

  /**
   * Cell counts for diagnostics:
   *   obstacle  — cells occupied by a wall / furniture / mesh point
   *   blocked   — cells the monster's centre may not enter (obstacles inflated + outside the floor)
   *   walkable  — cells it may enter
   *   reachable — walkable cells connected to the current target (needs setTarget)
   */
  counts() {
    if (!this.ok) return { obstacle: 0, blocked: 0, walkable: 0, reachable: 0, total: 0 };
    let obstacle = 0, blocked = 0, reachable = 0;
    const n = this.raw.length;
    for (let k = 0; k < n; k++) {
      if (this.raw[k] === OBSTACLE) obstacle++;
      if (this.block[k]) blocked++;
      if (this.dist[k] >= 0) reachable++;
    }
    return { obstacle, blocked, walkable: n - blocked, reachable, total: n };
  }

  /** Cell indices of raw obstacles — for debug drawing. */
  obstacleCells() {
    const out = [];
    if (this.ok) for (let k = 0; k < this.raw.length; k++) if (this.raw[k] === OBSTACLE) out.push(k);
    return out;
  }
}
