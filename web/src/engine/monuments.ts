import * as THREE from 'three';
import { COMMON_FRAG, COMMON_VERT, U } from './env.ts';
import type { City } from '../../../shared/city.ts';

type Spec = NonNullable<City['monuments']>[number];

interface Part {
  g: THREE.BufferGeometry;
  col: [number, number, number];
  /** RGB night glow (scales with uLamps) */
  emit?: [number, number, number];
  /** 1 = pulsing red aviation beacon, 2 = warm architectural floodlight up-gradient, 3 = metallic/gilded specularity */
  fx?: number;
}

const VERT = COMMON_VERT + /* glsl */ `
attribute vec3 aCol; attribute vec3 aEmit; attribute float aFx;
varying vec3 vW; varying vec3 vN; varying vec3 vCol; varying vec3 vEmit; varying float vFx; varying float vY;
void main(){
  vec4 w = modelMatrix * vec4(position, 1.);
  vW = w.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  vCol = aCol; vEmit = aEmit; vFx = aFx; vY = position.y;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const FRAG = COMMON_FRAG + /* glsl */ `
varying vec3 vW; varying vec3 vN; varying vec3 vCol; varying vec3 vEmit; varying float vFx; varying float vY;
void main(){
  REFLCLIP
  vec3 N = normalize(vN);
  vec3 V = normalize(cameraPosition - vW);
  if (dot(N, V) < 0.) N = -N;
  float n = noise(vW.xz * .12 + vW.y * .07);
  vec3 alb = vCol * (.93 + .14 * n);
  float sn = uSnow * smoothstep(.55, .88, N.y) * .85;
  alb = mix(alb, vec3(.88, .90, .94), sn);
  alb *= 1. - .18 * uWet * (1. - sn);
  if (uPlain > 0.) alb = mix(alb, vec3(.78, .76, .72), uPlain);
  float ao = mix(.62, 1., smoothstep(-2., 18., vY));
  vec3 c = lit(alb, N, vW, ao);
  if (vFx > 2.5) {
    vec3 R = reflect(-V, N);
    float fr = .25 + .75 * pow(1. - max(dot(N, V), 0.), 4.);
    c = mix(c, sky(vec3(R.x, max(R.y, .02), R.z)) * alb * 1.4, fr * .55);
    c += uSunCol * pow(max(dot(R, uSunDir), 0.), 70.) * .9 * (1. - uCloud);
  }
  vec3 em = vEmit * uLamps;
  if (vFx > .5 && vFx < 1.5) em *= .35 + .65 * smoothstep(-.2, .8, sin(uTime * 2.2));
  else if (vFx > 1.5 && vFx < 2.5) em *= .55 + .65 * smoothstep(0., 38., vY);
  c += em;
  if (uXray > .01) c = mix(c, c * .3 + vec3(.012, .018, .026), uXray);
  gl_FragColor = vec4(fog(c, vW, cameraPosition), 1.);
}`;

const DEPTH_MAT = new THREE.ShaderMaterial({
  vertexShader: 'void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
  fragmentShader: 'void main(){}',
  side: THREE.DoubleSide,
  colorWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: 1.6,
  polygonOffsetUnits: 2,
});

function box(w: number, h: number, d: number, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  return g;
}

function cyl(rt: number, rb: number, h: number, seg: number, x = 0, y = 0, z = 0, rx = 0, rz = 0): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(rt, rb, h, seg);
  if (rx) g.rotateX(rx);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  return g;
}

function pyramidRoof(w: number, h: number, d: number, x = 0, y = 0, z = 0): THREE.BufferGeometry {
  const g = new THREE.ConeGeometry(Math.hypot(w, d) * 0.5, h, 4);
  g.rotateY(Math.PI / 4);
  g.scale(w / Math.hypot(w, d) * Math.SQRT2, 1, d / Math.hypot(w, d) * Math.SQRT2);
  g.translate(x, y, z);
  return g;
}

/** Merge parts into one indexed BufferGeometry with per-vertex colour, night emission, and effect tag. */
function merge(parts: Part[]): THREE.BufferGeometry {
  let vTot = 0, iTot = 0;
  const nonIdx = parts.map((p) => {
    const g = p.g.index ? p.g.toNonIndexed() : p.g;
    g.computeVertexNormals();
    const pos = g.getAttribute('position');
    vTot += pos.count;
    iTot += pos.count;
    return { g, p };
  });
  const pos = new Float32Array(vTot * 3);
  const norm = new Float32Array(vTot * 3);
  const col = new Float32Array(vTot * 3);
  const emit = new Float32Array(vTot * 3);
  const fx = new Float32Array(vTot);
  let vo = 0;
  for (const { g, p } of nonIdx) {
    const gp = g.getAttribute('position') as THREE.BufferAttribute;
    const gn = g.getAttribute('normal') as THREE.BufferAttribute;
    const em = p.emit ?? [0, 0, 0];
    const f = p.fx ?? 0;
    for (let i = 0; i < gp.count; i++) {
      const o = (vo + i) * 3;
      pos[o] = gp.getX(i); pos[o + 1] = gp.getY(i); pos[o + 2] = gp.getZ(i);
      norm[o] = gn.getX(i); norm[o + 1] = gn.getY(i); norm[o + 2] = gn.getZ(i);
      col[o] = p.col[0]; col[o + 1] = p.col[1]; col[o + 2] = p.col[2];
      emit[o] = em[0]; emit[o + 1] = em[1]; emit[o + 2] = em[2];
      fx[vo + i] = f;
    }
    vo += gp.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  out.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
  out.setAttribute('aEmit', new THREE.BufferAttribute(emit, 3));
  out.setAttribute('aFx', new THREE.BufferAttribute(fx, 1));
  out.computeBoundingSphere();
  return out;
}

/** Four-tower Baroque hilltop castle with sculpted window bays, terracotta hipped roofs, and subtle architectural uplighting. */
function castleParts(): Part[] {
  const WHITE: [number, number, number] = [0.90, 0.87, 0.81];
  const STONE: [number, number, number] = [0.70, 0.66, 0.59];
  const ROOF: [number, number, number] = [0.62, 0.23, 0.14];
  const WIN: [number, number, number] = [0.16, 0.19, 0.23];
  const WIN_LIT: [number, number, number] = [0.85, 0.66, 0.34];
  const UPLIGHT: [number, number, number] = [0.22, 0.16, 0.08];
  const parts: Part[] = [
    // Bastion retaining walls
    { g: box(106, 9, 94, 0, 2.5, 0), col: STONE, emit: [0.08, 0.06, 0.03], fx: 2 },
    // Four Baroque wings framing the central courtyard
    { g: box(72, 21, 15, 0, 17.5, -25), col: WHITE, emit: UPLIGHT, fx: 2 },
    { g: box(72, 21, 15, 0, 17.5, 25), col: WHITE, emit: UPLIGHT, fx: 2 },
    { g: box(15, 21, 36, -28.5, 17.5, 0), col: WHITE, emit: UPLIGHT, fx: 2 },
    { g: box(15, 21, 36, 28.5, 17.5, 0), col: WHITE, emit: UPLIGHT, fx: 2 },
    // Red terracotta hipped roofs
    { g: pyramidRoof(74, 7.5, 17, 0, 31.8, -25), col: ROOF },
    { g: pyramidRoof(74, 7.5, 17, 0, 31.8, 25), col: ROOF },
    { g: pyramidRoof(17, 7.5, 52, -28.5, 31.8, 0), col: ROOF },
    { g: pyramidRoof(17, 7.5, 52, 28.5, 31.8, 0), col: ROOF },
  ];
  // Rhythmic Baroque window rows on north & south facades
  for (const zSign of [-1, 1]) {
    for (let fl = 0; fl < 3; fl++) {
      const y = 11.5 + fl * 5.6;
      for (let i = -5; i <= 5; i++) {
        const lit = ((i * 7 + fl * 13 + zSign * 3) & 7) < 2;
        parts.push({ g: box(2.2, 3.0, 0.5, i * 5.6, y, zSign * 32.6), col: WIN, emit: lit ? WIN_LIT : [0, 0, 0] });
      }
    }
  }
  // Rhythmic Baroque window rows on east & west facades
  for (const xSign of [-1, 1]) {
    for (let fl = 0; fl < 3; fl++) {
      const y = 11.5 + fl * 5.6;
      for (let i = -3; i <= 3; i++) {
        const lit = ((i * 5 + fl * 11 + xSign) & 7) < 2;
        parts.push({ g: box(0.5, 3.0, 2.2, xSign * 36.1, y, i * 5.8), col: WIN, emit: lit ? WIN_LIT : [0, 0, 0] });
      }
    }
  }
  // Four iconic corner towers (SW Crown Tower taller)
  for (const [cx, cz, th] of [[-33, 29, 43], [33, 29, 37], [-33, -29, 37], [33, -29, 37]] as const) {
    parts.push(
      { g: box(12.5, th, 12.5, cx, th / 2 + 5, cz), col: WHITE, emit: [0.28, 0.21, 0.11], fx: 2 },
      { g: pyramidRoof(14, 9.5, 14, cx, th + 9.5, cz), col: ROOF },
    );
  }
  return parts;
}

/** Sweeping tilted white parabolic steel arch bridge with double hanger cables (Most Apollo). */
function archBridgeParts(): Part[] {
  const WHITE: [number, number, number] = [0.92, 0.92, 0.90];
  const CABLE: [number, number, number] = [0.68, 0.70, 0.72];
  const UPLIGHT: [number, number, number] = [0.36, 0.40, 0.48];
  const parts: Part[] = [];
  const span = 230, rise = 36, deckY = 13, segs = 22, leanX = 11;
  // Parabolic arch segments along Z (-span/2 .. +span/2), leaning gently east
  for (let i = 0; i < segs; i++) {
    const t0 = i / segs, t1 = (i + 1) / segs;
    const u0 = t0 * 2 - 1, u1 = t1 * 2 - 1;
    const z0 = u0 * span * 0.5, z1 = u1 * span * 0.5;
    const h0 = (1 - u0 * u0) * rise, h1 = (1 - u1 * u1) * rise;
    const y0 = deckY + h0, y1 = deckY + h1;
    const x0 = (1 - u0 * u0) * leanX, x1 = (1 - u1 * u1) * leanX;
    const len = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    const midX = (x0 + x1) * 0.5, midY = (y0 + y1) * 0.5, midZ = (z0 + z1) * 0.5;
    const rx = Math.atan2(y1 - y0, z1 - z0);
    // Twin converging steel ribs forming the iconic curved arch
    const spread = 13.5 * Math.abs((u0 + u1) * 0.5) + 2.2;
    for (const s of [-1, 1]) {
      parts.push({ g: box(2.1, 2.4, len + 0.6, midX + s * spread * 0.5, midY, midZ, -rx), col: WHITE, emit: UPLIGHT, fx: 2 });
    }
    // Vertical/angled steel suspension hangers down to the bridge deck
    if (i > 0 && i < segs - 1 && i % 2 === 0 && h0 > 4) {
      for (const s of [-1, 1]) {
        const hx = x0 + s * (13.5 * Math.abs(u0) + 2.2) * 0.5;
        const dx = s * 13.5 - hx;
        const hLen = Math.hypot(dx, h0);
        const rz = Math.atan2(dx, h0);
        parts.push({ g: cyl(0.32, 0.32, hLen, 6, (hx + s * 13.5) * 0.5, deckY + h0 * 0.5, z0, 0, rz), col: CABLE, emit: [0.12, 0.14, 0.18] });
      }
    }
  }
  return parts;
}

/** Single-pylon cable-stayed bridge with tilted twin legs, circular glowing UFO observation saucer, and stay cables. */
function ufoBridgeParts(): Part[] {
  const STEEL: [number, number, number] = [0.76, 0.77, 0.78];
  const DARK: [number, number, number] = [0.34, 0.36, 0.39];
  const GLASS: [number, number, number] = [0.22, 0.34, 0.42];
  const UFO_GLOW: [number, number, number] = [1.0, 0.80, 0.46];
  const parts: Part[] = [];
  // Tilted twin A-frame pylon legs leaning south (+z) by ~17°
  const tilt = 0.28;
  const h = 86;
  const topZ = Math.sin(tilt) * h;
  const topY = Math.cos(tilt) * h;
  parts.push(
    { g: box(3.6, h, 4.2, -9.5, topY / 2, topZ / 2, tilt, 0, -0.08), col: STEEL, emit: [0.25, 0.26, 0.30], fx: 2 },
    { g: box(3.6, h, 4.2, 9.5, topY / 2, topZ / 2, tilt, 0, 0.08), col: STEEL, emit: [0.25, 0.26, 0.30], fx: 2 },
    // Cross-bracing strut
    { g: box(18, 2.8, 3.2, 0, topY * 0.55, topZ * 0.55), col: DARK },
    // Lower saucer dome + glowing 360° panoramic restaurant glass ring + upper observation deck
    { g: cyl(15.5, 9.5, 4.2, 28, 0, topY - 1.5, topZ), col: STEEL, emit: [0.3, 0.34, 0.4] },
    { g: cyl(15.2, 15.2, 3.4, 28, 0, topY + 2.3, topZ), col: GLASS, emit: UFO_GLOW, fx: 3 },
    { g: cyl(12.8, 15.8, 2.8, 28, 0, topY + 5.2, topZ), col: STEEL, emit: [0.32, 0.36, 0.42] },
    // Aviation warning beacon atop the saucer
    { g: cyl(0.7, 0.7, 4.5, 8, 0, topY + 8.5, topZ), col: [0.85, 0.12, 0.10], emit: [1.5, 0.12, 0.08], fx: 1 },
  );
  // Fan of steel stay cables reaching north (-z) across the Danube deck
  const deckY = 16;
  for (const dist of [75, 135, 195, 255]) {
    const dy = topY - 4 - deckY;
    const dz = topZ + dist;
    const len = Math.hypot(dy, dz);
    const ang = Math.atan2(dz, dy);
    parts.push({ g: cyl(0.45, 0.45, len, 6, 0, (topY - 4 + deckY) / 2, (topZ - dist) / 2, ang), col: DARK });
  }
  // Backstay cables anchored south (+z)
  for (const dist of [52, 72]) {
    const dy = topY - 4 - deckY;
    const dz = dist - topZ;
    const len = Math.hypot(dy, dz);
    const ang = -Math.atan2(dz, dy);
    parts.push({ g: cyl(0.45, 0.45, len, 6, 0, (topY - 4 + deckY) / 2, (topZ + dist) / 2, ang), col: DARK });
  }
  return parts;
}

/** Modernist double-pyramid TV tower with panoramic restaurant band and red/white mast + aviation beacon. */
function tvTowerParts(): Part[] {
  const CONC: [number, number, number] = [0.84, 0.83, 0.80];
  const RED: [number, number, number] = [0.82, 0.16, 0.14];
  const GLASS: [number, number, number] = [0.22, 0.32, 0.40];
  return [
    // Concrete shaft + double-pyramid pod
    { g: cyl(5.2, 7.5, 72, 8, 0, 36, 0), col: CONC, emit: [0.20, 0.19, 0.17], fx: 2 },
    { g: cyl(14.5, 5.5, 16, 4, 0, 74, 0), col: CONC, emit: [0.28, 0.25, 0.22], fx: 2 },
    { g: cyl(14.0, 14.0, 4.5, 4, 0, 83, 0), col: GLASS, emit: [1.0, 0.82, 0.45], fx: 3 },
    { g: cyl(4.8, 14.5, 18, 4, 0, 94, 0), col: CONC },
    // Striped red & white broadcast mast
    { g: cyl(2.6, 3.6, 28, 10, 0, 117, 0), col: RED },
    { g: cyl(1.9, 2.6, 26, 10, 0, 144, 0), col: CONC },
    { g: cyl(1.2, 1.9, 24, 10, 0, 169, 0), col: RED },
    { g: cyl(0.6, 1.2, 14, 8, 0, 188, 0), col: CONC },
    { g: cyl(0.9, 0.9, 3.5, 8, 0, 196, 0), col: RED, emit: [1.8, 0.12, 0.08], fx: 1 },
  ];
}

/** Neo-Gothic stone church tower & patina copper spire crowned with a gilded royal crown. */
function cathedralSpireParts(): Part[] {
  const STONE: [number, number, number] = [0.76, 0.72, 0.64];
  const COPPER: [number, number, number] = [0.25, 0.39, 0.34];
  const GOLD: [number, number, number] = [0.95, 0.74, 0.22];
  return [
    { g: box(16, 44, 16, 0, 22, 0), col: STONE, emit: [0.42, 0.34, 0.20], fx: 2 },
    { g: box(24, 24, 48, 0, 12, 24), col: STONE, emit: [0.32, 0.26, 0.16], fx: 2 },
    { g: pyramidRoof(26, 10, 50, 0, 29, 24), col: COPPER },
    { g: cyl(0.6, 8.2, 38, 8, 0, 63, 0), col: COPPER },
    // Gilded crown finial at 85 m
    { g: cyl(1.8, 1.4, 3.2, 12, 0, 83.5, 0), col: GOLD, emit: [0.85, 0.62, 0.16], fx: 3 },
  ];
}

/** Brutalist inverted stepped pyramid (Slovak Radio Building). */
function pyramidParts(): Part[] {
  const STEEL: [number, number, number] = [0.44, 0.41, 0.39];
  const DARK: [number, number, number] = [0.18, 0.20, 0.24];
  const PLINTH: [number, number, number] = [0.58, 0.56, 0.52];
  const parts: Part[] = [
    { g: box(68, 10, 68, 0, 5, 0), col: PLINTH },
  ];
  // 7 cantilevered stepped tiers widening upward (weathered steel + dark glazing bands)
  for (let i = 0; i < 7; i++) {
    const w = 24 + i * 7.8;
    const y = 14 + i * 6.8;
    parts.push(
      { g: box(w, 4.2, w, 0, y, 0), col: STEEL, emit: [0.22, 0.17, 0.12], fx: 2 },
      { g: box(w - 1.4, 2.4, w - 1.4, 0, y + 3.2, 0), col: DARK, emit: [0.72, 0.60, 0.36] },
    );
  }
  parts.push(
    { g: box(76, 4, 76, 0, 62, 0), col: [0.38, 0.36, 0.35] },
    { g: cyl(0.45, 0.9, 16, 8, 0, 72, 0), col: [0.65, 0.66, 0.68], emit: [1.4, 0.12, 0.08], fx: 1 },
  );
  return parts;
}

/** Hilltop stone colonnade and soaring granite obelisk (Slavín). */
function obeliskParts(): Part[] {
  const STONE: [number, number, number] = [0.86, 0.85, 0.82];
  const DARK: [number, number, number] = [0.30, 0.30, 0.29];
  const BRONZE: [number, number, number] = [0.35, 0.33, 0.28];
  const parts: Part[] = [
    { g: box(40, 3.5, 32, 0, 1.75, 0), col: STONE, emit: [0.24, 0.21, 0.16], fx: 2 },
    { g: box(22, 8.5, 16, 0, 7.75, 0), col: DARK },
    { g: box(26, 1.8, 20, 0, 12.6, 0), col: STONE, emit: [0.34, 0.30, 0.22], fx: 2 },
    { g: cyl(1.3, 3.2, 39.5, 4, 0, 33.2, 0), col: STONE, emit: [0.55, 0.48, 0.34], fx: 2 },
    { g: cyl(0.8, 1.1, 8, 8, 0, 56.8, 0), col: BRONZE, emit: [0.35, 0.30, 0.18], fx: 3 },
  ];
  for (const x of [-11.5, -7, -2.5, 2.5, 7, 11.5]) {
    for (const z of [-8.5, 8.5]) parts.push({ g: cyl(0.55, 0.65, 8.5, 8, x, 7.75, z), col: STONE, emit: [0.30, 0.26, 0.20], fx: 2 });
  }
  return parts;
}

/** Cliff-top medieval ruins of Devín Castle & Maiden Tower (Panenská veža) above the Danube-Morava confluence. */
function devinCastleParts(): Part[] {
  const ROCK: [number, number, number] = [0.64, 0.60, 0.54];
  const ROCK2: [number, number, number] = [0.56, 0.52, 0.47];
  const STONE: [number, number, number] = [0.76, 0.72, 0.64];
  const DARK: [number, number, number] = [0.58, 0.54, 0.48];
  const ROOF: [number, number, number] = [0.62, 0.28, 0.20];
  return [
    // Limestone cliff outcrop & stepped crag
    { g: cyl(28, 42, 16, 8, 0, 6, 0), col: ROCK },
    { g: cyl(19, 27, 14, 7, -4, 17, 2), col: ROCK2 },
    { g: cyl(8, 13, 18, 7, -28, 8, 10), col: ROCK },
    // Upper castle keep & palace ruins (warm night floodlight)
    { g: box(26, 11, 16, -2, 26, 0), col: STONE, emit: [0.46, 0.35, 0.20], fx: 2 },
    { g: box(12, 16, 12, 6, 30, -2), col: STONE, emit: [0.50, 0.38, 0.22], fx: 2 },
    { g: box(28, 3.2, 2, -2, 32.5, 7.2), col: DARK },
    { g: box(2, 5.5, 16, -14, 30, 0), col: DARK },
    // Middle terrace curtain walls & bastion
    { g: box(44, 7, 3.2, 8, 18, 13), col: STONE, emit: [0.34, 0.26, 0.16], fx: 2 },
    { g: box(3.2, 7, 28, 28, 18, 0), col: STONE, emit: [0.34, 0.26, 0.16], fx: 2 },
    { g: cyl(5.5, 6, 10, 10, 28, 19, 13), col: STONE, emit: [0.38, 0.28, 0.18], fx: 2 },
    { g: box(38, 6.5, 3, 6, 17, -14), col: DARK },
    // Iconic Maiden Tower (Panenská veža) on western cliff pinnacle
    { g: cyl(2.6, 3.1, 15, 10, -28, 22, 10), col: STONE, emit: [0.52, 0.39, 0.22], fx: 2 },
    { g: cyl(0, 3.2, 5.5, 10, -28, 32, 10), col: ROOF },
  ];
}

/** Zaha Hadid's Sky Park: 3 sculpted organic white-ribbed glass towers + Jurkovič Heating Plant brick hall & chimney. */
function skyparkParts(): Part[] {
  const SHELL: [number, number, number] = [0.90, 0.90, 0.88];
  const GLASS: [number, number, number] = [0.22, 0.34, 0.42];
  const BRICK: [number, number, number] = [0.56, 0.29, 0.22];
  const parts: Part[] = [];
  const towers: [number, number, number, number][] = [[-52, -16, 104, 0.4], [0, 36, 104, -0.2], [54, -8, 104, 0.8]];
  for (const [tx, tz, h, rot] of towers) {
    // Organic elliptical glass core + sculpted white balcony fins
    const core = cyl(14, 15.5, h, 14, tx, h * 0.5, tz);
    parts.push({ g: core, col: GLASS, emit: [0.45, 0.40, 0.28], fx: 3 });
    for (let i = 0; i < 6; i++) {
      const y = 10 + i * 16;
      const fin = box(33, 2.2, 22, tx, y, tz, 0, rot + i * 0.08);
      parts.push({ g: fin, col: SHELL, emit: [0.20, 0.20, 0.22] });
    }
    parts.push({ g: cyl(11, 14.5, 6, 14, tx, h + 3, tz), col: SHELL });
  }
  // Historic Jurkovič Heating Plant (brick hall + smokestack)
  parts.push(
    { g: box(32, 16, 20, -10, 8, -42), col: BRICK, emit: [0.25, 0.18, 0.12] },
    { g: cyl(1.6, 2.5, 42, 10, -26, 21, -48), col: BRICK },
  );
  return parts;
}

/** Slovak National Theatre (SND) new building: white travertine wings, glass rotunda, and copper-clad flytower. */
function theatreParts(): Part[] {
  const STONE: [number, number, number] = [0.89, 0.86, 0.80];
  const GLASS: [number, number, number] = [0.24, 0.36, 0.44];
  const COPPER: [number, number, number] = [0.28, 0.42, 0.36];
  return [
    { g: box(82, 12, 48, 0, 6, 0), col: STONE, emit: [0.22, 0.20, 0.16] },
    { g: box(52, 20, 34, 0, 16, -4), col: STONE, emit: [0.35, 0.30, 0.22], fx: 2 },
    // Curved waterfront glass foyer drum
    { g: cyl(22, 22, 15, 20, 0, 7.5, 22), col: GLASS, emit: [0.75, 0.62, 0.36], fx: 3 },
    // Flytower crown
    { g: box(28, 12, 24, 0, 31, -8), col: COPPER },
  ];
}

/** Danubiana Meulensteen Art Museum: iconic boat-prow peninsula museum jutting into the Danube at Čunovo. */
function danubianaParts(): Part[] {
  const WHITE: [number, number, number] = [0.92, 0.91, 0.88];
  const GLASS: [number, number, number] = [0.22, 0.35, 0.44];
  const STONE: [number, number, number] = [0.58, 0.56, 0.52];
  return [
    // Stone peninsula dike base
    { g: cyl(28, 36, 5, 8, 0, 2, 0), col: STONE },
    // Boat-hull museum gallery
    { g: box(52, 9, 22, 0, 8, 0), col: WHITE, emit: [0.42, 0.38, 0.28], fx: 2 },
    { g: cyl(0, 14, 18, 4, 30, 8, 0, 0, -Math.PI / 2), col: WHITE },
    { g: box(34, 3.5, 18, -4, 14.2, 0), col: GLASS, emit: [0.60, 0.52, 0.34], fx: 3 },
  ];
}

/** Danube Port (Pálenisko) harbour gantry cranes. */
function portCranesParts(): Part[] {
  const BLUE: [number, number, number] = [0.18, 0.42, 0.66];
  const YELLOW: [number, number, number] = [0.88, 0.68, 0.18];
  const parts: Part[] = [];
  for (const [cx, cz] of [[-95, -18], [0, 0], [95, 18]]) {
    parts.push(
      { g: box(10, 18, 10, cx, 9, cz), col: BLUE },
      { g: box(2.4, 24, 2.4, cx, 28, cz), col: YELLOW, emit: [0.25, 0.20, 0.08] },
      { g: box(32, 2.4, 2.4, cx + 10, 38, cz, 0, 0, 0.24), col: YELLOW },
      { g: cyl(0.7, 0.7, 3, 6, cx + 22, 43, cz), col: [0.9, 0.15, 0.1], emit: [1.4, 0.12, 0.08], fx: 1 },
    );
  }
  return parts;
}

function buildParts(kind: Spec['kind']): Part[] {
  switch (kind) {
    case 'castle': return castleParts();
    case 'devin-castle': return devinCastleParts();
    case 'ufo-bridge': return ufoBridgeParts();
    case 'arch-bridge': return archBridgeParts();
    case 'tv-tower': return tvTowerParts();
    case 'cathedral-spire': return cathedralSpireParts();
    case 'pyramid': return pyramidParts();
    case 'obelisk': return obeliskParts();
    case 'skypark': return skyparkParts();
    case 'theatre': return theatreParts();
    case 'danubiana': return danubianaParts();
    case 'port-cranes': return portCranesParts();
  }
}

/** Build all architectural 3D monuments listed in city.json, seated on terrain with shadows and water reflections. */
export function buildMonuments(specs: Spec[] | undefined, groundAt: (x: number, z: number) => number): THREE.Group | null {
  if (!specs?.length) return null;
  const mat = new THREE.ShaderMaterial({ uniforms: { ...U }, vertexShader: VERT, fragmentShader: FRAG, side: THREE.DoubleSide });
  const group = new THREE.Group();
  for (const s of specs) {
    const m = new THREE.Mesh(merge(buildParts(s.kind)), mat);
    const base = groundAt(s.x, s.z);
    m.position.set(s.x, base - 0.5, s.z);
    if (s.rot) m.rotation.y = s.rot;
    if (s.scale) m.scale.setScalar(s.scale);
    m.renderOrder = 7;
    m.userData.cast = true;
    m.userData.depth = DEPTH_MAT;
    m.userData.monument = s.name;
    m.updateMatrixWorld(true);
    group.add(m);
  }
  return group;
}
