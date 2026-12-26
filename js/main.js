// HOME INVASION — Mixed Reality horror for Meta Quest (WebXR, three.js)
//
// Rig:   scene ─ dolly (Group) ─ camera (HMD pose is applied relative to dolly)
//                              ├ controller grips
// The monster chases the *camera's world position* (your real head, plus any
// stick locomotion), so physically walking away matters as much as the stick.
//
// Room sensing: on Quest the session asks for plane-detection / mesh-detection.
// Detected floor, walls and furniture become a nav grid in *room space* (the XR
// reference space = the dolly's local space). The monster walks on the detected
// floor, can't pass through walls or your couch, and paths around them to reach you.
// Note: stick locomotion moves you relative to the real room too, so if you slide,
// the room "comes with you" and the monster is re-constrained to wherever it now is.

import * as THREE from 'three';
import { RoomSense } from '#room';
import { FLASH, shadowFov, receiverShaders, scaledCone, coneOnChange } from '#flashlight';
import { serializeScan } from '#scandump';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { plantPhases, stanceSpeed, speedToTimeScale, crossedPlant, contactShadow } from '#gait';
import { laptopComputer, connectComputer, cycleCodeChar, LAPTOP_CODE_ALPHABET, loadComputers, mirrorComputer, pushComputers, remoteFindComputer } from '#util';

// Build tag of the code that is actually running (index.html loads main.js?v=<tag>).
const BUILD = new URL(import.meta.url).searchParams.get('v') || 'unversioned';

// ───────────────────────────── config ─────────────────────────────
const CFG = {
  // locomotion
  moveSpeed: 2.0,          // m/s at full stick
  accel: 10,               // velocity smoothing when pushing the stick
  decel: 14,               // smoothing when releasing (stops quick, no ice-skating)
  deadzone: 0.15,
  responseCurve: 1.4,      // >1 = finer control near the center of the stick
  snapAngle: THREE.MathUtils.degToRad(30),
  snapPress: 0.7,          // stick must pass this to fire a snap
  snapRelease: 0.3,        // ...and return under this before the next one
  // monster
  startSpeed: 0.55,        // m/s
  maxSpeed: 1.35,
  speedRampPerSec: 0.012,  // gets faster the longer you survive
  lurchChance: 0.18,       // chance per second of a sudden burst
  lurchMul: 2.3,
  catchDistance: 0.5,      // horizontal metres HMD ↔ monster
  spawnDistance: 6,
  leashDistance: 14,       // farther than this + out of view = it relocates elsewhere in the house
  stride: 0.7,             // metres per footstep
  stuckRespawn: 6,         // s without progress (and out of view) → relocate to a reachable spot
  roomCaptureDelay: 3,     // s with no scan data before asking Quest to run room setup
  desktopEyeHeight: 1.6,
};

const UP = new THREE.Vector3(0, 1, 0);
const clamp = THREE.MathUtils.clamp;
const rand = (a, b) => a + Math.random() * (b - a);
const lerpAngle = (a, b, t) => {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
};

// ───────────────────────────── renderer / scene ─────────────────────────────
let renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, stencil: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.setClearColor(0x000000, 0);          // transparent → passthrough shows through
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.05, 100);
camera.position.y = CFG.desktopEyeHeight;

const dolly = new THREE.Group();
dolly.add(camera);
scene.add(dolly);

// Render layers (PIXEL SIZE). Everything 3D (room, monster, hands, beam, darkness) is on
// layer 0 and is what gets pixelated; the head-locked canvas panels (HUD, settings) are on
// LAYER_UI and always draw sharp at full resolution in the final pass. Layers 1 and 2 are
// owned by WebXRManager (left/right eye); the pixel composite quads use 1, 2 (VR) and 5 (desktop).
const LAYER_WORLD = 0, LAYER_UI = 6, LAYER_PIX_DESK = 5, LAYER_PIX_EYE_L = 1, LAYER_PIX_EYE_R = 2;
const MASK_STOCK = (1 << LAYER_WORLD) | (1 << LAYER_UI);            // 100%: draw world + panels in the one final pass (exactly stock)
const MASK_WORLD = 1 << LAYER_WORLD;                                // low-res world pass
const MASK_PIXEL_FINAL = (1 << LAYER_PIX_DESK) | (1 << LAYER_UI);   // pixel mode final pass: composite quad + sharp panels only
camera.layers.mask = MASK_STOCK;

scene.add(new THREE.HemisphereLight(0x8a96a8, 0x120000, 0.7));
const key = new THREE.DirectionalLight(0xffffff, 0.35);
key.position.set(2, 4, 1);
scene.add(key);

// VR / desktop only: a floor so you're not floating in a void.
const vrEnv = new THREE.Group();
vrEnv.add(new THREE.GridHelper(60, 60, 0x551111, 0x221010));
scene.add(vrEnv);
const VR_BG = new THREE.Color(0x040404);

function setPassthrough(on) {
  vrEnv.visible = !on;
  scene.background = on ? null : VR_BG;
  scene.fog = on ? null : new THREE.FogExp2(0x040404, 0.09);
}
setPassthrough(false);

// Rendered-vs-caster classification: RENDERED content (the monster, the hand blocks) is registered here and is the
// ONLY thing FLICKER / PIXEL BLUR / EDGE BLUR touch. Everything else (furniture-class occluders = strictly
// shadow-casting / occlusion geometry) is a CASTER and EXEMPT (pixel mask g channel, see _maskSyncRoom).
// Future rendered content: registerRendered(root[, isActive]) once; future occluder-only geometry just stays a
// room occluder (_isFurn). No shader / pipeline change needed.
const renderedRoots = [];
function registerRendered(root, isActive) { renderedRoots.push({ root, isActive: isActive || null }); }
// Draw bands (room.js _addOcc): hand blocks (-400) draw before ALL depth-only occluders, so nothing covers them.
// The monster (-200) draws after the room-scale MAP mesh (-300, hides him) but before small object BLOCKS (-100,
// never cover him). (Occluders still write depth afterwards for everything drawn later: beam, overlays.)
const ORDER_HANDS = -400, ORDER_MONSTER = -200;
function setRenderOrder(root, order) { root.traverse((o) => { if (o.isMesh) o.renderOrder = order; }); }

// Controller grips — small markers so you can see your hands in VR mode.
// Keyed by handedness so the flashlight can follow the right controller.
const grips = new Map();
for (let i = 0; i < 2; i++) {
  const grip = renderer.xr.getControllerGrip(i);
  grip.add(new THREE.Mesh(
    new THREE.BoxGeometry(0.04, 0.03, 0.1),
    new THREE.MeshStandardMaterial({ color: 0x333333 }),
  ));
  dolly.add(grip);
  setRenderOrder(grip, ORDER_HANDS);
  registerRendered(grip);   // hand blocks: rendered, get the pixel FX
  grip.addEventListener('connected', (e) => { grips.set(e.data.handedness, grip); });
  grip.addEventListener('disconnected', (e) => { grips.delete(e.data.handedness); });
}
// Target-ray (pointing) spaces — the flashlight aims along these so the beam goes
// where the controller points (grip space -Z runs along the handle, tilted down).
const aims = new Map();
for (let i = 0; i < 2; i++) {
  const aim = renderer.xr.getController(i);
  dolly.add(aim);
  aim.addEventListener('connected', (e) => { aims.set(e.data.handedness, aim); });
  aim.addEventListener('disconnected', (e) => { aims.delete(e.data.handedness); });
}

// ───────────────────────────── head-locked UI ─────────────────────────────
// DOM isn't visible in XR, so we use a canvas texture parented to the camera.
const hud = (() => {
  const cv = document.createElement('canvas');
  cv.width = 1024; cv.height = 512;
  const g = cv.getContext('2d');
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.8, 0.4),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false }),
  );
  mesh.position.set(0, -0.02, -1);
  mesh.renderOrder = 1000;
  mesh.layers.set(LAYER_UI);
  mesh.visible = false;
  camera.add(mesh);

  let timer = 0;
  return {
    show(title, sub = '', hint = '', { panel = true, duration = 0 } = {}) {
      g.clearRect(0, 0, 1024, 512);
      if (panel) {
        g.fillStyle = 'rgba(0,0,0,0.78)';
        g.fillRect(0, 0, 1024, 512);
        g.strokeStyle = '#8a0000'; g.lineWidth = 6;
        g.strokeRect(8, 8, 1008, 496);
      }
      g.textAlign = 'center';
      g.fillStyle = '#d40000';
      g.shadowColor = '#ff0000'; g.shadowBlur = 30;
      g.font = 'bold 120px Georgia, serif';
      g.fillText(title, 512, 210);
      g.shadowBlur = 0;
      g.fillStyle = '#eee'; g.font = '44px Georgia, serif';
      g.fillText(sub, 512, 310);
      g.fillStyle = '#999'; g.font = 'italic 34px Georgia, serif';
      g.fillText(hint, 512, 400);
      tex.needsUpdate = true;
      mesh.visible = true;
      timer = duration;
    },
    hide() { mesh.visible = false; timer = 0; },
    update(dt) { if (timer > 0 && (timer -= dt) <= 0) mesh.visible = false; },
  };
})();

// Red "blood" vignette sphere around the head: floods on the death scare only (no proximity pulse).
const bloodMat = new THREE.MeshBasicMaterial({
  color: 0x8a0000, transparent: true, opacity: 0,
  side: THREE.BackSide, depthTest: false, depthWrite: false,
});
const blood = new THREE.Mesh(new THREE.SphereGeometry(0.2, 16, 12), bloodMat);
blood.renderOrder = 999;
camera.add(blood);

// ───────────────────────────── audio (all procedural) ─────────────────────────────
const listener = new THREE.AudioListener();
camera.add(listener);

class HorrorAudio {
  constructor(listener) {
    const ctx = this.ctx = listener.context;
    this.started = false;

    // Shared output for non-spatial sounds, with a limiter so the scare doesn't clip.
    this.comp = ctx.createDynamicsCompressor();
    this.comp.threshold.value = -10; this.comp.ratio.value = 12;
    this.comp.connect(ctx.destination);
    this.master = ctx.createGain();
    this.master.gain.value = 0.9;
    this.master.connect(this.comp);

    // 2s white noise buffer reused by everything.
    const len = ctx.sampleRate * 2;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;

    // Spatial voice of the monster (footsteps, growls). Added to the monster mesh later.
    this.voice = new THREE.PositionalAudio(listener);
    this.voiceBus = ctx.createGain();
    this.voice.setNodeSource(this.voiceBus);
    this.voice.setRefDistance(1.2);
    this.voice.setRolloffFactor(1.6);
    this.voice.setDistanceModel('inverse');
    this.voice.panner.panningModel = 'HRTF';

    this.tension = 0;
    this.heartTimer = 1;
    this.growlTimer = 6;
  }

  noiseSrc(loop = false) {
    const s = this.ctx.createBufferSource();
    s.buffer = this.noise; s.loop = loop;
    return s;
  }

  start() {
    if (this.started) return;
    this.started = true;
    const ctx = this.ctx, t = ctx.currentTime;

    // Drone: detuned low saws + sub sine through a resonant, slowly swept lowpass.
    this.droneFilter = ctx.createBiquadFilter();
    this.droneFilter.type = 'lowpass';
    this.droneFilter.frequency.value = 160;
    this.droneFilter.Q.value = 7;
    this.droneGain = ctx.createGain();
    this.droneGain.gain.setValueAtTime(0, t);
    this.droneGain.gain.linearRampToValueAtTime(0.22, t + 4);
    this.droneFilter.connect(this.droneGain).connect(this.master);

    for (const [type, f] of [['sawtooth', 55], ['sawtooth', 55.6], ['sawtooth', 82.7], ['sine', 41.2]]) {
      const o = ctx.createOscillator();
      o.type = type; o.frequency.value = f;
      const g = ctx.createGain(); g.gain.value = type === 'sine' ? 0.8 : 0.35;
      o.connect(g).connect(this.droneFilter);
      o.start();
    }
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.07;
    const lfoAmt = ctx.createGain(); lfoAmt.gain.value = 70;
    lfo.connect(lfoAmt).connect(this.droneFilter.frequency);
    lfo.start();

    // Air: band-passed noise, like wind in a vent.
    const air = this.noiseSrc(true);
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 450; bp.Q.value = 0.8;
    this.airGain = ctx.createGain(); this.airGain.gain.value = 0.035;
    air.connect(bp).connect(this.airGain).connect(this.master);
    air.start();
    const lfo2 = ctx.createOscillator(); lfo2.frequency.value = 0.13;
    const lfo2Amt = ctx.createGain(); lfo2Amt.gain.value = 250;
    lfo2.connect(lfo2Amt).connect(bp.frequency);
    lfo2.start();
  }

  // 0 = far away, 1 = it's on top of you.
  setTension(t, dt) {
    if (!this.started) return;
    this.tension = t;
    const now = this.ctx.currentTime;
    this.droneFilter.frequency.setTargetAtTime(160 + t * 650, now, 0.3);
    this.droneGain.gain.setTargetAtTime(0.22 + t * 0.25, now, 0.3);

    if (t > 0.15) {
      this.heartTimer -= dt;
      if (this.heartTimer <= 0) {
        this.heartbeat(0.25 + t * 0.6);
        this.heartTimer = THREE.MathUtils.lerp(1.1, 0.38, t);
      }
    }
    this.growlTimer -= dt;
    if (this.growlTimer <= 0) {
      this.growl();
      this.growlTimer = rand(5, 11) * (1 - t * 0.5);
    }
  }

  // MONSTER OFF: drop back to the idle bed (no heartbeat / growl scheduling, tension 0).
  quiet() {
    if (!this.started) return;
    this.tension = 0;
    const now = this.ctx.currentTime;
    this.droneFilter.frequency.setTargetAtTime(160, now, 0.3);
    this.droneGain.gain.setTargetAtTime(0.22, now, 0.3);
  }

  thump(dest, when, f0, f1, dur, vol) {
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(f0, when);
    o.frequency.exponentialRampToValueAtTime(f1, when + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(vol, when + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    o.connect(g).connect(dest);
    o.start(when); o.stop(when + dur + 0.05);
  }

  footstep() {
    if (!this.started) return;
    const ctx = this.ctx, t = ctx.currentTime;
    this.thump(this.voiceBus, t, 95, 38, 0.28, 1.0);
    // Wet, dragging scrape
    const n = this.noiseSrc();
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = rand(500, 900);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.5, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + rand(0.15, 0.3));
    n.connect(lp).connect(g).connect(this.voiceBus);
    n.start(t, rand(0, 1.5), 0.4);
  }

  heartbeat(vol) {
    const t = this.ctx.currentTime;
    this.thump(this.master, t, 60, 35, 0.16, vol);
    this.thump(this.master, t + 0.18, 55, 32, 0.2, vol * 0.75);
  }

  growl() {
    if (!this.started) return;
    const ctx = this.ctx, t = ctx.currentTime, dur = rand(1.2, 2.2);
    const n = this.noiseSrc();
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 4;
    bp.frequency.setValueAtTime(rand(180, 260), t);
    bp.frequency.linearRampToValueAtTime(rand(90, 140), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(1.6, t + 0.3);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    // Tremolo for a rattling throat.
    const trem = ctx.createOscillator(); trem.frequency.value = rand(18, 30);
    const tremAmt = ctx.createGain(); tremAmt.gain.value = 0.6;
    const tremGain = ctx.createGain(); tremGain.gain.value = 0.6;
    trem.connect(tremAmt).connect(tremGain.gain);
    n.connect(bp).connect(g).connect(tremGain).connect(this.voiceBus);
    n.start(t, 0, dur + 0.1); trem.start(t); trem.stop(t + dur + 0.1);
  }

  jumpscare() {
    const ctx = this.ctx, t = ctx.currentTime;
    const out = ctx.createGain(); out.gain.value = 1.0;
    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) { const x = i / 512 - 1; curve[i] = (1 + 40) * x / (1 + 40 * Math.abs(x)); }
    shaper.curve = curve;
    shaper.connect(out).connect(this.master);

    // Dissonant screaming cluster, sweeping up.
    for (const f of [220, 233, 311, 466, 698]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth';
      o.frequency.setValueAtTime(f, t);
      o.frequency.exponentialRampToValueAtTime(f * 1.6, t + 0.25);
      o.frequency.exponentialRampToValueAtTime(f * 0.7, t + 1.8);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.25, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 1.9);
      o.connect(g).connect(shaper);
      o.start(t); o.stop(t + 2);
    }
    // Noise blast
    const n = this.noiseSrc();
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 700;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(1.2, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 1.4);
    n.connect(hp).connect(ng).connect(this.master);
    n.start(t);
    // Sub hit
    this.thump(this.master, t, 80, 25, 1.2, 1.0);
  }
}

const audio = new HorrorAudio(listener);

// ───────────────────────────── monster ─────────────────────────────
const MON_LIGHT_K = 1.6;                           // light scale on the owner ratio top:side = 1.6 (0.8:0.5); was 3, then 1.8 (mid ~38-48/255, trousers ~21); 1.6 = mid ~34-43, trousers ~18 (floors: >=25 / >=15)
const MON_TOP_LIGHT = 0.8 * MON_LIGHT_K, MON_SIDE_LIGHT = 0.5 * MON_LIGHT_K;   // 1.28 / 0.8
const MON_SCALE = 0.95;                            // uniform scale on monster.root: ~1.9 m native -> ~1.8 m (child lights/voice/face scale with it; intensities don't)
const MON_SHADOW_FOOT_K = 1.6;                     // contact-shadow radius = this x foot length (ankle->toe, measured at load)
const MON_SHADOW_MAX_OPACITY = 0.55;               // darkest a planted foot's shadow gets
const MON_SHADOW_SOFT = 0.5;                       // lifted foot's shadow grows by up to this fraction (softer/larger)
const MON_SHADOW_LIFT = 0.004;                     // m above the floor (no z-fight); polygonOffset helps against the scan floor
const MON_ROUGHNESS = 1.0;                         // fully matte: no specular sheen on skin/jacket
const MON_SELF_SHADOW_K = 0.45;                    // contact disc radius = this x foot length (diameter ~0.9 x foot length: covers the sole/contact area)
const MON_SELF_SHADOW_HEIGHT = 0.3;                // disc sits at this fraction of the resting ankle height above the floor (low: shoe sole region + floor at contact read through it)
const MON_SELF_SHADOW_MAX_OPACITY = 0.45;          // <= MON_SHADOW_MAX_OPACITY
const MON_SELF_SHADOW_ORDER = 5;                   // renderOrder above the floor discs (ORDER_MONSTER - 10), still below the monster's own bits
const MON_SHADOW_FALLOFF = 1.0;                    // fraction of the clip's max foot lift over which the shadow fades out (1 = fully gone at the highest lift)
const MON_GLB = `assets/monster_man.glb?v=${BUILD}`;   // build-tagged so the Quest browser cache can't hold a stale asset
const MON_CLIP_SAMPLES = 64;                       // clip probe resolution (foot plants + implied ground speed)
const MON_MIN_SPEED = 0.05;                        // m/s below which the walk pauses (hold pose, no marching in place)
const MON_SCRAMBLE = 1.8;                          // frantic close-range grab: clip played this much faster
// LIGHTING settings tab (shadow99): stored side/top intensity + color override the MON_*_LIGHT defaults at runtime.
const MON_LIGHT_COLORS = [['WHITE', 0xffffff], ['WARM', 0xffc890], ['COOL', 0xb4d2ff], ['RED', 0xff3030], ['GREEN', 0x30ff50], ['BLUE', 0x3050ff]];   // index 0 = the rig's color today (white)
const MON_LIGHT_MAX = 4.0;                         // brightness range 0.0..4.0, step 0.1
function loadMonLight(storage) {
  const num = (k, def) => { const v = parseFloat(storage.getItem(k)); return Number.isFinite(v) && v >= 0 && v <= MON_LIGHT_MAX ? Math.round(v * 10) / 10 : def; };
  const ci = MON_LIGHT_COLORS.findIndex(c => c[0] === storage.getItem('mrh-light-color'));
  return { side: num('mrh-light-side', MON_SIDE_LIGHT), top: num('mrh-light-top', MON_TOP_LIGHT), color: ci < 0 ? 0 : ci };
}
let monLight = loadMonLight(localStorage);
function applyMonsterLight(rig) {                  // rig = [top, side, side]; one color for the whole rig
  rig[0].intensity = monLight.top;
  rig[1].intensity = rig[2].intensity = monLight.side;
  for (let i = 0; i < rig.length; i++) rig[i].color.setHex(MON_LIGHT_COLORS[monLight.color][1]);
}
const _ssV = new THREE.Vector3(), _ssV2 = new THREE.Vector3();   // per-frame shadow sync scratch (no allocations in the frame loop)

// Rigged realistic man (GLB, Mixamo skeleton, one in-place limp-walk loop). Facing +Z, feet at y=0, ~1.9 m native.
class Monster {
  constructor() {
    this.root = new THREE.Group();
    this.ready = false;
    // Natural-light rig, parented so it travels with him (invisible root => lights skipped). Lights + targets live in root space.
    this.rig = [[MON_TOP_LIGHT, 0, 3, 0], [MON_SIDE_LIGHT, -3, 1, 0], [MON_SIDE_LIGHT, 3, 1, 0]].map(([k, x, y, z]) => {
      const l = new THREE.DirectionalLight(0xffffff, k);
      l.position.set(x, y, z);
      l.target.position.set(0, 1, 0);
      this.root.add(l, l.target);
      return l;
    });
    applyMonsterLight(this.rig);   // stored LIGHTING settings override the defaults above

    // Scare-anchor alignment point; re-parented onto the head bone once the model has loaded.
    this.face = new THREE.Object3D();
    this.face.position.set(0, 1.7, 0.1);
    this.root.add(this.face);

    this.root.add(audio.voice);
    audio.voice.position.y = 1.6;   // native chest/head height; child of the scaled root, so it lands at 1.6 * MON_SCALE in the world
    this.root.scale.setScalar(MON_SCALE);
    this.shadows = [];       // two floor decals (scene children, NOT under the scaled root, NOT registered rendered/caster)
    this.feetBones = [];     // [[foot, toe|null], ...]
    this.footLen = 0.15;     // m, world (scaled); replaced by the probe
    this.footRest = 0;       // m, lowest foot-bone height above the floor over the clip
    this.footLift = 0.1;     // m, max foot-bone rise over the clip

    this.mixer = null;
    this.selfShadows = [];
    this.action = null;
    this.clipSpeed = 0;      // ground speed (m/s) the clip implies at timeScale 1
    this.plants = [];        // loop phases [0,1) where a foot lands
    this.scale = 0;          // smoothed mixer timeScale
    this.lastPhase = 0;
    this.reach = 0;
  }

  // Async, never throws: on failure he just stays hidden (monster defaults OFF, boot must not hang).
  async load() {
    try {
      const gltf = await new GLTFLoader().loadAsync(MON_GLB);
      const model = gltf.scene;
      const bones = {};
      model.traverse((o) => {
        if (o.isBone) bones[o.name.replace('mixamorig:', 'mixamorig')] = o;   // GLTFLoader strips ':' from node names
        if (o.isMesh) {
          o.frustumCulled = false;   // animated: the bind-pose bounds would cull him
          for (const m of [].concat(o.material)) {
            m.roughnessMap = null; m.metalnessMap = null;   // baked metallicRoughness texture MULTIPLIES the scalar: strip it so roughness=1 is real
            m.roughness = MON_ROUGHNESS; m.metalness = 0;
            if ('envMapIntensity' in m) m.envMapIntensity = 0;
            if (m.specularIntensity !== undefined) m.specularIntensity = 0;
            m.needsUpdate = true;
          }
        }
      });
      this.root.add(model);
      setRenderOrder(this.root, ORDER_MONSTER);
      const head = bones.mixamorigHead;
      if (head) { head.add(this.face); this.face.position.set(0, 0.1, 0.1); }
      const clip = gltf.animations[0];
      this.mixer = new THREE.AnimationMixer(model);
      this.action = this.mixer.clipAction(clip);
      this.action.play();
      this._probe(model, bones, clip.duration);
      this._makeShadows(bones);
      this.ready = true;
    } catch (e) {
      console.warn('monster model failed to load; he stays hidden', e);
    }
  }

  // Sample the clip once: foot plants (footstep phases) and the ground speed it implies.
  _probe(model, bones, dur) {
    const feet = [bones.mixamorigLeftFoot, bones.mixamorigRightFoot].filter(Boolean);
    const n = MON_CLIP_SAMPLES, v = new THREE.Vector3();
    this.root.updateMatrixWorld(true);
    const inv = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const ys = feet.map(() => new Array(n)), zs = feet.map(() => new Array(n));
    let yLo = Infinity, yHi = -Infinity;
    for (let i = 0; i < n; i++) {
      this.mixer.setTime(dur * i / n);
      model.updateMatrixWorld(true);
      feet.forEach((f, k) => { f.getWorldPosition(v).applyMatrix4(inv); ys[k][i] = v.y; zs[k][i] = v.z; yLo = Math.min(yLo, v.y); yHi = Math.max(yHi, v.y); });
    }
    if (feet.length) { this.footRest = yLo * MON_SCALE; this.footLift = Math.max((yHi - yLo) * MON_SCALE, 0.02); }
    this.plants = feet.flatMap((_, k) => plantPhases(ys[k])).sort((a, b) => a - b);
    const sp = feet.map((_, k) => stanceSpeed(ys[k], zs[k], dur / n));
    this.clipSpeed = sp.length ? sp.reduce((a, b) => a + b, 0) / sp.length : 0;
    if (!(this.clipSpeed > 0.1)) this.clipSpeed = CFG.stride / 0.5;   // degenerate probe: fall back to a sane gait
    else this.clipSpeed *= MON_SCALE;   // probed in native root units; the scaled body covers MON_SCALE x that per clip second
    this.mixer.setTime(0);
    this.lastPhase = 0;
  }

  // Two soft contact discs, one per foot. World-space scene children so root scaling never touches them.
  _makeShadows(bones) {
    const pairs = [['mixamorigLeftFoot', 'mixamorigLeftToeBase'], ['mixamorigRightFoot', 'mixamorigRightToeBase']];
    this.feetBones = pairs.map(([f, t]) => [bones[f], bones[t] || null]).filter(([f]) => f);
    this.selfShadows = [];
    if (!this.feetBones.length) return;
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    this.root.updateMatrixWorld(true);
    const [f0, t0] = this.feetBones[0];
    if (t0) { f0.getWorldPosition(a); t0.getWorldPosition(b); this.footLen = Math.max(a.distanceTo(b), 0.05); }
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d'), grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, 'rgba(0,0,0,1)'); grad.addColorStop(0.45, 'rgba(0,0,0,0.6)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad; g.fillRect(0, 0, 64, 64);
    const tex = new THREE.CanvasTexture(c);
    const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);   // flat, facing up
    for (let i = 0; i < this.feetBones.length; i++) {
      const mat = new THREE.MeshBasicMaterial({ map: tex, color: 0x000000, transparent: true, depthWrite: false, fog: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      const m = new THREE.Mesh(geo, mat);
      m.frustumCulled = false;
      m.visible = false;
      m.renderOrder = ORDER_MONSTER - 10;   // transparent pass: after the opaque floor/occluder depth, before the monster's transparent bits
      scene.add(m);   // deliberately NOT registerRendered / not in the occluder group: no beam glow, no pixel FX
      this.shadows.push(m);
    }
    // Self contact discs: one horizontal quad per foot, low near the sole (depth-tested, no depth write) so the shoe's lower
    // region and the floor at contact are darkened through it. Synced to the foot bone every frame (never lags).
    for (let i = 0; i < this.feetBones.length; i++) {
      const mat = new THREE.MeshBasicMaterial({ map: tex, color: 0x000000, transparent: true, depthTest: true, depthWrite: false, fog: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
      const m = new THREE.Mesh(geo, mat);
      m.frustumCulled = false; m.visible = false;
      m.renderOrder = ORDER_MONSTER - 10 + MON_SELF_SHADOW_ORDER;
      scene.add(m);   // NOT registerRendered / not in the occluder group: no beam glow, no pixel FX
      this.selfShadows.push(m);
    }
  }

  // Per frame: contact discs follow the foot bone in x/z, sit at a low fixed height; same lift curve as the floor discs.
  syncSelfShadows() {
    const show = this.ready && this.root.visible;
    const p = _ssV, b = _ssV2;
    for (let i = 0; i < this.selfShadows.length; i++) {
      const m = this.selfShadows[i];
      m.visible = show;
      if (!show) continue;
      const fb = this.feetBones[i], f = fb[0], t = fb[1];
      f.getWorldPosition(p);
      const floor = this.root.position.y;
      const h = Math.max(p.y - floor - this.footRest, 0);
      if (t) { t.getWorldPosition(b); p.x = (p.x + b.x) * 0.5; p.z = (p.z + b.z) * 0.5; }   // midway ankle->toe
      const { opacity, size } = contactShadow(h, this.footLift * MON_SHADOW_FALLOFF, MON_SHADOW_SOFT);
      m.position.set(p.x, floor + Math.max(this.footRest, 0) * MON_SELF_SHADOW_HEIGHT, p.z);
      m.scale.setScalar(this.footLen * MON_SELF_SHADOW_K * 2 * size);
      m.material.opacity = MON_SELF_SHADOW_MAX_OPACITY * opacity;
    }
  }

  // Per frame: pin each disc under its foot (world space, floor = root y), fade/grow with foot height.
  syncShadows() {
    const show = this.ready && this.root.visible;
    const a = _ssV, b = _ssV2;
    for (let i = 0; i < this.shadows.length; i++) {
      const m = this.shadows[i];
      m.visible = show;
      if (!show) continue;
      const fb = this.feetBones[i], f = fb[0], t = fb[1];
      f.getWorldPosition(a);
      if (t) { t.getWorldPosition(b); a.x = (a.x + b.x) * 0.5; a.z = (a.z + b.z) * 0.5; }   // centre between ankle and toe
      const floor = this.root.position.y;
      const h = Math.max(f.getWorldPosition(b).y - floor - this.footRest, 0);
      const { opacity, size } = contactShadow(h, this.footLift * MON_SHADOW_FALLOFF, MON_SHADOW_SOFT);
      m.position.set(a.x, floor + MON_SHADOW_LIFT, a.z);
      m.scale.setScalar(this.footLen * MON_SHADOW_FOOT_K * 2 * size);   // plane is 1 m wide: scale = diameter
      m.material.opacity = MON_SHADOW_MAX_OPACITY * opacity;
    }
  }

  // speed in m/s (real ground speed), dist to player in metres, dt in seconds; frantic = close-range grab scramble.
  animate(dt, speed, dist, frantic = false) {
    if (!this.ready) return;
    const target = frantic ? MON_SCRAMBLE : speedToTimeScale(speed, this.clipSpeed);
    this.scale += (target - this.scale) * (1 - Math.exp(-12 * dt));
    if (target === 0 && this.scale < 0.02) { this.scale = 0; return; }   // stationary: hold the pose
    this.mixer.update(dt * this.scale);
    const dur = this.action.getClip().duration;
    const phase = (this.action.time % dur) / dur;
    if (crossedPlant(this.lastPhase, phase, this.plants)) audio.footstep();
    this.lastPhase = phase;
  }
}

const monster = new Monster();
scene.add(monster.root);
monster.root.visible = false;
setRenderOrder(monster.root, ORDER_MONSTER);
registerRendered(monster.root, () => monsterOn);   // the main bad guy: rendered, gets the pixel FX
monster.load();                                    // async; skinned subtree gets its render order inside load()

// ───────────────────────────── room sensing ─────────────────────────────
const room = new RoomSense(dolly);
function toggleDebug() {
  room.setDebug(!room.debug);
  hud.show('', room.debug ? 'room overlay ON' : 'room overlay OFF', room.summary(), { panel: false, duration: 1.5 });
}

// ───────────────────────────── input ─────────────────────────────
const keys = new Set();
addEventListener('keydown', (e) => {
  keys.add(e.code);

  // Tab toggles the settings panel (desktop).
  if (e.code === 'Tab') {
    e.preventDefault();
    toggleSettingsPanel();
    return;
  }

  // While the panel is open, arrows/Enter drive the panel instead of the game.
  if (settingsPanelOpen) {
    if (settingsComputerKey(e)) return;   // tab row / COMPUTERS tab / code entry (MAIN rows below unchanged)
    if (e.code === 'ArrowUp' || e.code === 'ArrowDown') {
      settingsCursor = clamp(settingsCursor + (e.code === 'ArrowUp' ? -1 : 1), 0, SETTINGS_LAST_ROW);
      updateSettingsPanel();
      return;
    }
    if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
      if (settingsCursor === 1) {
        roomBrightness = Math.max(0, Math.min(100, roomBrightness + (e.code === 'ArrowRight' ? 1 : -1)));
        localStorage.setItem('mrh-room-brightness', String(roomBrightness));
        applyDarknessLevels();
        updateSettingsPanel();
      } else if (settingsCursor === 2) {
        maskStrength = Math.max(0, Math.min(100, maskStrength + (e.code === 'ArrowRight' ? 5 : -5)));
        localStorage.setItem('mrh-mask-strength', String(maskStrength));
        applyDarknessLevels();
        updateSettingsPanel();
      } else if (settingsCursor === 3) {
        flashFalloffFt = Math.max(1, Math.min(39, flashFalloffFt + (e.code === 'ArrowRight' ? 1 : -1)));
        localStorage.setItem('mrh-flash-dist', String(flashFalloffFt));
        updateSettingsPanel();
      } else if (settingsCursor === 4) {
        flashFade = Math.max(0, Math.min(100, flashFade + (e.code === 'ArrowRight' ? 5 : -5)));
        localStorage.setItem('mrh-flash-fade', String(flashFade));
        updateSettingsPanel();
      } else if (settingsCursor === 7) {
        beamGlowLevel = Math.max(0, Math.min(100, beamGlowLevel + (e.code === 'ArrowRight' ? 1 : -1)));
        localStorage.setItem('mrh-beam-glow', String(beamGlowLevel));
        updateBeamGlow();
        updateSettingsPanel();
      } else if (settingsCursor === 8) {
        flashOver = Math.max(0, Math.min(100, flashOver + (e.code === 'ArrowRight' ? 5 : -5)));
        localStorage.setItem('mrh-flash-over2', String(flashOver));
        if (flashlightOver) {
          flashlightOver.visible = flashlightMode && flashOver > 0;
        }
        updateSettingsPanel();
      } else if (settingsCursor === 9) {
        lightBlur = Math.max(0, Math.min(20, lightBlur + (e.code === 'ArrowRight' ? 1 : -1)));
        localStorage.setItem('mrh-light-blur', String(lightBlur));
        updateSettingsPanel();
      } else if (settingsCursor === 12) {
        beamDiameter = Math.max(0, Math.min(100, beamDiameter + (e.code === 'ArrowRight' ? 5 : -5)));
        localStorage.setItem('mrh-beam-diam', String(beamDiameter));
        updateBeamGlow();
        updateSettingsPanel();
      } else if (settingsCursor === 13) {
        lightDiameter = Math.max(0, Math.min(100, lightDiameter + (e.code === 'ArrowRight' ? 5 : -5)));
        localStorage.setItem('mrh-light-diam', String(lightDiameter));
        updateSettingsPanel();
      } else if (settingsCursor === 14) {
        innerBeamDiameter = Math.max(0, Math.min(100, innerBeamDiameter + (e.code === 'ArrowRight' ? 5 : -5)));
        localStorage.setItem('mrh-inner-beam-diam', String(innerBeamDiameter));
        updateBeamGlow();
        updateSettingsPanel();
      } else if (settingsCursor === 15) {
        innerLightDiameter = Math.max(0, Math.min(100, innerLightDiameter + (e.code === 'ArrowRight' ? 5 : -5)));
        localStorage.setItem('mrh-inner-light-diam', String(innerLightDiameter));
        updateSettingsPanel();
      } else if (settingsCursor === 18) {
        adjustPixelSize(e.code === 'ArrowRight' ? 1 : -1);
      } else if (settingsCursor === 19) {
        adjustPixelFlicker(e.code === 'ArrowRight' ? 1 : -1);
      } else if (settingsCursor === 20) {
        adjustPixelBlur(e.code === 'ArrowRight' ? 5 : -5);
      } else if (settingsCursor === 21) {
        adjustEdgeBlur(e.code === 'ArrowRight' ? 5 : -5);
      }
      return;
    }
    if (e.code === 'Enter') {
      if (settingsCursor === 0) toggleFlashlightMode();
      else if (settingsCursor === 5) {
        flashBeam = !flashBeam;
        localStorage.setItem('mrh-flash-beam', flashBeam ? '1' : '0');
        updateBeamGlow();
      } else if (settingsCursor === 6) {
        flashThruFurniture = !flashThruFurniture;
        localStorage.setItem('mrh-flash-thru2', flashThruFurniture ? '1' : '0');
      } else if (settingsCursor === 10) {
        blurDynOnly = !blurDynOnly;
        localStorage.setItem('mrh-blur-dyn', blurDynOnly ? '1' : '0');
      } else if (settingsCursor === 11) saveScan();
      else if (settingsCursor === 16) toggleMonster();
      else if (settingsCursor === 17) toggleBeamDebug();
      updateSettingsPanel();
      return;
    }
    if (e.code === 'Escape') toggleSettingsPanel();
    return;
  }

  if (e.code === 'KeyQ' || e.code === 'ArrowLeft') pendingSnap += 1;
  if (e.code === 'KeyE' || e.code === 'ArrowRight') pendingSnap -= 1;
  if (e.code === 'Space') pendingTrigger = true;

  if (e.code === "KeyF") toggleFlashlightMode();
  if (e.code === 'KeyG') toggleDebug();
});
addEventListener('keyup', (e) => keys.delete(e.code));
let pendingTrigger = false;
let pendingSnap = 0; // desktop only (keyboard is edge-triggered already)

// Flashlight mode variables
let flashlightMode = false;
const _storedMonster = localStorage.getItem('mrh-monster');
let monsterOn = _storedMonster === null ? false : _storedMonster === '1';   // MONSTER setting: OFF = no creature (render, AI, audio)
let flashlightModel = null;
let stencilWriter = null;    // writes stencil mask where light reaches
let beamGlow = null;         // visible glow effect
let darknessOverlay = null;  // darkness overlay with stencil test
let flashlightFlickerTime = 0;
let roomBrightness = +(localStorage.getItem('mrh-room-brightness') || 0);  // 0 = pitch black, 100 = fully lit
const _storedMask = localStorage.getItem('mrh-mask-strength');
let maskStrength = _storedMask === null ? 100 : Math.max(0, Math.min(100, +(_storedMask) || 0));  // % of darkness the light spot removes
const _storedDist = localStorage.getItem('mrh-flash-dist');
let flashFalloffFt = _storedDist === null ? 33 : Math.max(1, Math.min(39, Math.round(+(_storedDist) || 33)));  // flashlight falloff DISTANCE in feet (linear fade to black over it)
const _storedFade = localStorage.getItem('mrh-flash-fade');
let flashFade = _storedFade === null ? 30 : Math.max(0, Math.min(100, +(_storedFade) || 0));  // edge fade strength (0-100%)
const _storedBeam = localStorage.getItem('mrh-flash-beam');
let flashBeam = _storedBeam === null ? true : _storedBeam === '1';  // beam glow effect on/off
const _storedBeamDbg = localStorage.getItem('mrh-beam-debug');
let beamDebug = _storedBeamDbg === null ? false : _storedBeamDbg === '1';  // BEAM DEBUG: paint the beam with the lit-fraction colormap instead of BEAM_COLOR (default OFF)
const _storedThru = localStorage.getItem('mrh-flash-thru2');
let flashThruFurniture = _storedThru === null ? true : _storedThru === '1';  // ON: furniture is invisible to the flashlight (visual occlusion only)
const _storedBlur = localStorage.getItem('mrh-light-blur');
let lightBlur = _storedBlur === null ? 20 : Math.max(0, Math.min(20, Math.round(+(_storedBlur) || 20)));  // Gaussian blur strength for the vis field: higher = softer lit/unlit transition
const _storedBlurDyn = localStorage.getItem('mrh-blur-dyn');
let blurDynOnly = _storedBlurDyn === null ? false : _storedBlurDyn === '1';  // ON: the blur only softens the dynamic mesh (furniture); OFF: it softens everything
const _storedGlow = localStorage.getItem('mrh-beam-glow');
let beamGlowLevel = _storedGlow === null ? 4 : Math.max(0, Math.min(100, +(_storedGlow) || 0));  // beam visibility (0-100%)
const _storedOver = localStorage.getItem('mrh-flash-over2');
let flashOver = _storedOver === null ? 5 : Math.max(0, Math.min(100, Math.round(+(_storedOver) || 0)));  // over reach: white core ends at this % of the falloff distance
const _storedBeamDiam = localStorage.getItem('mrh-beam-diam');
let beamDiameter = _storedBeamDiam === null ? 100 : Math.max(0, Math.min(100, Math.round(+(_storedBeamDiam) || 0)));  // visible beam cone width (% of stock cone diameter)
const _storedLightDiam = localStorage.getItem('mrh-light-diam');
let lightDiameter = _storedLightDiam === null ? 100 : Math.max(0, Math.min(100, Math.round(+(_storedLightDiam) || 0)));  // lit-area cone width (% of stock cone diameter)
const _storedInnerBeamDiam = localStorage.getItem('mrh-inner-beam-diam');
let innerBeamDiameter = _storedInnerBeamDiam === null ? 75 : Math.max(0, Math.min(100, Math.round(+(_storedInnerBeamDiam) || 0)));  // inner visible beam cone width (% of outer beam diameter)
const _storedInnerLightDiam = localStorage.getItem('mrh-inner-light-diam');
let innerLightDiameter = _storedInnerLightDiam === null ? 75 : Math.max(0, Math.min(100, Math.round(+(_storedInnerLightDiam) || 0)));  // inner lit-area cone width (% of outer light diameter)
let spotGroup = null;        // light receivers: stencil-only redraw of the room/monster, lit per pixel
let coneDarkness = null;     // second darkness pass drawn ONLY inside the light spot
let flashlightOver = null;   // over-bright additive pass inside the light spot

// Flashlight = one direct spotlight with a real shadow map (see js/flashlight.js for
// cone / range / bias tuning). No raycasts, no bounce light.
let lightCam = null;         // shadow camera = the flashlight
let beamRT = null;           // shadow70: depth of ALL solid geometry, for the beam's coverage taps only
let beamCasterScene = null;
let shadowRT = null;         // depth-only shadow map
let visRT = null;            // visibility render target (left eye)
let visRT2 = null;           // visibility render target (right eye)
let visBlurRT = null;        // Gaussian-blurred vis (left/desktop)
let visBlurRT2 = null;       // Gaussian-blurred vis (right eye)
let blurTmpRT = null;        // scratch target for the separable passes
let blurCam = null;
let blurMat = null;
let blurQuad = null;
let blurScene = null;
// LIGHT BLUR kernel plan (texels of the 512 blur target): sigma per slider step,
// tap spacing cap (spacing <= ~half the 6-8 texel edge ramps keeps the response smooth),
// and the shader loop bound (24 taps each side covers sigma up to LIGHT BLUR 20 at the cap).
const BLUR_SIGMA = 1.05, BLUR_MAX_SPACING = 3, BLUR_MAX_TAPS = 24;
let visEyeL = null;          // dedicated camera for the visibility pass (left eye)
let visEyeR = null;          // dedicated camera for the visibility pass (right eye)
let casterScene = null;      // depth-pass proxies (separate scene → no recursion into main render)
let casterMat = null;
let receiverMat = null;
let receiverMatThru = null;
let receiverMatStruct = null;   // structure class: never blurred   // SHINE THRU variant: no away-face test — whole silhouette gets stencil
const lightProxies = new Map();  // source mesh → { recv, cast, stamp }
let proxyStamp = 0;
let visFrameStamp = 0;
// Permanent debug hook (window.__game.perf): cumulative per-pass renderer.render() invocations; calls/tris = last frame's renderer.info totals.
const perf = { frames: 0, main: 0, pixel: 0, pixelMask: 0, flashDepth: 0, beamDepth: 0, flashVis: 0, blur: 0, calls: 0, tris: 0 };
const _thruHidden = [];          // reused per frame (no per-frame allocation)

// ===================== PIXEL SIZE =====================
// All 3D (layer 0: room, furniture, monster, hands, beam, darkness) is drawn into ONE low-resolution
// render target and shown with nearest-neighbour filtering by a clip-space quad (one per eye in VR);
// the canvas panels (layer LAYER_UI) are drawn after it at full resolution, so they stay sharp.
// Cost: the world is rendered once per eye exactly as stock but into fewer pixels, plus one tiny
// composite quad; the pass only exists while PIXEL SIZE < 100%.
//
// Mapping (derived): the slider value p is the percentage of the drawing buffer's linear
// resolution the world is rendered at, so
//     render scale = p / 100          one block edge = 100 / p device pixels
//     100% -> scale 1, 1 px  = STOCK (pass skipped entirely: the exact stock render path)
//      50% -> scale 1/2, 2 px blocks        25% -> 4 px blocks
// The low end is the coarsest block we allow, PIXEL_MAX_BLOCK_PX device px, so the minimum slider
// value is 100 / PIXEL_MAX_BLOCK_PX (= 10%). Steps of 1% like the other 1% sliders.
const PIXEL_MAX_BLOCK_PX = 10;
const PIXEL_MIN_PCT = 100 / PIXEL_MAX_BLOCK_PX;
const _storedPixel = localStorage.getItem('mrh-pixel-size');
let pixelSize = _storedPixel === null ? 97 : Math.max(PIXEL_MIN_PCT, Math.min(100, Math.round(+_storedPixel) || 100));
let pixelActive = false;     // set per frame: pixelSize < 100 and the pass is usable
let pixelBusy = false;       // true while the nested world render runs (scene.onBeforeRender re-entry guard)
let pixelW = 0, pixelH = 0;  // size of the low-res target this frame
let pixelRT = null;          // allocated once (resized only when its target size changes), reused every frame
let pixelCam = null;         // XR: array camera mirroring the XR eyes with scaled viewports
const pixelEyes = [null, null];
const pixelQuads = [null, null, null];   // [desktop, left eye, right eye]
let flashHook = null;        // flashlight's per-render shadow/visibility passes (installed by createFlashlight)

const PIXEL_VERT = `
  uniform vec4 uRect;            // this eye's rectangle inside the low-res target, in uv: xy = origin, zw = size
  varying vec2 vUv;
  void main() {
    vUv = uRect.xy + uv * uRect.zw;
    gl_Position = vec4(position.xy, 0.0, 1.0);   // clip-space quad: fills the whole viewport (= one eye)
  }
`;
// FLICKER, PIXEL BLUR and EDGE BLUR live in this same composite pass (no extra full-screen pass): all
// three work on game-pixel CELLS, i.e. texels of the low-res target, so they follow the PIXEL SIZE grid.
// OBJECT MASK (uMask): a second low-res target, same size, drawn by renderPixelMask: r = 1 on cells
// whose nearest solid surface is a 3D OBJECT (furniture-class occluder or the monster), 0 on WORLD cells
// (walls, floor, ceiling, nothing). FLICKER and EDGE BLUR read it; PIXEL BLUR does not.
//   FLICKER f (0..1): every OBJECT cell gets its own random black layer of opacity f * n, n in [0,1)
//     re-rolled each frame (uSeed); world cells are never touched. Composited "black over" the
//     premultiplied cell, so it also dims passthrough seen through transparent cells: rgb * (1 - d),
//     a + d * (1 - a).
//   PIXEL BLUR b (cells, 0..2): the output is a box filter b cells wide (per axis) over the cell
//     colours, centred on this fragment (all cells, object or world). Per axis the box covers at most
//     cells c-1, c, c+1, with exact overlap weights.
//   EDGE BLUR e (cells, 0..2): the same box, but only taps whose class (object / world) differs from
//     this cell's own contribute; same-class taps count as the cell itself. So colour mixes across the
//     object <-> world seam only, while transitions between cells of one class stay hard.
//   Both blurs together: per tap the larger of the two weights, the cell keeps the remainder.
//   Taps are clamped to this eye's rectangle so the two eyes never bleed into each other.
//   CASTERS (mask g = 1: furniture-class occluders, strictly shadow-casting geometry) are EXEMPT from all
//     three: their cells get no flicker, are output as their own sharp cell colour, and are never tapped by a
//     neighbour's blur, so they stay steady and crisp. Only RENDERED cells (the monster and the hand blocks,
//     see registerRendered) receive FX. PIXEL SIZE itself still applies to everything.
//   f = 0, b = 0 and e = 0: the plain nearest copy, bit-identical to the PIXEL SIZE-only pass.
const PIXEL_FRAG = `
  uniform sampler2D uTex;        // low-res world, NearestFilter: hard block edges
  uniform sampler2D uMask;       // low-res object mask, same size: r = 1 object cell, 0 world cell; g = 1 caster (furniture-class occluder, FX-exempt) cell
  uniform vec4 uRect;            // this eye's rectangle inside the low-res target (uv)
  uniform vec2 uTexSize;         // low-res target size in cells
  uniform float uFlicker;        // max black opacity per object cell, 0..1
  uniform float uBlur;           // pixel-blur box width in cells, 0..2
  uniform float uEdge;           // edge-blur box width in cells, 0..2
  uniform float uSeed;           // per-frame flicker seed
  varying vec2 vUv;
  float cellNoise(vec2 c) {      // hash of (cell, frame) -> [0,1)
    vec3 p = fract(vec3(c, uSeed) * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }
  float isObj(vec2 q) {          // 1.0 when cell q shows a 3D object, 0.0 for world
    return step(0.5, texture2D(uMask, (q + 0.5) / uTexSize).r);
  }
  float isEx(vec2 q) {           // 1.0 when cell q shows a caster (furniture): exempt from every pixel FX
    return step(0.5, texture2D(uMask, (q + 0.5) / uTexSize).g);
  }
  vec4 flick(vec4 t, vec2 c) {   // black layer over OBJECT cells only
    if (uFlicker <= 0.0) return t;
    float d = uFlicker * cellNoise(c) * isObj(c) * (1.0 - isEx(c));
    return vec4(t.rgb * (1.0 - d), t.a + d * (1.0 - t.a));
  }
  vec3 kern(float f, float w) {  // overlap of a w-wide box centred at offset f in the cell with cells c-1, c, c+1 (sums to 1)
    if (w <= 0.0) return vec3(0.0, 1.0, 0.0);
    float h = 0.5 * w;
    return vec3(max(0.0, h - f), min(f + h, 1.0) - max(f - h, 0.0), max(0.0, f + h - 1.0)) / w;
  }
  void main() {
    vec2 p = vUv * uTexSize;     // position in cell units
    vec2 c = floor(p);           // this fragment's cell
    if (uBlur <= 0.0 && uEdge <= 0.0) {
      gl_FragColor = flick(texture2D(uTex, vUv), c);   // already display-encoded by the world pass: copied as is
      return;
    }
    if (isEx(c) > 0.5) {         // caster (furniture): its own sharp cell colour, no FX
      gl_FragColor = texture2D(uTex, vUv);
      return;
    }
    vec2 f = p - c;
    vec3 bx = kern(f.x, uBlur);
    vec3 by = kern(f.y, uBlur);
    vec3 ex = kern(f.x, uEdge);
    vec3 ey = kern(f.y, uEdge);
    vec2 lo = floor(uRect.xy * uTexSize + 0.5);
    vec2 hi = floor((uRect.xy + uRect.zw) * uTexSize + 0.5) - 1.0;
    float mc = uEdge > 0.0 ? isObj(c) : 0.0;
    vec4 acc = vec4(0.0);
    float used = 0.0;
    for (int j = 0; j < 3; j++) {
      for (int i = 0; i < 3; i++) {
        if (i == 1 && j == 1) continue;
        vec2 q = clamp(c + vec2(float(i) - 1.0, float(j) - 1.0), lo, hi);
        float w = bx[i] * by[j];
        if (uEdge > 0.0 && isObj(q) != mc) w = max(w, ex[i] * ey[j]);
        if (w > 0.0 && isEx(q) < 0.5) {   // exempt taps never bleed into a neighbour
          acc += w * flick(texture2D(uTex, (q + 0.5) / uTexSize), q);
          used += w;
        }
      }
    }
    acc += (1.0 - used) * flick(texture2D(uTex, (c + 0.5) / uTexSize), c);
    gl_FragColor = acc;
  }
`;

// FLICKER (row 19): max per-OBJECT-cell black flicker, %. PIXEL BLUR (row 20) / EDGE BLUR (row 21): % of
// the widest blur (100% = a 2-cell box). All three only exist inside the pixel pass, i.e. while PIXEL SIZE < 100%.
const _storedFlicker = localStorage.getItem('mrh-pixel-flicker');
let pixelFlicker = _storedFlicker === null ? 30 : Math.max(0, Math.min(100, Math.round(+_storedFlicker) || 0));
const _storedPixBlur = localStorage.getItem('mrh-pixel-blur');
let pixelBlur = _storedPixBlur === null ? 90 : Math.max(0, Math.min(100, Math.round(+_storedPixBlur) || 0));
const _storedEdgeBlur = localStorage.getItem('mrh-edge-blur');
let edgeBlur = _storedEdgeBlur === null ? 100 : Math.max(0, Math.min(100, Math.round(+_storedEdgeBlur) || 0));
let pixelSeed = 0;           // flicker frame counter (wraps; keeps the hash input small)
const pixelUniforms = {      // shared by the three composite quads (only uRect is per quad)
  uTex: { value: null }, uMask: { value: null }, uTexSize: { value: new THREE.Vector2(1, 1) },
  uFlicker: { value: 0 }, uBlur: { value: 0 }, uEdge: { value: 0 }, uSeed: { value: 0 },
};

function adjustPixelFlicker(dir) {
  pixelFlicker = Math.max(0, Math.min(100, pixelFlicker + dir));
  localStorage.setItem('mrh-pixel-flicker', String(pixelFlicker));
  updateSettingsPanel();   // read every frame by preparePixelTarget: live
}

function adjustPixelBlur(dir) {
  pixelBlur = Math.max(0, Math.min(100, pixelBlur + dir));
  localStorage.setItem('mrh-pixel-blur', String(pixelBlur));
  updateSettingsPanel();
}

function adjustEdgeBlur(dir) {
  edgeBlur = Math.max(0, Math.min(100, edgeBlur + dir));
  localStorage.setItem('mrh-edge-blur', String(edgeBlur));
  updateSettingsPanel();
}

function adjustPixelSize(dir) {
  pixelSize = Math.max(PIXEL_MIN_PCT, Math.min(100, pixelSize + dir));
  localStorage.setItem('mrh-pixel-size', String(pixelSize));
  updateSettingsPanel();   // the loop reads pixelSize every frame: live
}

// OBJECT MASK pass (only while FLICKER, PIXEL BLUR or EDGE BLUR > 0): the room's occluder meshes (walls, planes,
// scene-mesh pieces) plus the monster are mirrored into a tiny scene (same geometry, cached world
// matrices, like the flashlight casters) and drawn depth-tested with flat colour into the low-res
// mask target: r = 1 for an OBJECT cell; g = 1 marks furniture-class occluders (per _isFurn, the exact
// classification the beam / SHINE THRU systems use) as casters: FX-EXEMPT. Only the monster / hand blocks
// (registerRendered) are r=1,g=0 = the cells the pixel FX touch. World surfaces are 0. Walls occlude objects behind
// them; cells nothing draws on stay 0 (world). Independent of FLASHLIGHT MODE. Cost: one extra,
// low-resolution, colour-flat draw of the occluder set per eye (no lighting, no stencil).
const PIXEL_MASK_VERT = `
  #include <skinning_pars_vertex>
  void main() {
    #include <skinbase_vertex>
    #include <begin_vertex>
    #include <skinning_vertex>
    gl_Position = projectionMatrix * modelViewMatrix * vec4(transformed, 1.0);
  }
`;
const PIXEL_MASK_FRAG = `
  uniform vec2 uCls;   // r = object, g = caster/furniture (FX-exempt)
  void main() {
    gl_FragColor = vec4(uCls, 0.0, 1.0);
  }
`;
let pixelMaskRT = null, pixelMaskScene = null, pixelMaskWorldMat = null, pixelMaskObjMat = null, pixelMaskCasterMat = null;
const pixelMaskProxies = new Map();   // source mesh -> mask proxy mesh
let pixelMaskStamp = 0;
const _maskClearColor = new THREE.Color();
// Depth/mask/receiver proxies of a SKINNED source must be SkinnedMesh sharing its skeleton (the bone texture),
// or they would draw the bind pose. Shader skinning is picked automatically for SkinnedMesh.
function _makeProxy(src, mat) {
  if (!src.isSkinnedMesh) return new THREE.Mesh(src.geometry, mat);
  const m = new THREE.SkinnedMesh(src.geometry, mat);
  m.bind(src.skeleton, src.bindMatrix);
  m.frustumCulled = false;
  m.updateMatrixWorld = _noRaycast;   // matrixWorld is copied from the source each frame
  return m;
}
function _syncSkin(m, src) { if (src.isSkinnedMesh) m.bindMatrixInverse.copy(src.bindMatrixInverse); }
function _maskSync(src, isObj, isCaster) {   // isObj: rendered-or-furniture cell; isCaster: furniture, FX-exempt
  if (!src.isMesh || !src.geometry) return;
  let m = pixelMaskProxies.get(src);
  if (!m) {
    m = _makeProxy(src, pixelMaskWorldMat);
    m.matrixAutoUpdate = false;
    m.matrixWorldAutoUpdate = false;
    m.raycast = _noRaycast;
    pixelMaskScene.add(m);
    pixelMaskProxies.set(src, m);
  }
  if (m.geometry !== src.geometry) m.geometry = src.geometry;
  m.userData.stamp = pixelMaskStamp;
  m.matrixWorld.copy(src.matrixWorld);
  _syncSkin(m, src);
  m.material = isCaster ? pixelMaskCasterMat : isObj ? pixelMaskObjMat : pixelMaskWorldMat;
  m.visible = _worldVisible(src);
}
const _maskSyncRoom = (src) => { const f = _isFurn(src); _maskSync(src, f, f); };   // furniture: caster, exempt
const _maskSyncRendered = (src) => _maskSync(src, true, false);   // monster / hand blocks: get the FX
const _maskSweep = (m, src) => {
  if (m.userData.stamp === pixelMaskStamp) return;
  pixelMaskScene.remove(m);
  pixelMaskProxies.delete(src);
};
function renderPixelMask(r, cam) {
  perf.pixelMask++;
  pixelMaskStamp++;
  if (room.occluderGroup) room.occluderGroup.traverse(_maskSyncRoom);
  for (let i = 0; i < renderedRoots.length; i++) {
    const sc = renderedRoots[i];
    if (!sc.isActive || sc.isActive()) sc.root.traverse(_maskSyncRendered);
  }
  pixelMaskProxies.forEach(_maskSweep);
  r.setRenderTarget(pixelMaskRT);
  r.getClearColor(_maskClearColor);
  const clearAlpha = r.getClearAlpha();
  r.setClearColor(0x000000, 0);
  r.render(pixelMaskScene, cam);
  r.setClearColor(_maskClearColor, clearAlpha);
}

function createPixelPass() {
  // The target mimics the XR framebuffer: three picks the output colour space from an
  // isXRRenderTarget's texture (sRGB) and keeps the 8-bit storage linear, so materials encode to
  // display values exactly as they do on screen and blending behaves identically to stock.
  pixelRT = new THREE.WebGLRenderTarget(1, 1, {
    depthBuffer: true, stencilBuffer: true,   // the flashlight darkness passes use stencil
    samples: 0, generateMipmaps: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  pixelRT.texture.colorSpace = THREE.SRGBColorSpace;
  pixelRT.isXRRenderTarget = true;
  pixelUniforms.uTex.value = pixelRT.texture;
  pixelMaskRT = new THREE.WebGLRenderTarget(1, 1, {
    depthBuffer: true, stencilBuffer: false, samples: 0, generateMipmaps: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  pixelUniforms.uMask.value = pixelMaskRT.texture;
  pixelMaskScene = new THREE.Scene();
  pixelMaskScene.matrixWorldAutoUpdate = false;   // proxies carry copied world matrices
  const maskMat = (v) => new THREE.ShaderMaterial({
    uniforms: { uCls: { value: v } }, vertexShader: PIXEL_MASK_VERT, fragmentShader: PIXEL_MASK_FRAG, side: THREE.DoubleSide,
  });
  pixelMaskWorldMat = maskMat(new THREE.Vector2(0, 0));
  pixelMaskObjMat = maskMat(new THREE.Vector2(1, 0));
  pixelMaskCasterMat = maskMat(new THREE.Vector2(1, 1));

  for (let i = 0; i < 2; i++) {
    pixelEyes[i] = new THREE.PerspectiveCamera();
    pixelEyes[i].viewport = new THREE.Vector4();
    pixelEyes[i].matrixWorldAutoUpdate = false;
    pixelEyes[i].layers.mask = MASK_WORLD;
  }
  pixelCam = new THREE.ArrayCamera([pixelEyes[0], pixelEyes[1]]);
  pixelCam.matrixWorldAutoUpdate = false;
  pixelCam.layers.mask = MASK_WORLD;

  const geo = new THREE.PlaneGeometry(2, 2);
  const layers = [LAYER_PIX_DESK, LAYER_PIX_EYE_L, LAYER_PIX_EYE_R];
  for (let i = 0; i < 3; i++) {
    const q = new THREE.Mesh(geo, new THREE.ShaderMaterial({
      uniforms: { uTex: pixelUniforms.uTex, uMask: pixelUniforms.uMask, uRect: { value: new THREE.Vector4(0, 0, 1, 1) }, uTexSize: pixelUniforms.uTexSize,
        uFlicker: pixelUniforms.uFlicker, uBlur: pixelUniforms.uBlur, uEdge: pixelUniforms.uEdge, uSeed: pixelUniforms.uSeed },
      vertexShader: PIXEL_VERT,
      fragmentShader: PIXEL_FRAG,
      depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    }));
    q.frustumCulled = false;
    q.renderOrder = -1;
    q.layers.set(layers[i]);
    q.visible = false;
    scene.add(q);
    pixelQuads[i] = q;
  }
}

// Per frame, before the final render: pick the mode and route layers.
function updatePixelMode() {
  const xr = renderer.xr.isPresenting;
  pixelActive = pixelSize < 100 && (!xr || renderer.xr.getCamera().cameras.length === 2);
  if (pixelActive && !pixelRT) createPixelPass();
  camera.layers.mask = pixelActive ? MASK_PIXEL_FINAL : MASK_STOCK;
  if (pixelQuads[0]) {
    pixelQuads[0].visible = pixelActive && !xr;
    pixelQuads[1].visible = pixelQuads[2].visible = pixelActive && xr;
  }
}

// Framebuffer size the screen-space flashlight shaders index with gl_FragCoord: the low-res
// target while the world renders into it, the canvas otherwise.
function fbWidth(r) { return pixelActive ? pixelW : r.domElement.width; }
function fbHeight(r) { return pixelActive ? pixelH : r.domElement.height; }

// Size the low-res target (and per-eye viewports / composite rects) for this frame.
function preparePixelTarget(r) {
  const s = pixelSize / 100;
  const xr = r.xr.isPresenting;
  let bw = r.domElement.width, bh = r.domElement.height;
  if (xr) {   // the XR framebuffer is the union of the eye viewports
    const subs = r.xr.getCamera().cameras;
    bw = bh = 0;
    for (let i = 0; i < 2; i++) { const v = subs[i].viewport; bw = Math.max(bw, v.x + v.width); bh = Math.max(bh, v.y + v.height); }
  }
  pixelW = Math.max(2, Math.round(bw * s));
  if (xr) pixelW = 2 * Math.round(pixelW / 2);   // two equal eye halves (the shaders split at W/2)
  pixelH = Math.max(1, Math.round(bh * s));
  if (pixelRT.width !== pixelW || pixelRT.height !== pixelH) { pixelRT.setSize(pixelW, pixelH); pixelMaskRT.setSize(pixelW, pixelH); }
  pixelUniforms.uTexSize.value.set(pixelW, pixelH);
  pixelUniforms.uFlicker.value = pixelFlicker / 100;
  pixelUniforms.uBlur.value = 2 * pixelBlur / 100;
  pixelUniforms.uEdge.value = 2 * edgeBlur / 100;
  pixelSeed = (pixelSeed + 1) % 1024;
  pixelUniforms.uSeed.value = pixelSeed;
  if (!xr) return;
  const subs = r.xr.getCamera().cameras;
  for (let i = 0; i < 2; i++) {
    const v = subs[i].viewport;
    const x0 = Math.round(v.x * s), x1 = Math.round((v.x + v.width) * s);
    const y0 = Math.round(v.y * s), y1 = Math.round((v.y + v.height) * s);
    pixelEyes[i].viewport.set(x0, y0, x1 - x0, y1 - y0);
    pixelQuads[1 + i].material.uniforms.uRect.value.set(x0 / pixelW, y0 / pixelH, (x1 - x0) / pixelW, (y1 - y0) / pixelH);
  }
}

// The one world render: whole scene (layer 0) into the low-res target. Runs inside the final
// render's scene.onBeforeRender (after the flashlight shadow/visibility passes, before the
// framebuffer is bound/cleared), like those passes: no mid-frame framebuffer switch.
function renderPixelWorld(r) {
  pixelBusy = true;
  perf.pixel++;
  const xrEnabled = r.xr.enabled;
  const prevTarget = r.getRenderTarget();
  const xr = r.xr.isPresenting;
  if (xr) {
    // Same as the visibility pass: XR off, dedicated cameras that mirror the XR eyes.
    const xrCam = r.xr.getCamera();
    pixelCam.projectionMatrix.copy(xrCam.projectionMatrix);
    pixelCam.matrixWorld.copy(xrCam.matrixWorld);
    pixelCam.matrixWorldInverse.copy(xrCam.matrixWorldInverse);
    for (let i = 0; i < 2; i++) {
      const sub = xrCam.cameras[i];
      pixelEyes[i].projectionMatrix.copy(sub.projectionMatrix);
      pixelEyes[i].matrixWorld.copy(sub.matrixWorld);
      pixelEyes[i].matrixWorldInverse.copy(sub.matrixWorldInverse);
    }
  } else {
    camera.layers.mask = MASK_WORLD;
  }
  r.xr.enabled = false;
  r.setRenderTarget(pixelRT);
  scene.matrixWorldAutoUpdate = false;   // the outer render just refreshed every world matrix
  r.render(scene, xr ? pixelCam : camera);
  scene.matrixWorldAutoUpdate = true;
  if (pixelFlicker > 0 || pixelBlur > 0 || edgeBlur > 0) renderPixelMask(r, xr ? pixelCam : camera);   // object + caster cells for the pixel FX
  r.setRenderTarget(prevTarget);
  r.xr.enabled = xrEnabled;
  camera.layers.mask = MASK_PIXEL_FINAL;
  pixelBusy = false;
}

// Single entry point on the scene: re-entry guard, flashlight passes, then the pixel world pass.
scene.onBeforeRender = function (r, s, c, rt) {
  if (pixelBusy) return;
  if (pixelActive) {
    preparePixelTarget(r);
    if (!r.xr.isPresenting) camera.layers.mask = MASK_STOCK;   // desktop visibility pass renders through `camera`
  }
  if (flashHook) flashHook.call(this, r, s, c, rt);
  if (pixelActive) renderPixelWorld(r);
};

// Settings panel (Y button / Tab)
let settingsPanelOpen = false;
let settingsCursor = 0;
const SETTINGS_LAST_ROW = 21;                     // rows 0..21 (22 rows)
const SETTINGS_H = 1338;                          // canvas px: 1164 + three 58 px rows (last row y = 60 + 58 * 21 = 1278; its box ends 1304, card edge 1330)
// Joystick fast scroll timing (shadow73 menu behaviour, unchanged). Crossing the whole list while held
// takes SCROLL_FULL_PANEL_S, so one step every SCROLL_REPEAT_S (= 15 rows/s, the rate shadow73 shipped
// with its 19 rows; kept as a rate so adding rows does not speed it up). SCROLL_HOLD_DELAY_S is the
// longest a deliberate single-row flick lasts (typical flick < 0.25 s) before it counts as "held".
const SCROLL_FULL_PANEL_S = 1.2;
const SCROLL_REPEAT_S = SCROLL_FULL_PANEL_S / 18;
const SCROLL_HOLD_DELAY_S = 0.3;
// The same hold-to-fast-scroll applies to VALUES: stick held LEFT/RIGHT on a numeric row repeats that
// row's own step (1 or 5 units) after SCROLL_HOLD_DELAY_S, and ACCELERATES the longer it is held:
// VALUE_RATE_START steps/s at the end of the delay, ramping linearly to VALUE_RATE_MAX over VALUE_RAMP_S.
const VALUE_RATE_START = 6, VALUE_RATE_MAX = 40, VALUE_RAMP_S = 2.0;
let settingsDownHeld = 0;      // seconds the stick has been held DOWN
let settingsDownAcc = 0;       // time banked toward the next auto-repeat step
let settingsSideHeld = 0;      // seconds the stick has been held LEFT/RIGHT on the current row
let settingsSideAcc = 0;       // value steps banked toward the next auto-repeat step
let settingsSideDir = 0;       // direction of that hold (+1 right, -1 left)
let settingsPanel = null;      // world-space canvas quad (XR-visible), placed ~1 m ahead of the HMD on open
let settingsCanvas = null;
let settingsCtx = null;
let settingsTex = null;
let turnSuppressed = false;
let settingsBtnWasDown = false;
let settingsStickWasZero = true;
let settingsTriggerWasDown = false;
let saveScanStatus = '';       // SAVE SCAN row feedback ('' = normal label)
let saveScanBusy = false;
let saveScanTimer = 0;
// COMPUTERS tab (shadow90). settingsCursor === -1 is the tab row above row 0 (MAIN | COMPUTERS); the
// MAIN rows' own logic never produces -1 (it clamps at 0) and never sees it (settingsComputerInput
// consumes all input while the cursor is on the tab row, on the COMPUTERS tab or in code entry).
let settingsTab = 'main';              // 'main' | 'computers' | 'lighting'
let computerEntry = null;              // code entry view: { slots: [6 chars], slot, error } or null
let computerStatus = '';               // COMPUTERS tab status line (text only, not a row)
const computerScreens = new Map();     // session-only connections: code -> 3D screen panel mesh
let settingsTabBar = null, settingsTabCtx = null, settingsTabTex = null;

// SAVE SCAN: serialize what Quest reported (room.model) and POST it to <origin>/upload (server.py).
async function saveScan() {
  if (saveScanBusy) return;
  saveScanBusy = true;
  clearTimeout(saveScanTimer);
  saveScanStatus = 'SAVING...';
  updateSettingsPanel();
  try {
    const payload = serializeScan(room.model, { source: room.source, userAgent: navigator.userAgent, build: BUILD });
    const res = await fetch('/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let info = null;
    try { info = await res.json(); } catch (_) { /* non-JSON reply (e.g. plain http.server 501) */ }
    if (!res.ok || !info || !info.ok) throw new Error((info && info.error) || ('HTTP ' + res.status));
    saveScanStatus = 'SAVED ' + info.file;
  } catch (err) {
    console.warn('save scan failed:', err);
    saveScanStatus = 'UPLOAD FAILED: ' + String((err && err.message) || err).slice(0, 40);
  }
  saveScanBusy = false;
  updateSettingsPanel();
  saveScanTimer = setTimeout(() => { saveScanStatus = ''; updateSettingsPanel(); }, 4000);
}


// Desktop mouse look (pointer lock).
renderer.domElement.addEventListener('click', () => {
  if (mode === 'desktop') {
    pendingTrigger = true;
    lockPointer();
  }
});
addEventListener('mousemove', (e) => {
  if (document.pointerLockElement !== renderer.domElement) return;
  dolly.rotation.y -= e.movementX * 0.0025;
  camera.rotation.x = clamp(camera.rotation.x - e.movementY * 0.0025, -1.3, 1.3);
});

// One value step on a numeric settings row (dir = +1 right / -1 left). Used by the stick's edge step
// AND by its held auto-repeat (value fast-scroll, readInput). Returns false on rows with no value
// (toggles / actions), so holding left/right there does nothing.
function adjustSettingValue(row, dir) {
  if (row === 1) {
    roomBrightness = Math.max(0, Math.min(100, roomBrightness + dir));
    localStorage.setItem('mrh-room-brightness', String(roomBrightness));
    applyDarknessLevels();
    updateSettingsPanel();
  } else if (row === 2) {
    maskStrength = Math.max(0, Math.min(100, maskStrength + dir * 5));
    localStorage.setItem('mrh-mask-strength', String(maskStrength));
    applyDarknessLevels();
    updateSettingsPanel();
  } else if (row === 3) {
    flashFalloffFt = Math.max(1, Math.min(39, flashFalloffFt + dir));
    localStorage.setItem('mrh-flash-dist', String(flashFalloffFt));
    updateSettingsPanel();
  } else if (row === 4) {
    flashFade = Math.max(0, Math.min(100, flashFade + dir * 5));
    localStorage.setItem('mrh-flash-fade', String(flashFade));
    updateSettingsPanel();
  } else if (row === 7) {
    beamGlowLevel = Math.max(0, Math.min(100, beamGlowLevel + dir));
    localStorage.setItem('mrh-beam-glow', String(beamGlowLevel));
    updateBeamGlow();
    updateSettingsPanel();
  } else if (row === 8) {
    flashOver = Math.max(0, Math.min(100, flashOver + dir * 5));
    localStorage.setItem('mrh-flash-over2', String(flashOver));
    if (flashlightOver) {
      flashlightOver.visible = flashlightMode && flashOver > 0;
    }
    updateSettingsPanel();
  } else if (row === 9) {
    lightBlur = Math.max(0, Math.min(20, lightBlur + dir));
    localStorage.setItem('mrh-light-blur', String(lightBlur));
    updateSettingsPanel();
  } else if (row === 12) {
    beamDiameter = Math.max(0, Math.min(100, beamDiameter + dir * 5));
    localStorage.setItem('mrh-beam-diam', String(beamDiameter));
    updateBeamGlow();
    updateSettingsPanel();
  } else if (row === 13) {
    lightDiameter = Math.max(0, Math.min(100, lightDiameter + dir * 5));
    localStorage.setItem('mrh-light-diam', String(lightDiameter));
    updateSettingsPanel();
  } else if (row === 14) {
    innerBeamDiameter = Math.max(0, Math.min(100, innerBeamDiameter + dir * 5));
    localStorage.setItem('mrh-inner-beam-diam', String(innerBeamDiameter));
    updateBeamGlow();
    updateSettingsPanel();
  } else if (row === 15) {
    innerLightDiameter = Math.max(0, Math.min(100, innerLightDiameter + dir * 5));
    localStorage.setItem('mrh-inner-light-diam', String(innerLightDiameter));
    updateSettingsPanel();
  } else if (row === 18) {
    adjustPixelSize(dir);
  } else if (row === 19) {
    adjustPixelFlicker(dir);
  } else if (row === 20) {
    adjustPixelBlur(dir * 5);
  } else if (row === 21) {
    adjustEdgeBlur(dir * 5);
  } else return false;
  return true;
}

// Held-value repeat rate (steps/s) after `t` seconds of repeating: VALUE_RATE_START ramping linearly to VALUE_RATE_MAX.
function valueRepeatRate(t) {
  return VALUE_RATE_START + (VALUE_RATE_MAX - VALUE_RATE_START) * Math.min(1, t / VALUE_RAMP_S);
}

const input = { moveX: 0, moveY: 0, turnX: 0 };
let debugBtnWasDown = false;
function readInput(dt) {
  input.moveX = input.moveY = input.turnX = 0;
  const session = renderer.xr.getSession();
  if (session) {
    for (const src of session.inputSources) {
      const gp = src.gamepad;
      // Left X button (xr-standard index 4) toggles the room overlay. Controllers only (thumbstick
      // present): a tracked hand listed with the same handedness would reset the edge latch every frame.
      if (gp && src.handedness === 'left' && gp.axes.length >= 4) {
        const down = !!gp.buttons[4]?.pressed;
        if (down && !debugBtnWasDown && !(computerEntry && settingsComputerInput('cancel'))) toggleDebug();   // X cancels code entry
        debugBtnWasDown = down;
      }

      // Settings panel handling for right controller. Controllers only (thumbstick present): Quest can
      // list a tracked right hand next to the controller, and its unpressed buttons would reset
      // settingsTriggerWasDown / settingsBtnWasDown each frame, turning one held press into a press
      // on every frame (code entry opened and then self-submitted '000000').
      if (gp && src.handedness === 'right' && gp.axes.length >= 4) {
        // Y button (buttons[5]) toggles the settings panel
        const btn5Down = !!gp.buttons[5]?.pressed;
        if (btn5Down && !settingsBtnWasDown) toggleSettingsPanel();
        settingsBtnWasDown = btn5Down;

        // Trigger press (buttons[0]) selects the highlighted row
        const triggerDown = !!gp.buttons[0]?.pressed;
        if (triggerDown && !settingsTriggerWasDown && settingsPanelOpen && !settingsComputerInput('select')) {
          if (settingsCursor === 0) toggleFlashlightMode();
          else if (settingsCursor === 5) {
            flashBeam = !flashBeam;
            localStorage.setItem('mrh-flash-beam', flashBeam ? '1' : '0');
            updateBeamGlow();
          } else if (settingsCursor === 6) {
            flashThruFurniture = !flashThruFurniture;
            localStorage.setItem('mrh-flash-thru2', flashThruFurniture ? '1' : '0');
          } else if (settingsCursor === 10) {
            blurDynOnly = !blurDynOnly;
            localStorage.setItem('mrh-blur-dyn', blurDynOnly ? '1' : '0');
          } else if (settingsCursor === 11) saveScan();
          else if (settingsCursor === 16) toggleMonster();
          else if (settingsCursor === 17) toggleBeamDebug();
          updateSettingsPanel();
        }
        settingsTriggerWasDown = triggerDown;

        // Thumbstick navigation: up/down = cursor, left/right = brightness (row 1)
        if (settingsPanelOpen && gp.axes.length >= 4 && !settingsComputerStick(gp.axes[2], gp.axes[3])) {
          const stickX = gp.axes[2];
          const stickY = gp.axes[3];
          const stickMoved = Math.abs(stickY) > 0.3 || Math.abs(stickX) > 0.3;

          if (stickMoved && settingsStickWasZero) {
            if (Math.abs(stickY) > Math.abs(stickX)) {
              settingsCursor = stickY < 0 ? Math.max(0, settingsCursor - 1) : Math.min(SETTINGS_LAST_ROW, settingsCursor + 1);
              updateSettingsPanel();
            } else {
              adjustSettingValue(settingsCursor, stickX > 0 ? 1 : -1);   // one value step on the edge, as before
            }
            settingsStickWasZero = false;
          } else if (!stickMoved) {
            settingsStickWasZero = true;
          }

          // JOYSTICK FAST SCROLL (DOWN only; UP is unchanged): the edge step above already moved
          // exactly one row, so a flick shorter than SCROLL_HOLD_DELAY_S stays a single row. Held
          // longer, the cursor then auto-repeats every SCROLL_REPEAT_S until release (timers reset
          // the instant the stick leaves "down") or the last row (Math.min stops there, as before).
          if (stickMoved && stickY > 0 && Math.abs(stickY) > Math.abs(stickX)) {
            settingsDownHeld += dt;
            if (settingsDownHeld >= SCROLL_HOLD_DELAY_S) {
              settingsDownAcc += dt;
              let stepped = false;
              while (settingsDownAcc >= SCROLL_REPEAT_S) {
                settingsDownAcc -= SCROLL_REPEAT_S;
                if (settingsCursor < SETTINGS_LAST_ROW) { settingsCursor++; stepped = true; }
              }
              if (stepped) updateSettingsPanel();
            }
          } else {
            settingsDownHeld = 0;
            settingsDownAcc = 0;
          }

          // VALUE FAST SCROLL: the edge step above already changed the value once, so a flick shorter
          // than SCROLL_HOLD_DELAY_S stays exactly one step. Held longer, the row's step repeats at an
          // accelerating rate (valueRepeatRate) until release / direction change (timers reset).
          const sideDir = stickMoved && Math.abs(stickX) > Math.abs(stickY) ? (stickX > 0 ? 1 : -1) : 0;
          if (sideDir !== 0 && sideDir === settingsSideDir) {
            settingsSideHeld += dt;
            if (settingsSideHeld >= SCROLL_HOLD_DELAY_S) {
              settingsSideAcc += dt * valueRepeatRate(settingsSideHeld - SCROLL_HOLD_DELAY_S);
              while (settingsSideAcc >= 1) {
                settingsSideAcc -= 1;
                if (!adjustSettingValue(settingsCursor, sideDir)) { settingsSideAcc = 0; break; }
              }
            }
          } else {
            settingsSideDir = sideDir;
            settingsSideHeld = 0;
            settingsSideAcc = 0;
          }

        }
      }

      if (!gp || gp.axes.length < 2) continue;  // tracked hands have no stick
      // xr-standard mapping: thumbstick is axes[2], axes[3]
      const x = gp.axes.length >= 4 ? gp.axes[2] : gp.axes[0];
      const y = gp.axes.length >= 4 ? gp.axes[3] : gp.axes[1];
      if (src.handedness === 'left') { input.moveX = x; input.moveY = y; }
      else if (src.handedness === 'right' && !turnSuppressed) { input.turnX = x; }
    }
  } else {
    input.moveX = (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0);
    input.moveY = (keys.has('KeyS') ? 1 : 0) - (keys.has('KeyW') ? 1 : 0);
  }
  return input;
}

// ───────────────────────────── locomotion ─────────────────────────────
const headPos = new THREE.Vector3();
const headFwd = new THREE.Vector3();   // flattened (XZ) view direction
const vel = new THREE.Vector3();
const _target = new THREE.Vector3();
const _right = new THREE.Vector3();
const _v = new THREE.Vector3();
let snapArmed = true;

function updateHead() {
  camera.getWorldPosition(headPos);
  camera.getWorldDirection(headFwd);
  headFwd.y = 0;
  if (headFwd.lengthSq() < 1e-6) headFwd.set(0, 0, -1).applyQuaternion(dolly.quaternion);
  headFwd.normalize();
}

// Rotate the dolly around the *head*, not the dolly origin — otherwise if you've
// physically walked away from the play-space center, snapping swings you around in an arc.
function snapTurn(angle) {
  updateHead();
  _v.copy(dolly.position).sub(headPos).applyAxisAngle(UP, angle);
  dolly.position.copy(headPos).add(_v);
  dolly.rotateY(angle);
  vel.applyAxisAngle(UP, angle);
}

function updateLocomotion(dt, inp) {
  // Snap turn — fires once per flick, must recentre before the next.
  const tx = inp.turnX;
  if (snapArmed && Math.abs(tx) > CFG.snapPress) {
    snapTurn(-Math.sign(tx) * CFG.snapAngle);
    snapArmed = false;
  } else if (Math.abs(tx) < CFG.snapRelease) {
    snapArmed = true;
  }
  if (pendingSnap) { snapTurn(pendingSnap * CFG.snapAngle); pendingSnap = 0; }

  // Head-relative slide with radial deadzone + response curve.
  updateHead();
  let x = inp.moveX, y = inp.moveY;
  const mag = Math.hypot(x, y);
  if (mag < CFG.deadzone) { x = y = 0; }
  else {
    const m = Math.min(1, (mag - CFG.deadzone) / (1 - CFG.deadzone));
    const k = Math.pow(m, CFG.responseCurve) / mag;
    x *= k; y *= k;
  }
  _right.crossVectors(headFwd, UP);
  _target.copy(_right).multiplyScalar(x).addScaledVector(headFwd, -y).multiplyScalar(CFG.moveSpeed);

  const rate = _target.lengthSq() > 0 ? CFG.accel : CFG.decel;
  vel.lerp(_target, 1 - Math.exp(-rate * dt));
  if (vel.lengthSq() < 1e-6) vel.set(0, 0, 0);
  dolly.position.addScaledVector(vel, dt);
}

// ───────────────────────────── game state ─────────────────────────────
let mode = null;            // 'immersive-ar' | 'immersive-vr' | 'desktop'
let state = 'menu';         // menu | playing | scare | over
let elapsed = 0;
let stateTime = 0;
let needSpawn = false;
let lurchTime = 0;
let best = +(localStorage.getItem('home-invasion-best') || 0);
const scareAnchor = new THREE.Vector3();

// Room-space helpers. The monster object lives in world space (scene child) but all
// navigation happens in room space so it lines up with the real walls.
const _mL = new THREE.Vector3();
const _hL = new THREE.Vector3();
const _fL = new THREE.Vector3();
const _steer = {};
const _yawEuler = new THREE.Euler();
const _q = new THREE.Quaternion();
// room.group is parented to the dolly in XR (scan data is in reference space) and to
// the scene in the desktop preview (so mouse-look doesn't spin the simulated room).
const roomSpace = () => { room.group.updateWorldMatrix(true, false); return room.group; };
const toRoom = (world, out) => roomSpace().worldToLocal(out.copy(world));
const fromRoom = (local) => roomSpace().localToWorld(local);
const roomYaw = () => _yawEuler.setFromQuaternion(roomSpace().getWorldQuaternion(_q), 'YXZ').y;
let stuckTime = 0;
let navSeen = 0;           // nav.version the monster's position was last validated against
let staleHold = 0;         // s a spawn/relocation has waited on a pending rebuild (capped: scans can change constantly)
let relocPending = false;  // a scan change left him inside geometry: relocate at the first unseen window

// Put the monster at room-space (x,z), standing on the detected floor.
function placeMonster(x, z, faceX, faceZ) {
  const y = room.floorAt(x, z);
  _mL.set(x, Number.isFinite(y) ? y : room.model.floorY || 0, z);
  monster.root.position.copy(fromRoom(_mL));
  monster.root.rotation.y = Math.atan2(faceX - x, faceZ - z) + roomYaw();
}

// True while the scan changed but its grid hasn't been rebuilt yet (≤ REBUILD_INTERVAL): placing now
// would validate against the old scan. Gives up after 1 s so a constantly-changing scan can't stall it.
function gridStale(dt) {
  if (!room.model.dirty) { staleHold = 0; return false; }
  return (staleHold += dt) < 1;
}

function spawnMonster(dist) {
  updateHead();
  toRoom(headPos, _hL);
  // Head forward in room space.
  _fL.copy(headFwd).applyAxisAngle(UP, -roomYaw());
  const nav = room.nav;
  if (nav.ok) {
    nav.setTarget(_hL.x, _hL.z);
    const p = nav.pickSpawn(_hL.x, _hL.z, _fL.x, _fL.z, dist);
    if (p) {
      placeMonster(p.x, p.z, _hL.x, _hL.z);
      monster.root.visible = true;
      stuckTime = 0; relocPending = false;
      return;
    }
    // Grid is fine but the player's spot is unreachable: still land on walkable mapped floor.
    const ang = Math.random() * Math.PI * 2;
    const k = nav.nearestFreeCell(_hL.x + Math.cos(ang) * dist, _hL.z + Math.sin(ang) * dist, dist);
    if (k >= 0) {
      placeMonster(nav.centerX(k), nav.centerZ(k), _hL.x, _hL.z);
      monster.root.visible = true;
      stuckTime = 0; relocPending = false;
      return;
    }
  }
  // No room data (or nowhere reachable): a random direction (no behind-you bias).
  _v.set(1, 0, 0).applyAxisAngle(UP, rand(0, Math.PI * 2));
  placeMonster(_hL.x + _v.x * dist, _hL.z + _v.z * dist, _hL.x, _hL.z);
  monster.root.visible = true;
  stuckTime = 0; relocPending = false;
}

function startRound() {
  state = 'playing';
  stateTime = 0;
  elapsed = 0;
  lurchTime = 0;
  vel.set(0, 0, 0);
  monster.reach = 0;
  needSpawn = true;            // wait for a real HMD pose (and, in XR, the first room scan)
  bloodMat.opacity = 0;
}

function triggerGameOver() {
  state = 'scare';
  stateTime = 0;
  audio.jumpscare();
  updateHead();
  // Put its face right in yours.
  scareAnchor.copy(headPos).addScaledVector(headFwd, 0.42);
  monster.root.rotation.y = Math.atan2(-headFwd.x, -headFwd.z);
  monster.root.position.copy(scareAnchor);
  monster.root.updateMatrixWorld(true);
  monster.face.getWorldPosition(_v);
  monster.root.position.add(scareAnchor.clone().sub(_v));
  scareAnchor.copy(monster.root.position);
}

function updateMonster(dt) {
  const nav = room.nav;
  toRoom(monster.root.position, _mL);
  toRoom(headPos, _hL);
  const dx = _hL.x - _mL.x, dz = _hL.z - _mL.z;
  const dist = Math.hypot(dx, dz);

  // Caught — but not through a wall.
  // Your own cell is not tested: standing against a table / bed edge you are often inside a
  // scanned cell, and that made you uncatchable — he ground against it at arm's length.
  if (dist < CFG.catchDistance && nav.lineFree(_mL.x, _mL.z, _hL.x, _hL.z, true, nav.cell)) { triggerGameOver(); return; }

  // Is the player looking roughly toward it? (We only relocate it when unseen.)
  _v.set(monster.root.position.x - headPos.x, 0, monster.root.position.z - headPos.z).normalize();
  const looking = _v.dot(headFwd) > 0.2;

  // Leash (open space only): if you've outrun it and aren't looking, it reappears at a random reachable spot.
  // (Not after a scan swap emptied the grid: nav.version > 0 in XR → wait for the next grid.)
  if (!nav.ok && (room.source !== 'xr' || nav.version === 0) && dist > CFG.leashDistance && !looking) { spawnMonster(CFG.spawnDistance + 1); return; }
  // Stuck behind something with no route for a while → reappear somewhere that does have one.
  // Scan changed under him: if his spot is now solid / outside the floor, relocate once unseen.
  // Never against a stale grid: a pending rebuild re-validates on landing (navSeen).
  if (nav.ok && nav.version !== navSeen) { navSeen = nav.version; relocPending = !nav.passable(_mL.x, _mL.z); }
  if (relocPending && nav.passable(_mL.x, _mL.z)) relocPending = false;   // he walked out himself
  if (nav.ok && (stuckTime > CFG.stuckRespawn || relocPending) && !looking && !gridStale(dt)) { spawnMonster(CFG.spawnDistance); return; }

  // Lurches: random bursts of speed, more likely as the round goes on.
  if (lurchTime > 0) lurchTime -= dt;
  else if (dist < 8 && Math.random() < CFG.lurchChance * dt * (1 + elapsed / 60)) lurchTime = rand(0.5, 1.1);

  const base = Math.min(CFG.startSpeed + elapsed * CFG.speedRampPerSec, CFG.maxSpeed);
  const speed = base * (lurchTime > 0 ? CFG.lurchMul : 1);

  // Where to go next: straight at you if there's a clear line, otherwise along the flow field.
  nav.setTarget(_hL.x, _hL.z);
  const wp = nav.steer(_mL.x, _mL.z, _hL.x, _hL.z, _steer);
  let sx = wp.x - _mL.x, sz = wp.z - _mL.z;
  const sl = Math.hypot(sx, sz);
  let moved = 0, faceX = dx, faceZ = dz;
  if (sl > 1e-4) {
    sx /= sl; sz /= sl;
    const step = Math.min(speed * dt, wp.mode === 'direct' ? dist : sl + speed * dt);
    // Final lunge: within arm's reach with a clear line, ignore the body-radius margin.
    const lunge = dist < 1.0 && nav.lineFree(_mL.x, _mL.z, _hL.x, _hL.z, true, nav.cell);
    // Escape (inside a margin) collides with real geometry and unscanned space too: it walked
    // straight through walls / dead space to a free cell up to 3 m away on the far side.
    const [nx, nz] = nav.move(_mL.x, _mL.z, sx * step, sz * step, lunge || wp.mode === 'escape');
    moved = Math.hypot(nx - _mL.x, nz - _mL.z);
    faceX = sx; faceZ = sz;
    _mL.x = nx; _mL.z = nz;
  }

  // Progress check: if the walking distance to you isn't shrinking, it's stuck.
  const expected = speed * dt;
  // 'approach' = you are somewhere he cannot path to; he waits at the closest reachable spot and,
  // once out of view for stuckRespawn, reappears on your side (only ever into mapped floor).
  stuckTime = (nav.targetMapped && (wp.mode === 'blocked' || moved < expected * 0.25)) ? stuckTime + dt : Math.max(0, stuckTime - dt * 2);

  // Stand on the detected floor and turn to face the direction of travel (in world space).
  _mL.y = room.floorAt(_mL.x, _mL.z);
  monster.root.position.copy(fromRoom(_mL));
  const yaw = Math.atan2(faceX, faceZ) + roomYaw();
  monster.root.rotation.y = lerpAngle(monster.root.rotation.y, yaw, 1 - Math.exp(-6 * dt));
  monster.animate(dt, Math.max(moved / Math.max(dt, 1e-4), 0.15), dist);
  if (room.debug) room.drawPath(nav.path, nav.pathN);

  const tension = clamp(1 - (dist - 0.8) / 7, 0, 1);
  audio.setTension(tension, dt);
}

function updateScare(dt) {
  // Violent shake right in your face.
  monster.root.position.copy(scareAnchor).add(_v.set(rand(-1, 1), rand(-1, 1), rand(-1, 1)).multiplyScalar(0.025));
  monster.animate(dt, 0, 0, true);
  bloodMat.opacity = Math.min(0.75, bloodMat.opacity + dt * 1.2);

  if (stateTime > 1.4) {
    state = 'over';
    stateTime = 0;
    monster.root.visible = false;
    const t = Math.floor(elapsed);
    const isBest = elapsed > best;
    if (isBest) { best = elapsed; localStorage.setItem('home-invasion-best', String(best)); }
    hud.show('GAME OVER', `You survived ${t}s${isBest ? ' — new best' : ''}`,
      mode === 'desktop' ? 'Click to try again' : 'Pull the trigger to try again');
    updateBestLabel();
  }
}

// ───────────────────────────── main loop ─────────────────────────────
const clock = new THREE.Clock();

let xrTime = 0;
let roomCaptureAsked = false;

function loop(time, frame) {
  renderer.info.autoReset = false; renderer.info.reset();   // totals span every nested render of the frame (perf.calls)
  const dt = Math.min(clock.getDelta(), 0.05);
  stateTime += dt;

  // Pull this frame's HMD pose into `camera` FIRST (three.js otherwise does it inside render()):
  // room sensing (nav rebuild centre), locomotion and the monster all use the current head position.
  if (renderer.xr.isPresenting) {
    dolly.updateMatrixWorld(true);
    renderer.xr.updateCamera(camera);
  }


  // Room sensing: pull detected planes/meshes, rebuild the nav grid when they change.
  if (frame && renderer.xr.isPresenting && !window.__fakeXR) {
    xrTime += dt;
    room.updateXR(frame, renderer.xr.getReferenceSpace());
    // Quest: if the user never ran Space Setup there is nothing to detect — offer it once.
    const session = renderer.xr.getSession();
    if (!room.hasData && !roomCaptureAsked && xrTime > CFG.roomCaptureDelay && session?.initiateRoomCapture) {
      roomCaptureAsked = true;
      session.initiateRoomCapture().catch(() => {});
    }
  }
  if (room.source !== 'none') {
    camera.getWorldPosition(_v);
    room.update(dt, toRoom(_v, _hL));
  }

  const inp = readInput(dt);

  if (state === 'playing') {
    elapsed += dt;
    updateLocomotion(dt, inp);
    updateHead();

    updateFlashlightPosition();
    if (monsterOn && needSpawn && (room.source !== 'xr' || ((room.nav.ok || xrTime > 1.5) && !gridStale(dt)))) {
      needSpawn = false;
      spawnMonster(CFG.spawnDistance);
      hud.show('IT KNOWS', 'you are here', room.summary(), { panel: false, duration: 3 });
    }
    if (monsterOn) updateMonster(dt);
  } else if (state === 'scare') {
    if (monsterOn) updateScare(dt);
    else { state = 'playing'; stateTime = 0; needSpawn = true; bloodMat.opacity = 0; monster.root.visible = false; }   // switched OFF mid-scare
  } else if (state === 'over') {
    bloodMat.opacity += (0.45 - bloodMat.opacity) * (1 - Math.exp(-2 * dt));
    audio.setTension(0, dt);
    if (pendingTrigger && stateTime > 1) startRound();
  }
  pendingTrigger = false;

  monster.syncShadows();
  monster.syncSelfShadows();
  hud.update(dt);
  if (window.__dbgTick) window.__dbgTick(dt);
  updatePixelMode();
  perf.frames++; perf.main++;
  renderer.render(scene, camera);
  perf.calls = renderer.info.render.calls; perf.tris = renderer.info.render.triangles;
}
renderer.setAnimationLoop(loop);

// ───────────────────────────── session management ─────────────────────────────
const overlay = document.getElementById('overlay');
const startBtn = document.getElementById('start');
const modeInfo = document.getElementById('mode-info');
const bestLabel = document.getElementById('best');

function updateBestLabel() {
  bestLabel.textContent = best > 0 ? `Longest survival: ${Math.floor(best)}s` : '';
}
updateBestLabel();

async function detectMode() {
  if (!navigator.xr) return 'desktop';
  try { if (await navigator.xr.isSessionSupported('immersive-ar')) return 'immersive-ar'; } catch {}
  try { if (await navigator.xr.isSessionSupported('immersive-vr')) return 'immersive-vr'; } catch {}
  return 'desktop';
}

const MODE_TEXT = {
  'immersive-ar': 'Passthrough mixed reality — it will be in your room.',
  'immersive-vr': 'Passthrough not available — falling back to VR.',
  'desktop': 'No headset found — desktop preview.',
};

detectMode().then((m) => {
  mode = m;
  startBtn.disabled = false;
  startBtn.textContent = 'ENTER VR';
  modeInfo.textContent = MODE_TEXT[m];
  if (!window.isSecureContext) modeInfo.textContent += ' (WebXR needs HTTPS or localhost.)';
});

const lockPointer = () => renderer.domElement.requestPointerLock?.()?.catch?.(() => {});

startBtn.addEventListener('click', async () => {
  if (mode === 'desktop') lockPointer();   // must run synchronously inside the click
  await listener.context.resume();   // must be inside the user gesture
  audio.start();

  if (mode === 'desktop') {
    setPassthrough(false);
    room.reset();
    scene.add(room.group);
    if (!new URLSearchParams(location.search).has('noroom')) { room.loadSim(); room.rebuild(); }
    overlay.classList.add('hidden');
    startRound();
    return;
  }

  try {
    const features = ['local-floor', 'hand-tracking', 'plane-detection', 'mesh-detection'];
    let session;
    try {
      session = await navigator.xr.requestSession(mode, { optionalFeatures: features });
    } catch (e) {
      // Some browsers reject unknown feature strings instead of ignoring them.
      console.warn('Retrying without scene understanding:', e);
      session = await navigator.xr.requestSession(mode, { optionalFeatures: features.slice(0, 2) });
    }
    room.reset();
    dolly.add(room.group);
    xrTime = 0;
    await renderer.xr.setSession(session);
    // 'alpha-blend' = real passthrough. Some browsers grant AR but report opaque.
    setPassthrough(mode === 'immersive-ar' && session.environmentBlendMode !== 'opaque');
    session.addEventListener('select', () => { if (!settingsPanelOpen) pendingTrigger = true; }); // trigger or hand pinch
    session.addEventListener('end', onSessionEnded);
    overlay.classList.add('hidden');
    startRound();
  } catch (err) {
    console.error(err);
    modeInfo.textContent = `Could not start ${mode}: ${err.message}`;
  }
});

// Laptop option: shows a fresh random code and registers it as a computer (mrh-computers registry;
// an existing code is reused with its server number). No network yet: VR can connect to it by code.
document.getElementById('laptop').addEventListener('click', () => {
  const comp = laptopComputer(localStorage);
  pushComputers(fetch, [comp]);                    // fire-and-forget: the code shows now, never waits on the network
  document.getElementById('laptop-code').textContent = comp.code;
  document.getElementById('laptop-server').textContent = 'SERVER ' + comp.server;
  overlay.classList.add('laptop');
});
document.getElementById('laptop-back').addEventListener('click', () => overlay.classList.remove('laptop'));

pushComputers(fetch, loadComputers(localStorage));   // boot migration: share existing local entries

function onSessionEnded() {
  state = 'menu';
  room.reset();
  monster.root.visible = false;
  hud.hide();
  bloodMat.opacity = 0;
  dolly.position.set(0, 0, 0);
  dolly.rotation.set(0, 0, 0);
  camera.position.set(0, CFG.desktopEyeHeight, 0);
  camera.quaternion.identity();
  setPassthrough(false);
  overlay.classList.remove('hidden');
}

addEventListener('resize', () => {
  if (renderer.xr.isPresenting) return;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// Console handle for debugging (e.g. __game.room.nav, __game.monster.root.position).
window.__game = { room, monster, dolly, camera, renderer, perf };
// ───────────────────────────── flashlight mode ─────────────────────────────
function createFlashlight() {
  // Flashlight model group
  flashlightModel = new THREE.Group();
  flashlightModel.position.set(0.1, -0.1, -0.2);
  flashlightModel.visible = false;

  // ── Light receivers: mark stencil ONLY on the pixels the beam actually lights.
  // Every room occluder (real walls / scene mesh / furniture) and monster mesh gets a
  // stencil-only twin drawn with receiverMat, whose fragment shader keeps a pixel only
  // if it is in the cone, in range, faces the flashlight and is not in shadow (depth
  // map rendered from the flashlight each frame). The beam through air is invisible.
  const { vertexShader, fragmentShader } = receiverShaders(FLASH);
  const thruShaders = receiverShaders(FLASH, { thru: true });
  // One shared uniform-value set: per-frame updates on receiverMat.uniforms
  // propagate to every variant automatically (same value objects).
  const sharedU = {
    uLightPos: { value: new THREE.Vector3() },
    uLightDir: { value: new THREE.Vector3(0, 0, -1) },
    uLightVP: { value: new THREE.Matrix4() },
    uLightRight: { value: new THREE.Vector3(1, 0, 0) },   // light basis for the soft-shadow receiver-plane depth
    uLightUp: { value: new THREE.Vector3(0, 1, 0) },
    uShadow: { value: null },
    uDist: { value: 20 * 0.3048 },
    uOverReach: { value: (flashOver / 100) * flashFalloffFt * 0.3048 },
    uFade: { value: 0.3 },
    // LIGHT DIAMETER: lit cone (refreshed per frame from scaledCone)
    uConeCos: { value: scaledCone(lightDiameter).cos },
    uHalfAngle: { value: scaledCone(lightDiameter).half },
    // INNER LIGHT DIAMETER: inner lit cone
    uInnerConeCos: { value: scaledCone(Math.min(lightDiameter, innerLightDiameter)).cos },
    uInnerHalfAngle: { value: scaledCone(Math.min(lightDiameter, innerLightDiameter)).half },
  };
  const visUniforms = (cls) => Object.assign({}, sharedU, { uClass: { value: cls } });
  receiverMat = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: visUniforms(1),   // dynamic mesh class
    colorWrite: false,
    depthWrite: true,            // vis pass resolves the nearest surface (spotGroup is never drawn in the eye pass)
    depthTest: true,
    side: THREE.DoubleSide,
    polygonOffset: true,                     // win the depth tie with the surface it shadows
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
    stencilWrite: true,
    stencilRef: 1,
    stencilFunc: THREE.AlwaysStencilFunc,
    stencilZPass: THREE.ReplaceStencilOp,
    stencilZFail: THREE.KeepStencilOp,
    stencilFail: THREE.KeepStencilOp
  });
  // SHINE THRU FURNITURE variant: same stencil test but NO away-face test —
  // furniture writes stencil across its whole silhouette so its pixels lose the
  // darkness using the light of the surface BEHIND it (the beam reads as
  // passing through, not a black hole).
  receiverMatThru = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader: thruShaders.fragmentShader,
    uniforms: visUniforms(1),                // shared values — one per-frame update serves all
    colorWrite: false,
    depthWrite: true,
    depthTest: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
    stencilWrite: true,
    stencilRef: 1,
    stencilFunc: THREE.AlwaysStencilFunc,
    stencilZPass: THREE.ReplaceStencilOp,
    stencilZFail: THREE.KeepStencilOp,
    stencilFail: THREE.KeepStencilOp
  });
  // Structure variant (walls / floor / ceiling / monster): class 0 — the blur
  // never softens these, they keep their hard light edges.
  receiverMatStruct = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: visUniforms(0),
    colorWrite: false,
    depthWrite: true,
    depthTest: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
    stencilWrite: true,
    stencilRef: 1,
    stencilFunc: THREE.AlwaysStencilFunc,
    stencilZPass: THREE.ReplaceStencilOp,
    stencilZFail: THREE.KeepStencilOp,
    stencilFail: THREE.KeepStencilOp
  });
  // Depth-only shadow casters; polygon offset = free hardware slope-scaled bias.
  casterMat = new THREE.MeshBasicMaterial({
    colorWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 4,
  });
  const res = FLASH.shadowRes;
  // Visibility render target for per-pixel flashlight visibility
  // WITH a depth buffer: the vis field must be resolved nearest-surface-first (like the
  // eye render), otherwise the draw order of the receivers (not what is in front)
  // decided whose light a pixel got, and a creature / furniture in front of a lit wall
  // took the WALL's light (its falloff / fade / FLASH OVER) instead of its own.
  visRT = new THREE.WebGLRenderTarget(1024, 1024, {
    depthBuffer: true,
    stencilBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  visRT2 = new THREE.WebGLRenderTarget(1024, 1024, {
    depthBuffer: true,
    stencilBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  visEyeL = new THREE.PerspectiveCamera();
  visEyeR = new THREE.PerspectiveCamera();
  visEyeL.matrixWorldAutoUpdate = false;
  visEyeR.matrixWorldAutoUpdate = false;
  // Gaussian-blurred copies of the vis textures (LIGHT BLUR): two separable
  // passes at half res — smooth falloff, none of the mip-level blockiness.
  visBlurRT = new THREE.WebGLRenderTarget(512, 512, { depthBuffer: false, stencilBuffer: false, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  visBlurRT2 = new THREE.WebGLRenderTarget(512, 512, { depthBuffer: false, stencilBuffer: false, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  blurTmpRT = new THREE.WebGLRenderTarget(512, 512, { depthBuffer: false, stencilBuffer: false, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  blurCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  blurMat = new THREE.ShaderMaterial({
    uniforms: { tex: { value: null }, uOrig: { value: null }, uFinal: { value: 0 }, uSpill: { value: 0.1 }, uTaps: { value: 1 }, uSigTaps: { value: 1 }, uDir: { value: new THREE.Vector2() } },
    vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: `
      uniform sampler2D tex;
      uniform sampler2D uOrig;
      uniform float uFinal;
      uniform float uSpill;
      uniform float uTaps;
      uniform float uSigTaps;
      uniform vec2 uDir;
      varying vec2 vUv;
      void main() {
        // Dense Gaussian: taps are spaced uDir apart (at most BLUR_MAX_SPACING texels,
        // never more than half a sigma), so they always overlap and the edge response
        // is a smooth ramp at ANY blur strength. (The old 5 taps sat 1.4-3.2 steps
        // apart with a 1-texel footprint each: gaps between them = a staircase that
        // got coarser as LIGHT BLUR went up.) uSigTaps = sigma / spacing, in taps.
        vec4 sum = texture2D(tex, vUv);
        float wsum = 1.0;
        for (int i = 1; i <= 24; i++) {
          float fi = float(i);
          if (fi > uTaps) break;
          float w = exp(-0.5 * fi * fi / (uSigTaps * uSigTaps));
          sum += (texture2D(tex, vUv + uDir * fi) + texture2D(tex, vUv - uDir * fi)) * w;
          wsum += 2.0 * w;
        }
        sum /= wsum;
        float cls = texture2D(tex, vUv).b;   // class channel: never blurred
        vec4 result = sum;
        if (uFinal > 0.5) {
          // One-sided blur: darkness intrudes on the bright, light barely leaks onto the
          // dark side. A hard min()/max() against the raw field welded the raw steep edge onto the
          // dark side at every blur strength (the edge never softened, and the blur
          // curve met it at a visible kink). Soft limit instead: the spill past the raw
          // edge is capped at ~uSpill, C1-smooth, and uSpill grows with LIGHT BLUR.
          vec4 orig = texture2D(uOrig, vUv);
          float xa = max(result.a - orig.a, 0.0);
          float xg = max(result.g - orig.g, 0.0);
          float xr = max(orig.r - result.r, 0.0);
          result.a -= xa * xa / (xa + uSpill);
          result.g -= xg * xg / (xg + uSpill);
          result.r += xr * xr / (xr + uSpill);   // FLASH FADE veil is darkness: it may only grow
        }
        gl_FragColor = vec4(result.r, result.g, cls, result.a);
      }`,
    depthTest: false,
    depthWrite: false
  });
  blurQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blurMat);
  blurQuad.frustumCulled = false;
  blurScene = new THREE.Scene();
  blurScene.add(blurQuad);
  shadowRT = new THREE.WebGLRenderTarget(res, res, {
    depthBuffer: true,
    stencilBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(res, res),
  });
  receiverMat.uniforms.uShadow.value = shadowRT.depthTexture;
  beamRT = new THREE.WebGLRenderTarget(res, res, {
    depthBuffer: true,
    stencilBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(res, res),
  });
  beamCasterScene = new THREE.Scene();
  beamCasterScene.matrixWorldAutoUpdate = false;
  lightCam = new THREE.PerspectiveCamera(shadowFov(FLASH), 1, FLASH.near, FLASH.range);
  casterScene = new THREE.Scene();
  casterScene.matrixWorldAutoUpdate = false;   // proxies carry copied world matrices

  spotGroup = new THREE.Group();
  spotGroup.visible = false;
  scene.add(spotGroup);
  scene.add(flashlightModel);

  // Shadow pass runs inside the main render, right after three.js has refreshed every
  // world matrix (so the monster/dolly are this frame's) and before the eye buffers are
  // bound/cleared — no mid-frame framebuffer switch on Quest's tiled GPU.
  flashHook = function (r, s, c, rt) {
    if (flashlightMode) {
      renderFlashlightShadow(r);
      // Update cone darkness uniforms with visibility texture
      if (coneDarkness && coneDarkness.material.uniforms && visRT) {
        const uniforms = coneDarkness.material.uniforms;
        uniforms.uVisTex.value = visRT.texture;
        if (visRT2) uniforms.uVisTex2.value = visRT2.texture;
        uniforms.uVisBlurTex.value = lightBlur > 0 ? visBlurRT.texture : visRT.texture;
        if (visRT2) uniforms.uVisBlurTex2.value = lightBlur > 0 ? visBlurRT2.texture : visRT2.texture;
        uniforms.uDynOnly.value = blurDynOnly ? 1 : 0;
        // three r170 has no renderer.drawingBufferWidth/Height (undefined -> NaN
        // uniforms -> the cone-darkness shader sampled the visibility map at NaN
        // and re-covered the flashlight spot with full darkness on every platform).
        // The canvas backing store IS the buffer we render into: on desktop it is
        // the drawing buffer, and WebXRManager.setSize() resizes it to the full
        // side-by-side XR texture (both eyes) at session start.
        uniforms.uHalfW.value = r.xr.isPresenting ? fbWidth(r) / 2 : fbWidth(r);
        uniforms.uBufH.value = fbHeight(r);
      }
      if (flashlightOver && flashlightOver.visible && visRT) {
        const uOver = flashlightOver.material.uniforms;
        uOver.uVisTex.value = visRT.texture;
        if (visRT2) uOver.uVisTex2.value = visRT2.texture;
        uOver.uVisBlurTex.value = lightBlur > 0 ? visBlurRT.texture : visRT.texture;
        if (visRT2) uOver.uVisBlurTex2.value = lightBlur > 0 ? visBlurRT2.texture : visRT2.texture;
        uOver.uDynOnly.value = blurDynOnly ? 1 : 0;
        uOver.uHalfW.value = r.xr.isPresenting ? fbWidth(r) / 2 : fbWidth(r);
        uOver.uBufH.value = fbHeight(r);
        uOver.uMaskStrength.value = maskStrength;
      }
    }
  };

  // Darkness overlay with stencil test
  const darkGeom = new THREE.PlaneGeometry(20, 20);
  darknessOverlay = new THREE.Mesh(
    darkGeom,
    new THREE.MeshBasicMaterial({
      color: 0x000000,
      transparent: true,
      opacity: 1.0 - (roomBrightness / 100),
      depthTest: false,
      depthWrite: false,
      stencilWrite: true,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilRef: 1,
      stencilFail: THREE.KeepStencilOp,
      stencilZFail: THREE.KeepStencilOp,
      stencilZPass: THREE.KeepStencilOp
    })
  );
  darknessOverlay.position.set(0, 0, -5);
  darknessOverlay.renderOrder = 2000;       // renders after stencil writer
  darknessOverlay.visible = false;
  camera.add(darknessOverlay);

  // Darkness pass: covers the WHOLE screen with darkness, reduced per pixel by
  // the mip-blurred visibility from the vis pass (MASK REMOVAL scales it).
  // The vis field is Gaussian-blurred (LIGHT BLUR) before this pass samples
  // it — a smooth lit/unlit transition with no blocky steps.
  const coneDarknessShader = {
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uRoomBrightness;
      uniform float uMaskStrength;
      uniform sampler2D uVisTex;
      uniform sampler2D uVisTex2;
      uniform sampler2D uVisBlurTex;
      uniform sampler2D uVisBlurTex2;
      uniform float uDynOnly;
      uniform float uHalfW;
      uniform float uBufH;
      varying vec2 vUv;
      void main() {
        // Per-pixel flashlight visibility: raw + Gaussian-blurred (LIGHT BLUR).
        // Class channel (B: 1 = dynamic mesh, 0 = walls/floor/monster) picks
        // which one applies, so the blur can be scoped to the dynamic mesh.
        vec2 uv = vec2(mod(gl_FragCoord.x, uHalfW), gl_FragCoord.y) / vec2(uHalfW, uBufH);
        float isRight = step(uHalfW, gl_FragCoord.x);
        // Sample only THIS eye's maps (isRight is exactly 0 or 1, so this equals the
        // old mix of both). No mipmaps → the branch-local fetch LOD is irrelevant.
        vec4 vis, blur;
        if (isRight > 0.5) { vis = texture2D(uVisTex2, uv); blur = texture2D(uVisBlurTex2, uv); }
        else { vis = texture2D(uVisTex, uv); blur = texture2D(uVisBlurTex, uv); }
        float classM = max(vis.b, 1.0 - uDynOnly);
        // A = light with the FLASH FADE dark veil already applied (premultiplied
        // by 1 - veil in the receiver, so filtering can't split them at the edge).
        float visibility = mix(vis.a, blur.a, classM);
        
        // Base darkness level
        float baseDarkness = 1.0 - (uRoomBrightness / 100.0);
        
        // Apply mask strength and visibility. Equivalent to the light at FULL
        // strength with the edge veil fading the darkness back IN over it
        // (mix(lit, base, veil)) — reaching room darkness exactly at the cone edge.
        float finalOpacity = baseDarkness * (1.0 - (uMaskStrength / 100.0) * visibility);
        
        gl_FragColor = vec4(0.0, 0.0, 0.0, finalOpacity);
      }
    `,
    uniforms: {
      uRoomBrightness: { value: roomBrightness },
      uMaskStrength: { value: maskStrength },
      uVisTex: { value: null },
      uVisTex2: { value: null },
      uVisBlurTex: { value: null },
      uVisBlurTex2: { value: null },
      uDynOnly: { value: blurDynOnly ? 1 : 0 },
      uHalfW: { value: 512 },
      uBufH: { value: 512 }
    }
  };
  
  coneDarkness = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 20),
    new THREE.ShaderMaterial({
      vertexShader: coneDarknessShader.vertexShader,
      fragmentShader: coneDarknessShader.fragmentShader,
      uniforms: coneDarknessShader.uniforms,
      transparent: true,
      depthTest: false,
      depthWrite: false
    })
  );
  coneDarkness.position.set(0, 0, -5);
  coneDarkness.renderOrder = 2001;          // after darknessOverlay
  coneDarkness.visible = false;
  camera.add(coneDarkness);

  // Over-bright pass: pure white added inside the beam, ON TOP of everything.
  // Uses the beam's FULL shape (cone edge, fade, shadows — same dimensions as
  // the main light), scaled by a linear reach: white at the flashlight, zero at
  // FLASH OVER% of the falloff distance. The vis pass bakes that into the
  // GREEN channel every frame; this pass just adds it (Gaussian-blurred like
  // the darkness, so the white core gets a soft edge too).
  flashlightOver = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 20),
    new THREE.ShaderMaterial({
      vertexShader: coneDarknessShader.vertexShader,
      fragmentShader: `
        uniform sampler2D uVisTex;
        uniform sampler2D uVisTex2;
        uniform sampler2D uVisBlurTex;
        uniform sampler2D uVisBlurTex2;
        uniform float uDynOnly;
        uniform float uHalfW;
        uniform float uBufH;
        uniform float uMaskStrength;
        varying vec2 vUv;
        void main() {
          vec2 uv = vec2(mod(gl_FragCoord.x, uHalfW), gl_FragCoord.y) / vec2(uHalfW, uBufH);
          float isRight = step(uHalfW, gl_FragCoord.x);
          vec4 vis, blur;
          if (isRight > 0.5) { vis = texture2D(uVisTex2, uv); blur = texture2D(uVisBlurTex2, uv); }
          else { vis = texture2D(uVisTex, uv); blur = texture2D(uVisBlurTex, uv); }
          float classM = max(vis.b, 1.0 - uDynOnly);
          // FLASH FADE veil sits OVER the white too: G is premultiplied by 1 - veil
          // in the receiver (same edge alignment as the darkness).
          float overAmt = mix(vis.g, blur.g, classM) * (uMaskStrength / 100.0);
          gl_FragColor = vec4(vec3(1.0), overAmt);
        }
      `,
      uniforms: {
        uVisTex: { value: null },
        uVisTex2: { value: null },
        uVisBlurTex: { value: null },
        uVisBlurTex2: { value: null },
        uDynOnly: { value: blurDynOnly ? 1 : 0 },
        uHalfW: { value: 512 },
        uBufH: { value: 512 },
        uMaskStrength: { value: maskStrength }
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    })
  );
  flashlightOver.position.set(0, 0, -5);
  flashlightOver.renderOrder = 2002;        // after coneDarkness
  flashlightOver.visible = false;
  camera.add(flashlightOver);
}

function updateBeamGlow() {
  if (!flashlightModel) return;
  
  const beamLen = Math.max(0.5, flashFalloffFt * 0.3048);   // beam reaches the falloff distance
  if (flashBeam && (!beamGlow || beamGlow.userData.len !== beamLen)) {
    if (beamGlow) {                     // falloff distance changed — rebuild the cone
      flashlightModel.remove(beamGlow);
      beamGlow.geometry.dispose();
      beamGlow = null;
    }
    // Create beam glow effect
    const length = beamLen;
    const radius = length * Math.tan((FLASH.coneAngle / 2) * Math.PI / 180);
    // 16-sided mesh CIRCUMSCRIBES the true circular cone (radius / cos(π/16)) so
    // it covers every pixel whose sight ray enters the analytic cone below; the
    // shader discards whatever is outside the exact cone.
    const beamGeom = new THREE.ConeGeometry(radius / Math.cos(Math.PI / 16), length, 16);
    beamGeom.translate(0, -length / 2, 0);
    beamGeom.rotateX(Math.PI / 2);
    
    // Shadow-bias constants, same source as the receiver shader (flashlight.js FLASH).
    const beamBiasSlope = (FLASH.biasSlopeTexels * (2 * Math.tan(((FLASH.coneAngle + FLASH.fovMargin) * Math.PI) / 360)) / FLASH.shadowRes).toExponential(6);
    // SHADOW INSIDE THE GLOW (shadow70): a blocker never deletes beam. Each fragment's
    // sight-ray chord is lit by beamLit(): 1 - (local blocked) x (fraction of the beam's
    // cross-section blocked at that depth), both read from beamRT (shadow70): a depth map of
    // solid shadow-casting geometry (walls, monster, and furniture unless SHINE THRU
    // FURNITURE is ON -- shadow72: THRU lets the beam pass furniture too). Nested
    // renders inside the XR frame are the known Quest corruption class, so no pre-pass.
    beamGlow = new THREE.Mesh(
      beamGeom,
      new THREE.ShaderMaterial({
        transparent: true,
        // NORMAL (over) blending: the beam is a translucent volume whose OPACITY
        // is set by how much beam the sight ray passes through — a thick chord
        // genuinely occludes what is behind it, a thin one is nearly clear.
        blending: THREE.NormalBlending,
        depthWrite: false,
        depthTest: false,   // occlusion is the shadow-map test below — the main depth buffer would wrongly stop the beam at furniture while SHINE THRU is on
        side: THREE.BackSide,   // only the sight ray's EXIT crossing draws — exactly one shaded fragment per pixel, so the chord opacity is never composited twice
        uniforms: Object.assign({}, receiverMat.uniforms, {
          uOpacity: { value: 0.15 },
          // BEAM DIAMETER: visible cone width (set in updateBeamGlow)
          uBeamTan: { value: scaledCone(100).tan },
          uBeamK: { value: scaledCone(100).k },
          // INNER BEAM DIAMETER: inner visible cone width
          uInnerBeamTan: { value: scaledCone(50).tan },
          uInnerBeamK: { value: scaledCone(50).k },
          uFloorY: { value: 0 },
          uBeamDepth: { value: beamRT.depthTexture },
          uBeamDebug: { value: beamDebug ? 1 : 0 },
        }),
        vertexShader: `
          varying vec3 vWorld;
          void main() {
            vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }`,
        fragmentShader: `
          uniform vec3 uLightPos;
          uniform vec3 uLightDir;
          uniform mat4 uLightVP;
          uniform sampler2D uBeamDepth;   // depth of walls + monster (+ furniture when SHINE THRU is OFF)
          uniform float uDist;
          uniform float uFloorY;     // world height of the floor: the beam never exists below it
          uniform float uOpacity;
          uniform float uBeamTan;   // tan(half-angle) of the VISIBLE cone (BEAM DIAMETER)
          uniform float uBeamK;     // 1 + uBeamTan^2
          uniform float uInnerBeamTan;   // tan(half-angle) of the INNER visible cone (INNER BEAM DIAMETER; 0 = no core)
          uniform float uBeamDebug;      // BEAM DEBUG: 1 = paint the lit-fraction colormap instead of BEAM_COLOR
          uniform float uInnerBeamK;     // 1 + uInnerBeamTan^2
          varying vec3 vWorld;
          const float RANGE = ${FLASH.range.toFixed(1)};
          const float NEAR = ${FLASH.near};
          const float BIAS_CONST = ${FLASH.biasConst};
          const float BIAS_SLOPE = ${beamBiasSlope};
          const float MAX_SLOPE = ${FLASH.maxSlope.toFixed(1)};
          #define TAN_HALF uBeamTan
          const float DENSITY = 3.0;                     // full-length chord -> 95% of uOpacity
          const vec3 BEAM_COLOR = vec3(1.0, 0.96, 0.86); // warm light-coloured haze
          const float INNER_DENSITY = 2.0;               // extra haze density inside the inner cone (core = 3x the outer haze)
          const float BIG = 1e6;
          float linZ(float z) {
            float ndc = z * 2.0 - 1.0;
            return 2.0 * NEAR * RANGE / (RANGE + NEAR - ndc * (RANGE - NEAR));
          }
          // ---- SHADOW INSIDE THE GLOW (shadow70) ----
          // Shadow-frustum half-angle tangent: uv = 0.5 * tan(angle) / TAN_SHADOW + 0.5.
          const float TAN_SHADOW = ${Math.tan((shadowFov(FLASH) * Math.PI) / 360).toFixed(6)};
          // Penumbra radius in uv = the receivers' own PCF reach (pcfRadius taps x pcfSpacing texels).
          const float PENUMBRA_UV = ${((FLASH.pcfRadius * FLASH.pcfSpacing) / FLASH.shadowRes).toFixed(6)};
          const float GOLDEN = 2.399963;   // Vogel disc angle step (pi * (3 - sqrt 5)), even disc coverage
          // 1 when the shadow map's blocker along this uv's light ray is nearer than depth w.
          // Bias as the receivers: constant + slope term, slope = tan of the ray's angle to the axis.
          float tapBlocked(vec2 uv, float w) {
            float o = linZ(texture2D(uBeamDepth, uv).r);
            float tn = min(length(uv - vec2(0.5)) * 2.0 * TAN_SHADOW, MAX_SLOPE);
            return w > o + BIAS_CONST + BIAS_SLOPE * o * tn ? 1.0 : 0.0;
          }
          // Lit fractions (0..1) of fog at world point P, w = its depth along the axis, one per
          // visible cone (outer haze, inner core), each by its OWN cross-section coverage:
          //   coverage C = fraction of THAT cone's CROSS-SECTION at depth w that is blocked:
          //                the cone's disc around the axis (radius R in uv = the cone's
          //                angular size seen from the light: R = 0.5 * tan / TAN_SHADOW) is
          //                sampled on a Vogel spiral; a tap counts when its blocker is nearer than w.
          //   local   L = how blocked P's own light ray is (ring of radius PENUMBRA_UV: soft edge),
          //                shared by both cones (it is a property of P, not of the cone).
          // Fog in the shadow is lit by the part of the cone that is NOT blocked, so it
          // keeps 1 - C (never 0 unless the blocker covers the whole cone); fog beside
          // the shadow (L = 0) is untouched; L ramps over the penumbra. A rim blocker
          // covers part of the outer disc but none of the inner one, so only the haze dims;
          // a centred blocker covers the (smaller) inner disc more, so the core dims most.
          void beamLit(vec3 P, float w, out float litO, out float litI) {
            vec4 lcP = uLightVP * vec4(P, 1.0);
            vec2 uv0 = lcP.xy / lcP.w * 0.5 + 0.5;
            float R = 0.5 * uBeamTan / TAN_SHADOW;
            float Ri = 0.5 * uInnerBeamTan / TAN_SHADOW;
            // per-pixel rotation of the sample pattern (interleaved gradient noise): trades the
            // 1/16 coverage steps for fine grain that averages out across neighbouring pixels
            float rot = 6.2831853 * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
            float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.00583715, 0.06711056))));   // radial jitter: concentric blockers would otherwise sit on fixed tap rings
            float cov = 0.0, covI = 0.0, loc = tapBlocked(uv0, w);
            for (int i = 0; i < 16; i++) {
              float a = (float(i) + 0.5) * GOLDEN + rot;
              vec2 dir = vec2(cos(a), sin(a));
              float rr = sqrt((float(i) + jit) / 16.0);   // unit-disc radius of this tap, scaled per cone
              cov += tapBlocked(vec2(0.5) + R * rr * dir, w);
              if (Ri > 0.0) covI += tapBlocked(vec2(0.5) + Ri * rr * dir, w);
            }
            for (int k = 0; k < 4; k++) {
              float a = float(k) * 1.570796 + rot;   // ring of 4 taps at the penumbra radius
              loc += tapBlocked(uv0 + PENUMBRA_UV * vec2(cos(a), sin(a)), w);
            }
            litO = 1.0 - (loc / 5.0) * (cov / 16.0);
            litI = 1.0 - (loc / 5.0) * (covI / 16.0);
          }
          // Lit chord of the sight ray (origin offset b = eye - light, direction rd)
          // through the cone of K = 1 + tan^2(half-angle): lateral surface ^ axial
          // slab [s0, s1] ^ lit part (w <= wMax). Returns <= 0 when the ray misses.
          float litChord(float K, vec3 b, vec3 rd, float da, float wb, float s0, float s1, float wMax, out float tStart) {
            // lateral surface: f(t) = |q|^2 - K*w^2 <= 0, q = b + t*rd, K = 1 + tan^2(half-angle)
            // (perp^2 <= w^2*tan^2  <=>  |q|^2 - w^2 <= w^2*tan^2). f = A t^2 + 2B t + C.
            float A = 1.0 - K * da * da;
            float B = dot(b, rd) - K * wb * da;
            float C = dot(b, b) - K * wb * wb;
            float enter, leave;
            if (abs(A) < 1e-6) {
              // ray parallel to a cone generator: f is linear, 2B t + C <= 0
              if (abs(B) < 1e-9) { if (C > 0.0) return -1.0; enter = -BIG; leave = BIG; }
              else if (B > 0.0)  { enter = -BIG; leave = -C / (2.0 * B); }
              else               { enter = -C / (2.0 * B); leave = BIG; }
            } else {
              float disc = B * B - A * C;
              if (disc < 0.0) {
                if (A > 0.0) return -1.0;      // misses the cone entirely
                enter = -BIG; leave = BIG;     // A < 0: inside the double cone all along
              } else {
                float sq = sqrt(disc);
                float r0 = (-B - sq) / A, r1 = (-B + sq) / A;
                float lo = min(r0, r1), hi = max(r0, r1);
                if (A > 0.0) { enter = lo; leave = hi; }   // shallow ray: crosses the side twice
                // steep ray (incl. parallel to the axis): f <= 0 outside [lo, hi];
                // the w >= 0 nappe is the far end of the ray when it runs down the axis
                else if (da > 0.0) { enter = hi; leave = BIG; }
                else               { enter = -BIG; leave = lo; }
              }
            }
            // (the slab's w >= 0 bound also rejects the mirror nappe)
            float E = max(enter, s0);
            float X = min(leave, s1);
            // clip the chord to the LIT part: w(t) <= wMax
            float litStart = E, litEnd = X;
            if (abs(da) >= 1e-6) {
              float tLit = (wMax - wb) / da;
              if (da > 0.0) litEnd = min(X, tLit); else litStart = max(E, tLit);
            }
            tStart = litStart;
            return litEnd - litStart;
          }
          void main() {
            // (no distance discard here: the beam's far end is the exact axial
            // slab w <= uDist below - a radial |toL| > uDist test wrongly cut away
            // the base cap, i.e. the whole beam when looking down its axis)
            // -- per-pixel THICKNESS -> OPACITY --
            // Cast the sight ray through the beam geometry: its chord inside the
            // finite cone (lateral surface + axial slab 0 <= w <= uDist), clipped to
            // where the light still reaches (w <= wMax, the shadow map's blocker
            // depth for this ray - exact for rays parallel to the axis, a good
            // estimate obliquely). The longer the lit chord, the more opaque.
            vec3 ro = cameraPosition;
            vec3 rd = normalize(vWorld - ro);
            vec3 b = ro - uLightPos;
            float da = dot(rd, uLightDir);
            float wb = dot(b, uLightDir);
            float wMax = uDist;   // the beam is never clipped at a blocker: shadow70 DIMS it (beamLit) instead of deleting it
            // axial slab: w(t) = wb + t*da within [0, uDist], and t >= 0 (ahead of the eye)
            float s0, s1;
            if (abs(da) < 1e-6) {
              if (wb < 0.0 || wb > uDist) discard;
              s0 = 0.0; s1 = BIG;
            } else {
              float tw0 = -wb / da;
              float tw1 = (uDist - wb) / da;
              s0 = max(min(tw0, tw1), 0.0);
              s1 = max(tw0, tw1);
            }
            float tS, tSi;
            float chordLit = litChord(uBeamK, b, rd, da, wb, s0, s1, wMax, tS);
            if (chordLit <= 0.0) discard;
            // INNER BEAM DIAMETER: the inner cone shares the axis, slab and lit clip,
            // and lies inside the outer cone, so its chord is a sub-segment of the
            // outer one - same occlusion, and it shrinks smoothly to 0 at the core's
            // silhouette (no hard band). It is denser haze, so the core reads brighter.
            float chordInner = uInnerBeamTan > 0.0 ? max(litChord(uInnerBeamK, b, rd, da, wb, s0, s1, wMax, tSi), 0.0) : 0.0;
            // The beam never exists below the floor plane: clip the chord to y >= uFloorY
            // (walls/floor are blockers too, but the floor is the one that can only
            // PARTIALLY cover the cone, which dimming alone would leave leaking).
            float tE = tS + chordLit;
            if (abs(rd.y) > 1e-6) {
              float tF = (uFloorY - ro.y) / rd.y;
              if (rd.y > 0.0) tS = max(tS, tF); else tE = min(tE, tF);
            } else if (ro.y < uFloorY) discard;
            float newLen = tE - tS;
            if (newLen <= 0.0) discard;
            chordInner *= newLen / chordLit;   // inner chord is a sub-segment: scale with the clip (exact when the clip hits both ends equally)
            chordLit = newLen;
            // Beer-Lambert: opacity = 1 - exp(-density * chord). Density is scaled
            // to the beam length so a full-length chord (looking down the axis)
            // reads as a dense, near-solid core; a grazing slice near the
            // silhouette is almost clear. uOpacity (BEAM GLOW) is the overall strength
            // of the whole beam (outer haze + inner core).
            float tauO = DENSITY * chordLit / uDist;                      // outer haze optical depth over the whole chord
            float tauI = DENSITY * INNER_DENSITY * chordInner / uDist;    // extra optical depth of the inner core
            float tau = tauO + tauI;                                      // optical depth of the whole chord
            // SHADOW INSIDE THE GLOW, TWO CONES. The haze is lit fog: its brightness is the integral
            // of (lit fraction x extinction x transmittance) along the chord. Two media share the
            // chord with optical depth tauO (outer cone) and tauI (inner cone, inside the outer one).
            // Split the chord in two halves (midpoints at 1/4 and 3/4); each half holds half of
            // each cone's optical depth, so its transmittance is T1 = exp(-0.5 * (tauO + tauI)).
            // Fog scatters in proportion to its own extinction and each cone is lit by its OWN
            // lit fraction at the half's midpoint, so a half's lit fraction is the
            // extinction-weighted mean   Lk = (tauO*litO_k + tauI*litI_k) / (tauO + tauI).
            // Half 1 contributes (1 - T1) * L1 and half 2 T1 * (1 - T1) * L2, so
            //   alpha = uOpacity * (1 - T1) * (L1 + T1 * L2).
            // With every lit = 1 this is (1 - T1)(1 + T1) = 1 - exp(-tau), exactly the unshadowed
            // Beer-Lambert opacity; a blocker only scales the fog it actually shadows.
            vec3 P1 = ro + rd * (tS + 0.25 * chordLit);
            vec3 P2 = ro + rd * (tS + 0.75 * chordLit);
            float lo1, li1, lo2, li2;
            beamLit(P1, dot(P1 - uLightPos, uLightDir), lo1, li1);
            beamLit(P2, dot(P2 - uLightPos, uLightDir), lo2, li2);
            float L1 = (tauO * lo1 + tauI * li1) / tau;   // tau >= tauO > 0 because chordLit > 0
            float L2 = (tauO * lo2 + tauI * li2) / tau;
            float T1 = exp(-0.5 * tau);
            float alpha = uOpacity * (1.0 - T1) * (L1 + T1 * L2);
            // BEAM DEBUG: lit-fraction colormap. R = outer lit at 1/4 chord, G = outer lit at 3/4,
            // B = inner (core) lit at 1/4; opaque so the raw values read directly. OFF = normal path.
            if (uBeamDebug > 0.5) { gl_FragColor = vec4(lo1, lo2, li1, 1.0); return; }
            gl_FragColor = vec4(BEAM_COLOR, alpha);
          }`,
      })
    );
    beamGlow.userData.len = beamLen;
    beamGlow.visible = false;
    beamGlow.renderOrder = 2005;   // draw AFTER the darkness passes - else the darkness overlay paints over the beam
    flashlightModel.add(beamGlow);
  }
  
  if (beamGlow) {
    // BEAM DIAMETER: mesh is built for the stock cone; scale its cross-section
    // (axis = local Z, length untouched) and narrow the analytic cone to match.
    // 0% = no visible beam (hidden - no zero-scale matrix is ever drawn).
    const bc = scaledCone(beamDiameter);
    const bs = beamDiameter / 100;
    if (bs > 0) beamGlow.scale.set(bs, bs, 1);
    beamGlow.material.uniforms.uBeamTan.value = bc.tan;
    beamGlow.material.uniforms.uBeamK.value = bc.k;
    beamGlow.material.uniforms.uFloorY.value = (typeof room !== 'undefined' && room && room.floorY) || 0;
    // INNER BEAM DIAMETER: inner visible cone width
    const innerBc = scaledCone(Math.min(beamDiameter, innerBeamDiameter));
    beamGlow.material.uniforms.uInnerBeamTan.value = innerBc.tan;
    beamGlow.material.uniforms.uInnerBeamK.value = innerBc.k;
    beamGlow.material.uniforms.uBeamDebug.value = beamDebug ? 1 : 0;
    beamGlow.visible = flashBeam && flashlightMode && beamDiameter > 0;
    beamGlow.material.uniforms.uOpacity.value = (beamGlowLevel / 100) * 0.9;   // BEAM GLOW setting (must read over bright passthrough)
  }
}

function toggleFlashlightMode() {
  flashlightMode = !flashlightMode;
  localStorage.setItem('mrh-flashlight-mode', flashlightMode ? '1' : '0');

  if (flashlightMode) {
    if (!flashlightModel) createFlashlight();
    flashlightModel.visible = true;
    // spotGroup stays hidden in the main eye pass: its stencil-only redraw fed the
    // stencil-tested darknessOverlay, which is OFF while the flashlight is on —
    // nothing reads that stencil. It is shown only for the nested vis renders.
    spotGroup.visible = false;
    darknessOverlay.visible = false;   // coneDarkness now covers the whole screen from the blurred vis
    coneDarkness.visible = true;
    if (flashlightOver) flashlightOver.visible = flashOver > 0;
    updateBeamGlow();   // beam state may have changed while mode was off
  } else {
    if (flashlightModel) flashlightModel.visible = false;
    if (spotGroup) spotGroup.visible = false;
    // FLASHLIGHT MODE OFF = the room is 100% lit, whatever ROOM BRIGHTNESS says (the slider's
    // stored value is never touched; ON restores it, see applyDarknessLevels).
    if (darknessOverlay) darknessOverlay.visible = false;
    if (coneDarkness) coneDarkness.visible = false;
    if (flashlightOver) flashlightOver.visible = false;
  }
  applyDarknessLevels();   // overlay opacity follows the mode: slider value ON, 0 (100% lit) OFF

}

function toggleBeamDebug() {
  beamDebug = !beamDebug;
  localStorage.setItem('mrh-beam-debug', beamDebug ? '1' : '0');
  updateBeamGlow();
}

function toggleMonster() {
  monsterOn = !monsterOn;
  localStorage.setItem('mrh-monster', monsterOn ? '1' : '0');
  if (monsterOn) {
    needSpawn = true;            // returns through the normal spawn path (fresh spot, spawn distance)
  } else {
    monster.root.visible = false;
    bloodMat.opacity = 0;
    lurchTime = 0;
    stuckTime = 0;
    audio.quiet();
  }
}

function updateFlashlightPosition() {
  if (!flashlightModel || !flashlightMode) return;

  const session = renderer.xr.getSession();
  const grip = session ? grips.get('right') : null;
  const aim = session ? aims.get('right') : null;

  if (grip || aim) {
    // Anchored at the right grip (in the hand), aimed along the controller's
    // pointing ray. Poses are this frame's (three.js updates them before our callback).
    (grip || aim).getWorldPosition(flashlightModel.position);
    (aim || grip).getWorldQuaternion(flashlightModel.quaternion);
  } else {
    // No controller tracked (yet) — anchor to the view so the beam is never stuck in space.
    // camera.position is dolly-local; flashlightModel lives in scene space → use world pose.
    camera.getWorldPosition(flashlightModel.position);
    camera.getWorldDirection(_v);
    flashlightModel.position.addScaledVector(_v, 0.5);
    camera.getWorldQuaternion(flashlightModel.quaternion);
  }
  flashlightModel.updateMatrixWorld();
  // The light itself is cast on the GPU in renderFlashlightShadow (scene.onBeforeRender).
}

// ── Per-frame light pass. Cost: one 512² depth-only draw of the room/monster, plus the
// same geometry once more stencil-only in the eye pass (fragment shader is ~20 ALU ops
// and one texture tap). No CPU raycasts at all.
const _noRaycast = () => {};
function _worldVisible(o) {
  for (; o; o = o.parent) if (!o.visible) return false;
  return true;
}
// Room footprint + height from the classified planes (cached). Used to tell
// structure (floor/ceiling/walls — they span the room) apart from furniture
// (compact objects like a couch or table).
let _roomDimsCache = null;
function _roomDims() {
  if (_roomDimsCache) return _roomDimsCache;
  let maxDim = 6, height = 2.5;
  const m = new THREE.Matrix4(), v = new THREE.Vector3();
  for (const rec of room.model.planes.values()) {
    if (rec.kind === 'floor' && rec.polygon && rec.matrix) {
      let minx = 1e9, maxx = -1e9, minz = 1e9, maxz = -1e9;
      m.fromArray(rec.matrix);
      for (const pt of rec.polygon) {
        v.set(pt.x, pt.y, pt.z).applyMatrix4(m);
        minx = Math.min(minx, v.x); maxx = Math.max(maxx, v.x);
        minz = Math.min(minz, v.z); maxz = Math.max(maxz, v.z);
      }
      maxDim = Math.max(maxDim, maxx - minx, maxz - minz, 1);
    }
    if (rec.kind === 'ceiling' && typeof rec.y === 'number') height = Math.max(height, rec.y - (room.floorY || 0));
  }
  _roomDimsCache = { maxDim, height };
  return _roomDimsCache;
}
// Furniture-class test shared by the beam / SHINE THRU systems and the pixel pass's object mask.
// Cached on the mesh (userData.__furn). Scene-mesh pieces are furniture unless they span the room.
function _isFurn(src) {
  if (src.userData.__furn === undefined) {
    if (src.userData.sceneMesh === true) {
      const bb = new THREE.Box3().setFromObject(src);
      const rd = _roomDims();
      const xzMax = Math.max(bb.max.x - bb.min.x, bb.max.z - bb.min.z);
      const yExt = bb.max.y - bb.min.y;
      src.userData.__furn = !(xzMax >= 0.6 * rd.maxDim || yExt >= 0.8 * rd.height);
    } else {
      src.userData.__furn = src.userData.isFurniture === true;
    }
  }
  return src.userData.__furn === true;
}
function _syncProxy(src) {
  if (!src.isMesh || !src.geometry) return;
  // SHINE THRU FURNITURE ON: furniture casts no shadows and gets no light of
  // its own — its pixels inherit the light of the surface behind them, so the
  // beam reads as passing through and landing on what's behind. OFF: furniture
  // is a normal object (lit, casts shadows).
  _isFurn(src);
  let p = lightProxies.get(src);
  if (!p) {
    const recv = _makeProxy(src, receiverMat);
    const cast = _makeProxy(src, casterMat);
    const bcast = _makeProxy(src, casterMat);   // beam-only caster (shadow72: THRU-hidden like cast)
    for (const m of [recv, cast, bcast]) {
      m.matrixAutoUpdate = false;
      m.matrixWorldAutoUpdate = false;
      m.raycast = _noRaycast;
    }
    recv.renderOrder = 1990;                 // before the darkness overlay (2000)
    spotGroup.add(recv);
    casterScene.add(cast);
    beamCasterScene.add(bcast);
    p = { recv, cast, bcast, stamp: 0 };
    lightProxies.set(src, p);
  }
  if (p.recv.geometry !== src.geometry) p.recv.geometry = p.cast.geometry = p.bcast.geometry = src.geometry;
  p.stamp = proxyStamp;
  p.recv.matrixWorld.copy(src.matrixWorld);
  p.cast.matrixWorld.copy(src.matrixWorld);
  p.bcast.matrixWorld.copy(src.matrixWorld);
  _syncSkin(p.recv, src); _syncSkin(p.cast, src); _syncSkin(p.bcast, src);
  // SHINE THRU FURNITURE: furniture still writes its stencil (its pixels lose
  // the darkness using the light of the surface behind them) but never CASTS
  // shadows and is hidden in the visibility pass.
  const recvOnly = flashThruFurniture && src.userData.__furn === true;
  p.recv.material = recvOnly ? receiverMatThru : (src.userData.__furn === true ? receiverMat : receiverMatStruct);
  p.bcast.visible = _worldVisible(src) && !recvOnly;   // shadow72: SHINE THRU ON lets the beam pass furniture too; walls + monster always dim it
  p.cast.visible = _worldVisible(src) && !recvOnly;   // casters: three culls them to the light frustum
  // Receivers outside the beam are NOT skipped: an unlit surface in front of a lit one
  // must still win the vis depth test (and write zero light) or the lit surface behind
  // leaks through it. three culls them against each eye's own frustum.
  p.recv.visible = _worldVisible(src);
}

// The room's depth occluders cover walls + furniture but not the floor (plane fallback:
// the floor needs no occlusion). The beam must still land on it, so floor planes get
// light-only stand-ins here — read from the room model, the room pipeline is untouched.
// With a scene mesh (Quest 3) the floor is already part of the mesh occluders.
const floorSources = new Map();   // plane record → { mesh, polygon }
function _syncFloorProxies() {
  const og = room.occluderGroup;
  const planes = room.model && room.model.planes;
  const useFloor = og && planes && room.meshOcc && room.meshOcc.size === 0;
  if (useFloor) {
    const visible = _worldVisible(og);
    for (const rec of planes.values()) {
      if (rec.kind !== 'floor' || !rec.polygon || !rec.matrix) continue;
      let f = floorSources.get(rec);
      if (!f || f.polygon !== rec.polygon) {
        if (f) f.mesh.geometry.dispose();
        const shape = new THREE.Shape(rec.polygon.map((q) => new THREE.Vector2(q.x, -q.z)));
        const mesh = new THREE.Mesh(new THREE.ShapeGeometry(shape).rotateX(-Math.PI / 2));
        f = { mesh, polygon: rec.polygon, stamp: 0 };
        floorSources.set(rec, f);
      }
      f.stamp = proxyStamp;
      f.mesh.matrix.fromArray(rec.matrix);
      f.mesh.matrixWorld.multiplyMatrices(og.matrixWorld, f.mesh.matrix);
      f.mesh.visible = visible;
      _syncProxy(f.mesh);
    }
  }
  floorSources.forEach(_sweepFloor);
}

// Map.forEach with module-level callbacks: `for (const [k, v] of map)` allocates an entry array and an
// iterator result per element, every frame (steady garbage → periodic GC stutter).
function _sweepProxy(p, src) {
  if (p.stamp === proxyStamp) return;
  spotGroup.remove(p.recv);
  casterScene.remove(p.cast);
  beamCasterScene.remove(p.bcast);
  lightProxies.delete(src);
}
function _hideFurnRecv(p, src) {
  if (p.recv.visible && src.userData.__furn === true) { p.recv.visible = false; _thruHidden.push(p.recv); }
}
function _sweepFloor(f, rec) {
  if (f.stamp === proxyStamp) return;
  f.mesh.geometry.dispose();
  floorSources.delete(rec);              // its proxy is dropped by the stale sweep
}
const _lightConeChange = coneOnChange();        // LIGHT DIAMETER cone, recomputed only when the slider moves
const _innerLightConeChange = coneOnChange();   // INNER LIGHT DIAMETER cone, likewise
function renderFlashlightShadow(r) {
  if (!shadowRT || !flashlightModel) return;

  // 1. Flashlight = shadow camera.
  lightCam.position.copy(flashlightModel.position);
  lightCam.quaternion.copy(flashlightModel.quaternion);
  lightCam.updateMatrixWorld();
  const u = receiverMat.uniforms;
  u.uLightPos.value.copy(lightCam.position);
  u.uLightDir.value.set(0, 0, -1).applyQuaternion(lightCam.quaternion);
  u.uLightVP.value.multiplyMatrices(lightCam.projectionMatrix, lightCam.matrixWorldInverse);
  u.uLightRight.value.setFromMatrixColumn(lightCam.matrixWorld, 0);   // in place, no allocation
  u.uLightUp.value.setFromMatrixColumn(lightCam.matrixWorld, 1);
  u.uDist.value = flashFalloffFt * 0.3048;
  u.uOverReach.value = (flashOver / 100) * flashFalloffFt * 0.3048;
  u.uFade.value = flashFade / 100;
  // Cone uniforms are refreshed only when a slider changed (coneOnChange → null
  // otherwise): no per-frame allocation — a scaledCone() per frame was steady
  // garbage, i.e. periodic GC stutter.
  const lc = _lightConeChange(lightDiameter);   // LIGHT DIAMETER: lit cone, fade veil + FLASH OVER ride its edge
  if (lc) { u.uConeCos.value = lc.cos; u.uHalfAngle.value = lc.half; }
  // INNER LIGHT DIAMETER: inner lit cone (clamped to never exceed outer light)
  const innerLc = _innerLightConeChange(Math.min(lightDiameter, innerLightDiameter));
  if (innerLc) { u.uInnerConeCos.value = innerLc.cos; u.uInnerHalfAngle.value = innerLc.half; }

  // 2. Mirror the light targets (room occluders + floor + monster) — matrices are fresh here.
  proxyStamp++;
  // Sync receivers + casters from the full occluder set (furniture is skipped
  // inside _syncProxy — it takes no part in the flashlight).
  if (room.occluderGroup) room.occluderGroup.traverse(_syncProxy);
  _syncFloorProxies();
  if (monsterOn && monster.root) monster.root.traverse(_syncProxy);   // MONSTER OFF: no proxies, no per-frame traverse
  lightProxies.forEach(_sweepProxy);

  // 3. Depth pass (once per frame, not per eye; XR camera override off for it).
  const xrEnabled = r.xr.enabled;
  const autoClear = r.autoClear;
  const prevTarget = r.getRenderTarget();
  r.xr.enabled = false;
  r.autoClear = false;
  r.setRenderTarget(shadowRT);
  r.clear(false, true, false);
  r.render(casterScene, lightCam); perf.flashDepth++;
  // shadow70: second depth-only pass, same light camera, beam casters (furniture THRU-hidden, shadow72), for beamLit().
  // Only the beam glow reads beamRT: skip the pass while it is hidden (BEAM OFF / diameter 0). It re-runs the very frame the glow shows again.
  if (beamGlow && beamGlow.visible) {
    r.setRenderTarget(beamRT);
    r.clear(false, true, false);
    r.render(beamCasterScene, lightCam); perf.beamDepth++;
  }
  r.setRenderTarget(prevTarget);
  r.autoClear = autoClear;
  r.xr.enabled = xrEnabled;

  // 4. Visibility pass: render spot receivers PER EYE with colorWrite enabled.
  // XR MUST be off for these nested renders: while presenting, r.render() swaps
  // the camera for the XR ArrayCamera and draws per-eye with main-buffer viewports,
  // which corrupts the render target AND the renderer's viewport state (breaks the
  // darkness, menus and monster rendering for both eyes on Quest). The depth pass
  // disables XR for the same reason.
  if (visRT && visFrameStamp !== performance.now()) {
    visFrameStamp = performance.now();
    const xrActive = r.xr.enabled && r.xr.isPresenting && r.xr.getCamera() && r.xr.getCamera().cameras.length > 1;
    // Render through DEDICATED cameras with matrixWorldAutoUpdate off: three.js
    // recomputes matrixWorld from position/quaternion for parentless cameras, but
    // the XR eye cameras carry their pose in matrixWorld only — recomputing
    // collapses them to the origin and the visibility RT comes out empty on Quest.
    // Copying the XR matrices into cameras that never auto-update mirrors the
    // depth pass's lightCam pattern.
    const camL = xrActive ? visEyeL : camera;
    const camR = xrActive ? visEyeR : null;
    if (xrActive) {
      const xrSub = r.xr.getCamera().cameras;
      visEyeL.projectionMatrix.copy(xrSub[0].projectionMatrix);
      visEyeL.matrixWorld.copy(xrSub[0].matrixWorld);
      visEyeL.matrixWorldInverse.copy(xrSub[0].matrixWorldInverse);
      visEyeR.projectionMatrix.copy(xrSub[1].projectionMatrix);
      visEyeR.matrixWorld.copy(xrSub[1].matrixWorld);
      visEyeR.matrixWorldInverse.copy(xrSub[1].matrixWorldInverse);
    }
    r.xr.enabled = false;
    receiverMat.colorWrite = true;
    receiverMatStruct.colorWrite = true;
    receiverMatThru.colorWrite = true;
    // SHINE THRU FURNITURE: hide furniture receivers in the visibility pass —
    // the surface behind them fills their pixels, so they inherit its light.
    if (flashThruFurniture) {
      lightProxies.forEach(_hideFurnRecv);
    }
    spotGroup.visible = true;
    r.setRenderTarget(visRT);
    r.clear(true, true, false);
    r.render(spotGroup, camL); perf.flashVis++;
    if (camR && visRT2) {
      r.setRenderTarget(visRT2);
      r.clear(true, true, false);
      r.render(spotGroup, camR); perf.flashVis++;
    }
    spotGroup.visible = false;
    for (let i = 0; i < _thruHidden.length; i++) _thruHidden[i].visible = true;
    _thruHidden.length = 0;
    // Gaussian blur of the vis field (LIGHT BLUR): two separable passes per eye.
    if (lightBlur > 0) {
      const sigma = lightBlur * BLUR_SIGMA;
      const spacing = Math.min(0.5 * sigma, BLUR_MAX_SPACING);
      const stepUv = spacing / 512;
      blurMat.uniforms.uTaps.value = Math.min(Math.ceil(3 * sigma / spacing), BLUR_MAX_TAPS);
      blurMat.uniforms.uSigTaps.value = sigma / spacing;
      blurMat.uniforms.uSpill.value = lightBlur / 40;
      blurMat.uniforms.uFinal.value = 0;
      blurMat.uniforms.uDir.value.set(stepUv, 0);
      blurMat.uniforms.tex.value = visRT.texture;
      r.setRenderTarget(blurTmpRT);
      r.render(blurScene, blurCam); perf.blur++;
      blurMat.uniforms.uFinal.value = 1;
      blurMat.uniforms.uOrig.value = visRT.texture;
      blurMat.uniforms.uDir.value.set(0, stepUv);
      blurMat.uniforms.tex.value = blurTmpRT.texture;
      r.setRenderTarget(visBlurRT);
      r.render(blurScene, blurCam); perf.blur++;
      if (camR && visRT2) {
        blurMat.uniforms.uFinal.value = 0;
        blurMat.uniforms.uDir.value.set(stepUv, 0);
        blurMat.uniforms.tex.value = visRT2.texture;
        r.setRenderTarget(blurTmpRT);
        r.render(blurScene, blurCam); perf.blur++;
        blurMat.uniforms.uFinal.value = 1;
        blurMat.uniforms.uOrig.value = visRT2.texture;
        blurMat.uniforms.uDir.value.set(0, stepUv);
        blurMat.uniforms.tex.value = blurTmpRT.texture;
        r.setRenderTarget(visBlurRT2);
        r.render(blurScene, blurCam); perf.blur++;
      }
    }
    r.setRenderTarget(prevTarget);
    r.xr.enabled = xrEnabled;
    receiverMat.colorWrite = false;
    receiverMatStruct.colorWrite = false;
    receiverMatThru.colorWrite = false;
  }
}

// Darkness opacity is driven by two settings: ROOM BRIGHTNESS (overall darkness)
// and MASK REMOVAL (how much of the darkness the light spot erases).
function applyDarknessLevels() {
  const base = 1.0 - (roomBrightness / 100);
  // Static darkness exists only with the flashlight ON (coneDarkness replaces it then);
  // OFF = 100% brightness regardless of the slider.
  if (darknessOverlay) darknessOverlay.material.opacity = flashlightMode ? base : 0;
  if (coneDarkness && coneDarkness.material.uniforms) {
    coneDarkness.material.uniforms.uRoomBrightness.value = roomBrightness;
    coneDarkness.material.uniforms.uMaskStrength.value = maskStrength;
  }
}

// ───────────────────────── settings panel ─────────────────────────
// Camera-attached canvas quad — visible inside the headset (DOM overlays are not
// rendered in immersive XR, which is why the old panel "didn't work" on device).
function createSettingsPanel() {
  if (settingsPanel) return;

  settingsCanvas = document.createElement('canvas');
  settingsCanvas.width = 512;
  settingsCanvas.height = SETTINGS_H;
  settingsCtx = settingsCanvas.getContext('2d');
  settingsTex = new THREE.CanvasTexture(settingsCanvas);

  const mat = new THREE.MeshBasicMaterial({
    map: settingsTex,
    transparent: true,
    depthTest: false,
    depthWrite: false
  });
  settingsPanel = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 1.036 * SETTINGS_H / 758), mat);   // same metres-per-pixel as before
  settingsPanel.renderOrder = 3000;
  settingsPanel.layers.set(LAYER_UI);
  settingsPanel.visible = false;
  scene.add(settingsPanel);   // world-fixed: placed in front of the HMD on each open (placeSettingsPanel)
  createSettingsTabBar();

  updateSettingsPanel();
}

function updateSettingsPanel() {
  if (!settingsCtx) return;
  const ctx = settingsCtx;
  const W = 512, H = SETTINGS_H;
  drawSettingsTabBar();
  if (settingsTab === 'lighting') { drawLightingTab(ctx, W, H); return; }
  if (settingsTab !== 'main') { drawComputersTab(ctx, W, H); return; }

  ctx.clearRect(0, 0, W, H);
  // Card background
  ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(8, 8, W - 16, H - 16, 14);
  ctx.fill();
  ctx.stroke();

  const rows = [
    { text: 'FLASHLIGHT MODE: ' + (flashlightMode ? 'ON' : 'OFF'), y: 60 },
    { text: 'ROOM BRIGHTNESS: ' + roomBrightness + '%', y: 118 },
    { text: 'MASK REMOVAL: ' + maskStrength + '%', y: 176 },
    { text: 'FLASH FALLOFF: ' + flashFalloffFt + ' FT', y: 234 },
    { text: 'FLASH FADE: ' + flashFade + '%', y: 292 },
    { text: 'BEAM: ' + (flashBeam ? 'ON' : 'OFF'), y: 350 },
    { text: 'SHINE THRU FURNITURE: ' + (flashThruFurniture ? 'ON' : 'OFF'), y: 408 },
    { text: 'BEAM GLOW: ' + beamGlowLevel + '%', y: 466 },
    { text: 'FLASH OVER: ' + flashOver + '%', y: 524 },
    { text: 'LIGHT BLUR: ' + lightBlur, y: 582 },
    { text: 'BLUR DYNAMIC ONLY: ' + (blurDynOnly ? 'ON' : 'OFF'), y: 640 },
    { text: saveScanStatus || 'SAVE SCAN', y: 698, fit: true },
    { text: 'BEAM DIAMETER: ' + beamDiameter + '%', y: 756 },
    { text: 'LIGHT DIAMETER: ' + lightDiameter + '%', y: 814 },
    { text: 'INNER BEAM DIAMETER: ' + innerBeamDiameter + '%', y: 872 },
    { text: 'INNER LIGHT DIAMETER: ' + innerLightDiameter + '%', y: 930 },
    { text: 'MONSTER: ' + (monsterOn ? 'ON' : 'OFF'), y: 988 },
    { text: 'BEAM DEBUG: ' + (beamDebug ? 'ON' : 'OFF'), y: 1046 },
    { text: 'PIXEL SIZE: ' + pixelSize + '%', y: 1104 },
    { text: 'FLICKER: ' + pixelFlicker + '%', y: 1162 },
    { text: 'PIXEL BLUR: ' + pixelBlur + '%', y: 1220 },
    { text: 'EDGE BLUR: ' + edgeBlur + '%', y: 1278 }
  ];
  ctx.textBaseline = 'middle';
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (settingsCursor === i) {
      ctx.fillStyle = 'rgba(255, 255, 0, 0.25)';
      ctx.strokeStyle = '#ff6';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect(24, r.y - 26, W - 48, 52, 10);
      ctx.fill();
      ctx.stroke();
    }
    ctx.fillStyle = settingsCursor === i ? '#fff' : 'rgba(255, 255, 255, 0.85)';
    ctx.font = '600 30px monospace';
    if (r.fit) {   // status text can be long (filename / error): shrink to fit the row
      const w = ctx.measureText(r.text).width;
      if (w > W - 64) ctx.font = '600 ' + Math.max(12, Math.floor(30 * (W - 64) / w)) + 'px monospace';
    }
    ctx.textAlign = 'center';
    ctx.fillText(r.text, W / 2, r.y);
  }

  ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
  ctx.font = '15px monospace';
  ctx.fillText('stick: navigate · stick ←/→: adjust · trigger: select', W / 2, 566);
  ctx.fillText('Y: close', W / 2, 590);

  settingsTex.needsUpdate = true;
}

// Pin the panel in world space 1 m in front of the head, facing it. Reads camera.matrixWorld
// as-is (XR eye poses live there; never recomputed here). Same mesh/layer => visible in both eyes.
const _panelPos = new THREE.Vector3(), _panelQuat = new THREE.Quaternion(), _panelScl = new THREE.Vector3();
function placeSettingsPanel() {
  camera.matrixWorld.decompose(_panelPos, _panelQuat, _panelScl);
  settingsPanel.quaternion.copy(_panelQuat);
  settingsPanel.position.set(0, 0, -1).applyQuaternion(_panelQuat).add(_panelPos);
  settingsPanel.updateMatrixWorld(true);
}

function toggleSettingsPanel() {
  // Flags flip first so a rendering hiccup can never leave the game stuck.
  settingsPanelOpen = !settingsPanelOpen;
  turnSuppressed = settingsPanelOpen;
  settingsTab = 'main';      // every open starts on MAIN, as before; a half-typed code is dropped
  computerEntry = null;

  try {
    if (!settingsPanel) createSettingsPanel();
    if (settingsPanelOpen) placeSettingsPanel();
    settingsPanel.visible = settingsPanelOpen;

    if (settingsPanelOpen) {
      settingsCursor = 0;
      settingsDownHeld = settingsDownAcc = 0;
      updateSettingsPanel();
    }
  } catch (err) {
    console.warn('settings panel error:', err);
  }
}

// ------------------------- COMPUTERS tab (shadow90) -------------------------
// One input path for controllers and keyboard: act = 'up' | 'down' | 'left' | 'right' | 'select' |
// 'cancel' | one typed code character (keyboard only). Returns true when it consumed the input; false
// hands it to the unchanged MAIN-row logic (MAIN rows 0..21, or Escape closing the panel).
function settingsComputerInput(act) {
  if (computerEntry) {
    const e = computerEntry;
    if (act === 'left' || act === 'right') e.slot = clamp(e.slot + (act === 'right' ? 1 : -1), 0, e.slots.length - 1);
    else if (act === 'up' || act === 'down') { e.slots[e.slot] = cycleCodeChar(e.slots[e.slot], act === 'up' ? 1 : -1); e.error = ''; }
    else if (act === 'select') submitComputerCode();
    else if (act === 'cancel') computerEntry = null;
    else if (act.length === 1 && LAPTOP_CODE_ALPHABET.includes(act)) {
      e.slots[e.slot] = act;
      e.slot = Math.min(e.slots.length - 1, e.slot + 1);
      e.error = '';
    }
    updateSettingsPanel();
    return true;                                   // code entry owns every input
  }
  if (settingsCursor < 0) {                        // tab row
    if (act === 'cancel') return false;            // Escape still closes the panel
    if (act === 'left' || act === 'right') settingsTab = SETTINGS_TABS[(SETTINGS_TABS.indexOf(settingsTab) + (act === 'right' ? 1 : 2)) % SETTINGS_TABS.length];
    else if (act === 'down') settingsCursor = 0;   // row 0 of the current tab
    updateSettingsPanel();
    return true;
  }
  if (settingsTab === 'lighting') {                // rows: 0 SIDE, 1 ABOVE, 2 COLOR
    if (act === 'cancel') return false;
    if (act === 'up') settingsCursor = settingsCursor === 0 ? -1 : settingsCursor - 1;
    else if (act === 'down') settingsCursor = Math.min(2, settingsCursor + 1);
    else if (act === 'left' || act === 'right') stepMonLight(settingsCursor, act === 'right' ? 1 : -1);
    else if (act === 'select' && settingsCursor === 2) stepMonLight(2, 1);
    updateSettingsPanel();
    return true;
  }
  if (settingsTab === 'computers') {               // one button row: ADD COMPUTER
    if (act === 'cancel') return false;
    if (act === 'up') settingsCursor = -1;
    else if (act === 'select') computerEntry = { slots: ['0', '0', '0', '0', '0', '0'], slot: 0, error: '' };
    updateSettingsPanel();
    return true;
  }
  if (act === 'up' && settingsCursor === 0) {      // MAIN row 0: up steps onto the tab row
    settingsCursor = -1;
    updateSettingsPanel();
    return true;
  }
  return false;
}

const COMPUTER_KEY_ACTS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'select', Escape: 'cancel' };
function settingsComputerKey(e) {
  let act = COMPUTER_KEY_ACTS[e.code];
  if (!act && computerEntry && e.key && e.key.length === 1) act = e.key.toUpperCase();
  if (!act) return !!computerEntry;               // entry swallows other keys
  return settingsComputerInput(act);
}

// Right stick while the panel is open. Consumes the stick (returns true) on the tab row, the COMPUTERS
// tab and in code entry, plus the single "up from MAIN row 0" edge; otherwise the MAIN stick block runs
// exactly as before. Edge-triggered at the same 0.3 dead zone; the settingsStickWasZero latch re-arms
// only once the stick is back under 0.15 (hysteresis), so a stick settling around 0.3 is one step.
function settingsComputerStick(sx, sy) {
  const moved = Math.abs(sy) > 0.3 || Math.abs(sx) > 0.3;
  const rest = Math.abs(sy) < 0.15 && Math.abs(sx) < 0.15;
  const edge = moved && settingsStickWasZero;
  const act = Math.abs(sy) > Math.abs(sx) ? (sy < 0 ? 'up' : 'down') : (sx > 0 ? 'right' : 'left');
  const owns = computerEntry || settingsCursor < 0 || settingsTab === 'computers' || settingsTab === 'lighting';
  if (!owns && !(edge && act === 'up' && settingsCursor === 0)) return false;
  if (edge) { settingsComputerInput(act); settingsStickWasZero = false; }
  else if (rest) settingsStickWasZero = true;
  settingsDownHeld = settingsDownAcc = 0;          // MAIN hold-repeat timers restart from rest
  settingsSideDir = 0; settingsSideHeld = settingsSideAcc = 0;
  return true;
}

const SETTINGS_TABS = ['main', 'computers', 'lighting'];
// LIGHTING rows: 0 side, 1 above (steppers, clamped), 2 color (cycles, wraps). Saves, then applies live to the rig.
function stepMonLight(row, dir) {
  if (row === 2) {
    monLight.color = (monLight.color + dir + MON_LIGHT_COLORS.length) % MON_LIGHT_COLORS.length;
    localStorage.setItem('mrh-light-color', MON_LIGHT_COLORS[monLight.color][0]);
  } else {
    const k = row === 0 ? 'side' : 'top';
    monLight[k] = Math.max(0, Math.min(MON_LIGHT_MAX, Math.round((monLight[k] + dir * 0.1) * 10) / 10));
    localStorage.setItem(row === 0 ? 'mrh-light-side' : 'mrh-light-top', String(monLight[k]));
  }
  applyMonsterLight(monster.rig);
}

function drawLightingTab(ctx, W, H) {
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(8, 8, W - 16, H - 16, 14);
  ctx.fill();
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const rows = ['SIDE BRIGHTNESS: ' + monLight.side.toFixed(1), 'ABOVE BRIGHTNESS: ' + monLight.top.toFixed(1), 'LIGHT COLOR: ' + MON_LIGHT_COLORS[monLight.color][0]];
  for (let i = 0; i < rows.length; i++) {
    const y = 60 + i * 58;
    if (settingsCursor === i) {
      ctx.fillStyle = 'rgba(255, 255, 0, 0.25)';
      ctx.strokeStyle = '#ff6';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect(24, y - 26, W - 48, 52, 10);
      ctx.fill();
      ctx.stroke();
    }
    ctx.fillStyle = settingsCursor === i ? '#fff' : 'rgba(255, 255, 255, 0.85)';
    ctx.font = '600 30px monospace';
    ctx.fillText(rows[i], W / 2, y);
  }
  ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';     // explainer: text only, never a row
  ctx.font = '15px monospace';
  ctx.fillText('LIGHT ON THE GUY', W / 2, 60 + 3 * 58 + 6);
  settingsTex.needsUpdate = true;
}

function submitComputerCode() {
  if (computerEntry.pending) return;               // lookup in flight: ignore extra submits
  const code = computerEntry.slots.join('');
  const finish = (res) => {
    if (!res.already) computerScreens.set(code, spawnComputerScreen(res.computer));
    computerStatus = (res.already ? 'ALREADY CONNECTED ' : 'CONNECTED ') + code + ' - SERVER ' + res.computer.server;
    computerEntry = null;
  };
  const res = connectComputer(computerScreens, localStorage, code);
  if (res.ok) { finish(res); return; }
  const entry = computerEntry;
  entry.pending = true;
  entry.error = 'LOOKING UP ' + code + '...';
  remoteFindComputer(fetch, code).then((r) => {
    entry.pending = false;
    if (computerEntry !== entry) return;           // cancelled meanwhile
    if (r.error) entry.error = 'SERVER UNREACHABLE';
    else if (!r.found) entry.error = 'NO COMPUTER WITH THAT CODE (ENTERED ' + code + ')';
    else {
      mirrorComputer(localStorage, { code, server: r.server });
      finish(connectComputer(computerScreens, localStorage, code));
    }
    updateSettingsPanel();
  });
}

// The connected computer's screen: its own world-fixed canvas quad (not part of the settings panel),
// placed upright 1.5 m in front of the head at connect time; further computers step 0.7 m to the right.
function spawnComputerScreen(comp) {
  const cv = document.createElement('canvas');
  cv.width = 512; cv.height = 256;
  const g = cv.getContext('2d');
  g.fillStyle = 'rgba(4, 12, 24, 0.92)';
  g.strokeStyle = '#4af';
  g.lineWidth = 4;
  g.beginPath();
  g.roundRect(6, 6, 500, 244, 14);
  g.fill();
  g.stroke();
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = 'rgba(160, 210, 255, 0.8)';
  g.font = '600 26px monospace';
  g.fillText('COMPUTER ' + comp.code, 256, 50);
  g.fillStyle = '#fff';
  g.font = 'bold 72px monospace';
  g.fillText('SERVER ' + comp.server, 256, 136);
  g.fillStyle = '#6f6';
  g.font = '600 24px monospace';
  g.fillText('CONNECTED', 256, 214);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.6, 0.3),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(cv), transparent: true, depthTest: false, depthWrite: false }),
  );
  mesh.name = 'computer-screen-' + comp.code;
  mesh.renderOrder = 900;                          // under the HUD (1000) and the settings panel (3000)
  mesh.layers.set(LAYER_UI);
  camera.matrixWorld.decompose(_panelPos, _panelQuat, _panelScl);
  mesh.rotation.set(0, new THREE.Euler().setFromQuaternion(_panelQuat, 'YXZ').y, 0);
  mesh.position.set(0.7 * computerScreens.size, 0, -1.5).applyEuler(mesh.rotation).add(_panelPos);
  scene.add(mesh);
  mesh.updateMatrixWorld(true);
  return mesh;
}

// Tab bar: its own small canvas quad parented just above the settings panel's top edge, so the MAIN
// card (SETTINGS_H, row positions) is untouched.
const TAB_H = 72;
function createSettingsTabBar() {
  const cv = document.createElement('canvas');
  cv.width = 512; cv.height = TAB_H;
  settingsTabCtx = cv.getContext('2d');
  settingsTabTex = new THREE.CanvasTexture(cv);
  const h = 0.7 * TAB_H / 512;
  settingsTabBar = new THREE.Mesh(new THREE.PlaneGeometry(0.7, h),
    new THREE.MeshBasicMaterial({ map: settingsTabTex, transparent: true, depthTest: false, depthWrite: false }));
  settingsTabBar.position.y = 1.036 * SETTINGS_H / 758 / 2 + h / 2 + 0.01;
  settingsTabBar.renderOrder = 3000;
  settingsTabBar.layers.set(LAYER_UI);
  settingsPanel.add(settingsTabBar);               // follows the panel's placement and visibility
}

function drawSettingsTabBar() {
  if (!settingsTabCtx) return;
  const g = settingsTabCtx, W = 512;
  g.clearRect(0, 0, W, TAB_H);
  const tabs = [['MAIN', 'main'], ['COMPUTERS', 'computers'], ['LIGHTING', 'lighting']];
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (let i = 0; i < 3; i++) {
    const x = 8 + i * 168, active = settingsTab === tabs[i][1];
    g.fillStyle = active ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.85)';
    g.strokeStyle = active && settingsCursor < 0 ? '#ff6' : 'rgba(255, 255, 255, 0.25)';
    g.lineWidth = active && settingsCursor < 0 ? 4 : 2;
    g.beginPath();
    g.roundRect(x, 6, 160, TAB_H - 12, 12);
    g.fill();
    g.stroke();
    g.fillStyle = active ? '#fff' : 'rgba(255, 255, 255, 0.55)';
    g.font = '600 20px monospace';
    g.fillText(tabs[i][0], x + 80, TAB_H / 2);
  }
  settingsTabTex.needsUpdate = true;
}

// Not-connected status line (diagnostic): which codes THIS device's registry holds.
function computerRegisteredLine() {
  const list = loadComputers(localStorage);
  if (!list.length) return 'NONE REGISTERED ON THIS DEVICE';
  return 'REGISTERED ' + (list.length === 1 ? list[0].code : list.length + ' COMPUTERS');
}

function drawComputersTab(ctx, W, H) {
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(8, 8, W - 16, H - 16, 14);
  ctx.fill();
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (!computerEntry) {
    if (settingsCursor === 0) {                    // the one button row
      ctx.fillStyle = 'rgba(255, 255, 0, 0.25)';
      ctx.strokeStyle = '#ff6';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect(24, 60 - 26, W - 48, 52, 10);
      ctx.fill();
      ctx.stroke();
    }
    ctx.fillStyle = settingsCursor === 0 ? '#fff' : 'rgba(255, 255, 255, 0.85)';
    ctx.font = '600 30px monospace';
    ctx.fillText('ADD COMPUTER', W / 2, 60);
    ctx.fillStyle = 'rgba(160, 255, 160, 0.85)';   // status line: text only, never selectable
    ctx.font = '600 20px monospace';
    ctx.fillText(computerStatus || (computerScreens.size ? computerScreens.size + ' CONNECTED' : computerRegisteredLine()), W / 2, 118);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.font = '15px monospace';
    ctx.fillText('trigger: add computer - stick up: tabs', W / 2, 160);
    ctx.fillText('Y: close', W / 2, 184);
  } else {
    const e = computerEntry;
    ctx.fillStyle = '#fff';
    ctx.font = '600 30px monospace';
    ctx.fillText('COMPUTER CODE', W / 2, 60);
    const bw = 64, gap = 12, x0 = (W - (6 * bw + 5 * gap)) / 2;
    for (let i = 0; i < 6; i++) {
      const x = x0 + i * (bw + gap), sel = i === e.slot;
      ctx.fillStyle = sel ? 'rgba(255, 255, 0, 0.25)' : 'rgba(255, 255, 255, 0.08)';
      ctx.strokeStyle = sel ? '#ff6' : 'rgba(255, 255, 255, 0.35)';
      ctx.lineWidth = sel ? 4 : 2;
      ctx.beginPath();
      ctx.roundRect(x, 130, bw, 96, 10);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 64px monospace';
      ctx.fillText(e.slots[i], x + bw / 2, 180);
      if (sel) {                                   // up / down cycle markers
        ctx.fillStyle = '#ff6';
        ctx.beginPath(); ctx.moveTo(x + bw / 2, 104); ctx.lineTo(x + bw / 2 - 12, 120); ctx.lineTo(x + bw / 2 + 12, 120); ctx.fill();
        ctx.beginPath(); ctx.moveTo(x + bw / 2, 252); ctx.lineTo(x + bw / 2 - 12, 236); ctx.lineTo(x + bw / 2 + 12, 236); ctx.fill();
      }
    }
    if (e.error) {
      ctx.fillStyle = '#f55';
      ctx.font = '600 24px monospace';
      ctx.fillText(e.error, W / 2, 292);
    }
    ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.font = '15px monospace';
    ctx.fillText('stick L/R: slot - stick U/D: character', W / 2, 334);
    ctx.fillText('trigger: connect - X: cancel', W / 2, 358);
    ctx.fillText('desktop: arrows or type - Enter - Esc', W / 2, 382);
  }
  settingsTex.needsUpdate = true;
}

// Debug handle for console-driven verification (renderer + visibility RTs).
window.__hi_dbg = { r: renderer, pixelRTs: () => [pixelRT, pixelMaskRT], vis: () => [visRT, visRT2], eyeCams: () => [visEyeL, visEyeR] };

// ── ?fakexr=1: desktop XR simulation — exercises the per-eye vis branch locally ──
const __dbgParams = new URLSearchParams(location.search);
if (__dbgParams.has('fakexr')) {
  const fakeSubL = new THREE.PerspectiveCamera();
  const fakeSubR = new THREE.PerspectiveCamera();
  fakeSubL.viewport = new THREE.Vector4();
  fakeSubR.viewport = new THREE.Vector4();
  const fakeXR = new THREE.ArrayCamera([fakeSubL, fakeSubR]);
  const _fRight = new THREE.Vector3();
  function __syncFakeXR() {
    camera.updateMatrixWorld(true);
    const W = renderer.domElement.width, H = renderer.domElement.height;
    fakeSubL.viewport.set(0, 0, W / 2, H);
    fakeSubR.viewport.set(W / 2, 0, W / 2, H);
    fakeSubL.projectionMatrix.copy(camera.projectionMatrix);
    fakeSubR.projectionMatrix.copy(camera.projectionMatrix);
    fakeXR.projectionMatrix.copy(camera.projectionMatrix);
    fakeXR.matrixWorld.copy(camera.matrixWorld);
    fakeXR.matrixWorldInverse.copy(camera.matrixWorldInverse);
    fakeSubL.layers.mask = camera.layers.mask | 0b010;   // as WebXRManager.updateCamera does
    fakeSubR.layers.mask = camera.layers.mask | 0b100;
    fakeXR.layers.mask = fakeSubL.layers.mask | fakeSubR.layers.mask;
    for (const pair of [[fakeSubL, -0.032], [fakeSubR, 0.032]]) {
      const sub = pair[0], dx = pair[1];
      sub.matrixWorld.copy(camera.matrixWorld);
      _fRight.setFromMatrixColumn(camera.matrixWorld, 0);
      sub.matrixWorld.elements[12] += _fRight.x * dx;
      sub.matrixWorld.elements[13] += _fRight.y * dx;
      sub.matrixWorld.elements[14] += _fRight.z * dx;
      sub.matrixWorldInverse.copy(sub.matrixWorld).invert();
    }
  }
  renderer.xr.isPresenting = true;
  renderer.xr.getCamera = function () { __syncFakeXR(); return fakeXR; };
  window.__fakeXR = true;
}

// ── ?dbg=1: flashlight diagnostics panel + visibility thumbnails ──
if (__dbgParams.has('dbg')) {
  const dCan = document.createElement('canvas');
  dCan.width = 512; dCan.height = 300;
  const dCtx = dCan.getContext('2d');
  const dTex = new THREE.CanvasTexture(dCan);
  const dPanel = new THREE.Mesh(
    new THREE.PlaneGeometry(0.62, 0.363),
    new THREE.MeshBasicMaterial({ map: dTex, transparent: true, depthTest: false, depthWrite: false })
  );
  dPanel.renderOrder = 3500;
  dPanel.position.set(0, 0.5, -1.05);
  camera.add(dPanel);
  const mkThumb = (tex, x) => {
    const q = new THREE.Mesh(new THREE.PlaneGeometry(0.24, 0.24),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false }));
    q.renderOrder = 3501;
    q.position.set(x, 0.2, -0.9);
    camera.add(q);
    return q;
  };
  let tL = null, tR = null;
  const readBuf = new Uint8Array(1024 * 1024 * 4);
  const stats = { nzL: -1, maxL: -1, nzR: -1, maxR: -1 };
  let lastRead = 0, lastText = 0;
  const mPos = (m) => [m.elements[12], m.elements[13], m.elements[14]].map(v => v.toFixed(2)).join(',');
  function __dbgCount(rt, which) {
    renderer.readRenderTargetPixels(rt, 0, 0, 1024, 1024, readBuf);
    let nz = 0, mx = 0;
    for (let i = 3; i < readBuf.length; i += 4) {
      const a = readBuf[i];
      if (a > 8) { nz++; if (a > mx) mx = a; }
    }
    if (which === 0) { stats.nzL = nz; stats.maxL = mx; } else { stats.nzR = nz; stats.maxR = mx; }
  }
  window.__dbgTick = function () {
    const now = performance.now();
    if (!tL && visRT) {
      tL = mkThumb(visRT.texture, -0.42);
      if (visRT2) tR = mkThumb(visRT2.texture, 0.42);
    }
    if (now - lastRead > 1000 && visRT) {
      lastRead = now;
      __dbgCount(visRT, 0);
      if (visRT2) __dbgCount(visRT2, 1);
    }
    if (now - lastText > 250) {
      lastText = now;
      const u = coneDarkness && coneDarkness.material.uniforms;
      const subs = renderer.xr.getCamera ? renderer.xr.getCamera().cameras : [];
      const ok = stats.nzL > 5000;
      dCtx.clearRect(0, 0, 512, 300);
      dCtx.fillStyle = 'rgba(0,0,0,0.75)';
      dCtx.fillRect(0, 0, 512, 300);
      dCtx.fillStyle = ok ? '#00ff88' : '#ff4444';
      dCtx.font = 'bold 26px monospace';
      dCtx.fillText(ok ? 'VIS RT: OK' : 'VIS RT: EMPTY', 14, 30);
      dCtx.fillStyle = '#ffffff';
      dCtx.font = '15px monospace';
      const lines = [
        'presenting=' + renderer.xr.isPresenting + ' fake=' + !!window.__fakeXR + ' subs=' + subs.length,
        'buf=' + renderer.domElement.width + 'x' + renderer.domElement.height +
          ' uHalfW=' + (u ? u.uHalfW.value.toFixed(0) : '?') + ' uBufH=' + (u ? u.uBufH.value.toFixed(0) : '?'),
        'visL nz=' + stats.nzL + ' max=' + stats.maxL + '  visR nz=' + stats.nzR + ' max=' + stats.maxR,
        'eyeL=' + (visEyeL ? mPos(visEyeL.matrixWorld) : '?'),
        'eyeR=' + (visEyeR ? mPos(visEyeR.matrixWorld) : '?'),
        'light=' + (flashlightModel ? mPos(flashlightModel.matrixWorld) : '?'),
        'bright=' + roomBrightness + ' mask=' + maskStrength +
          ' falloff=' + flashFalloffFt + 'ft fade=' + flashFade
      ];
      for (let i = 0; i < lines.length; i++) dCtx.fillText(lines[i], 14, 58 + i * 22);
      dTex.needsUpdate = true;
    }
  };
  dPanel.visible = true;
}

// Boot: restore FLASHLIGHT MODE (persisted). Runs at the very end of module evaluation so
// every binding exists and the first rendered frame already has the light on.
if (localStorage.getItem('mrh-flashlight-mode') === '1') toggleFlashlightMode();
