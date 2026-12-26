// Shared math helpers, deterministic RNG and value noise.

export const TAU = Math.PI * 2;
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smooth = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
export const damp = (a, b, rate, dt) => b + (a - b) * Math.exp(-rate * dt);
export function angleDiff(a, b) {
  let d = (b - a) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
}

// Mulberry32 seeded RNG so the world is identical every visit.
export function makeRng(seed) {
  let s = seed >>> 0;
  const r = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  r.range = (a, b) => a + (b - a) * r();
  r.int = (a, b) => Math.floor(a + (b - a + 1) * r());
  r.pick = (arr) => arr[Math.floor(r() * arr.length)];
  return r;
}

function hash2(x, y) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function hash3(x, y, z) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(z | 0, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function noise2(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi), b = hash2(xi + 1, yi), c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
  return lerp(lerp(a, b, u), lerp(c, d, u), v) * 2 - 1;
}
export function noise3(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  const l = (dz) =>
    lerp(
      lerp(hash3(xi, yi, zi + dz), hash3(xi + 1, yi, zi + dz), u),
      lerp(hash3(xi, yi + 1, zi + dz), hash3(xi + 1, yi + 1, zi + dz), u),
      v
    );
  return lerp(l(0), l(1), w) * 2 - 1;
}
export function fbm2(x, y, oct = 4) {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < oct; i++) {
    s += a * noise2(x * f, y * f);
    f *= 2.03;
    a *= 0.5;
  }
  return s;
}

// distance from point to segment (2D) — returns squared distance and t via out
export function distSeg(px, pz, ax, az, bx, bz, out) {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz || 1;
  let t = ((px - ax) * dx + (pz - az) * dz) / l2;
  t = clamp(t, 0, 1);
  const cx = ax + dx * t, cz = az + dz * t;
  if (out) out.t = t;
  return Math.hypot(px - cx, pz - cz);
}

export const LAPTOP_CODE_ALPHABET = '0123456789';
export function makeLaptopCode(len = 6) {
  // Rejection sampling: 256 = 25*10 + 6, so bytes 250..255 would favour digits 0-5; accept only b < 250.
  let s = '';
  while (s.length < len) {
    for (const b of crypto.getRandomValues(new Uint8Array(len * 2))) {
      if (b < 250 && s.length < len) s += LAPTOP_CODE_ALPHABET[b % 10];
    }
  }
  return s;
}

// Computer registry ("existent computers"). Only the ENTER LAPTOP view creates computers for now.
// Persisted as JSON [{code, server}] under COMPUTERS_KEY; `storage` is localStorage (or a stand-in).
export const COMPUTERS_KEY = 'mrh-computers';
export function loadComputers(storage) {
  let list;
  try { list = JSON.parse(storage.getItem(COMPUTERS_KEY) || '[]'); } catch (_) { list = []; }
  if (!Array.isArray(list)) return [];
  // Legacy (shadow90) alphanumeric codes can never be entered or matched with digit slots: drop them.
  return list.filter((c) => c && typeof c.code === 'string' && /^\d{6}$/.test(c.code) && Number.isInteger(c.server));
}
// The laptop view's one stable computer: the first registered one, or a new one only when the
// registry is empty. Repeated calls (and reloads) always return the same code + server number.
export function laptopComputer(storage, rand = Math.random) {
  return loadComputers(storage)[0] || registerComputer(storage, makeLaptopCode(), rand);
}
export function findComputer(storage, code) {
  return loadComputers(storage).find((c) => c.code === code) || null;
}
// Returns the computer for `code`, creating it (stable random 4-digit server number, unique in the
// registry) if it does not exist yet. An existing code is reused as-is: never duplicated or renumbered.
export function registerComputer(storage, code, rand = Math.random) {
  const list = loadComputers(storage);
  const hit = list.find((c) => c.code === code);
  if (hit) return hit;
  const used = new Set(list.map((c) => c.server));
  let server;
  do server = 1000 + Math.floor(rand() * 9000); while (used.has(server) && used.size < 9000);
  const comp = { code, server };
  list.push(comp);
  storage.setItem(COMPUTERS_KEY, JSON.stringify(list));
  return comp;
}
// Mirror a server-known computer (code + its server number) into the local registry.
export function mirrorComputer(storage, comp) {
  const list = loadComputers(storage);
  if (list.some((c) => c.code === comp.code)) return;
  list.push({ code: comp.code, server: comp.server });
  storage.setItem(COMPUTERS_KEY, JSON.stringify(list));
}
// Server registry (server.py /computers). `fetchFn` is fetch (or a stub). Never throws.
export function pushComputers(fetchFn, comps) {
  for (const c of comps) {
    try {
      Promise.resolve(fetchFn('/computers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: c.code, server: c.server }),
      })).catch(() => {});
    } catch (_) { /* silent: localStorage stays the mirror */ }
  }
}
// -> { found: true, server } | { found: false } | { error: true } (network/HTTP failure: NOT a wrong code)
export async function remoteFindComputer(fetchFn, code) {
  try {
    const res = await fetchFn('/computers?code=' + encodeURIComponent(code));
    if (!res.ok) return { error: true };
    const j = await res.json();
    if (j && j.found === true && Number.isInteger(j.server)) return { found: true, server: j.server };
    return { found: false };
  } catch (_) { return { error: true }; }
}
// Code entry: cycle one slot's character through LAPTOP_CODE_ALPHABET (dir +1 / -1, wraps).
export function cycleCodeChar(ch, dir) {
  const n = LAPTOP_CODE_ALPHABET.length;
  const i = Math.max(0, LAPTOP_CODE_ALPHABET.indexOf(ch));
  return LAPTOP_CODE_ALPHABET[(i + dir + n) % n];
}
// Connect validation. `connected` is the session-only Map code -> connection. Unknown code:
// { ok: false } and nothing changes. Known code: { ok: true, computer, already } where `already`
// means a connection (and its screen panel) exists, so the caller must not spawn another.
export function connectComputer(connected, storage, code) {
  const computer = findComputer(storage, code);
  if (!computer) return { ok: false };
  return { ok: true, computer, already: connected.has(code) };
}
