// Regression guard (v=shadow72): the flashlight beam is DIMMED inside a blocker's shadow,
// never deleted. Source-level checks on the beam shader in js/main.js; the pixel-level
// coverage measurement is documented in the commit message. Run: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const start = main.indexOf('SHADOW INSIDE THE GLOW (shadow70) ----');
const end = main.indexOf('gl_FragColor = vec4(BEAM_COLOR, alpha);');
const shader = main.slice(start, end);

test('beam shader has no binary occlusion discard; occlusion goes through beamLit()', () => {
  assert.ok(start > 0 && end > start);
  assert.ok(!/wb\s*>\s*wMax/.test(shader), 'no hard wb > wMax discard');
  assert.ok(!/float wMax = occ/.test(main), 'wMax is no longer the blocker depth');
  assert.ok(/void beamLit\(vec3 P, float w, out float litO, out float litI\)/.test(shader));
  assert.ok(/1\.0 - \(loc \/ 5\.0\) \* \(cov \/ 16\.0\)/.test(shader), 'lit = 1 - local x coverage');
});

test('beam shader source is pure ASCII (Quest drivers reject non-ASCII)', () => {
  assert.ok(!/[^\x00-\x7F]/.test(main.slice(main.lastIndexOf('fragmentShader: `', start), main.indexOf('}`,', end))));
});

test('beam coverage taps read the beam depth map; SHINE THRU hides furniture from it (shadow72)', () => {
  assert.ok(/texture2D\(uBeamDepth, uv\)/.test(shader), 'taps sample uBeamDepth');
  assert.ok(!/texture2D\(uShadow/.test(shader), 'taps must not sample the surface shadow map');
  assert.ok(/p\.bcast\.visible = _worldVisible\(src\) && !recvOnly;/.test(main), 'SHINE THRU ON: furniture does not dim the beam; walls + monster always do');
  assert.ok(/r\.render\(beamCasterScene, lightCam\)/.test(main));
});

test('per-cone coverage + BEAM DEBUG (shadow71)', () => {
  assert.ok(/float R = 0\.5 \* uBeamTan \/ TAN_SHADOW;/.test(shader) && /float Ri = 0\.5 \* uInnerBeamTan \/ TAN_SHADOW;/.test(shader));
  assert.ok(/litI = 1\.0 - \(loc \/ 5\.0\) \* \(covI \/ 16\.0\)/.test(shader));
  assert.ok(/float tauI = DENSITY \* INNER_DENSITY \* chordInner \/ uDist;/.test(shader));
  assert.ok(/\(1\.0 - T1\) \* \(L1 \+ T1 \* L2\)/.test(shader));
  assert.ok(/mrh-beam-debug/.test(main) && /BEAM DEBUG: /.test(main) && /uBeamDebug > 0\.5/.test(main));
  assert.ok(/let beamDebug = _storedBeamDbg === null \? false/.test(main), 'default OFF');
});
