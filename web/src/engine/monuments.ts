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

/** Four-tower Baroque hilltop castle with red terracotta hipped roofs and warm architectural night uplighting. */
function castleParts(): Part[] {
  const WHITE: [number, number, number] = [0.91, 0.89, 0.84];
  const STONE: [number, number, number] = [0.76, 0.72, 0.65];
  const ROOF: [number, number, number] = [0.64, 0.24, 0.15];
  const UPLIGHT: [number, number, number] = [0.55, 0.42, 0.22];
  const parts: Part[] = [
    // Bastion terrace base
    { g: box(106, 10, 96, 0, 3, 0), col: STONE, emit: [0.18, 0.14, 0.08], fx: 2 },
    // Four wings framing the central courtyard
    { g: box(74, 22, 16, 0, 18, -26), col: WHITE, emit: UPLIGHT, fx: 2 },
    { g: box(74, 22, 16, 0, 18, 26), col: WHITE, emit: UPLIGHT, fx: 2 },
    { g: box(16, 22, 40, -29, 18, 0), col: WHITE, emit: UPLIGHT, fx: 2 },
    { g: box(16, 22, 40, 29, 18, 0), col: WHITE, emit: UPLIGHT, fx: 2 },
    // Red terracotta hipped roofs over the four wings
    { g: pyramidRoof(76, 8, 18, 0, 33, -26), col: ROOF },
    { g: pyramidRoof(76, 8, 18, 0, 33, 26), col: ROOF },
    { g: pyramidRoof(18, 8, 56, -29, 33, 0), col: ROOF },
    { g: pyramidRoof(18, 8, 56, 29, 33, 0), col: ROOF },
  ];
  // Signature four corner towers (SW Crown Tower slightly taller)
  for (const [cx, cz, th] of [[-34, 30, 44], [34, 30, 39], [-34, -30, 39], [34, -30, 39]] as const) {
    parts.push(
      { g: box(13, th, 13, cx, th / 2 + 5, cz), col: WHITE, emit: [0.68, 0.52, 0.28], fx: 2 },
      { g: pyramidRoof(14.5, 10, 14.5, cx, th + 10, cz), col: ROOF },
    );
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
  const RUST: [number, number, number] = [0.56, 0.36, 0.28];
  const DARK: [number, number, number] = [0.24, 0.26, 0.30];
  const parts: Part[] = [
    { g: box(68, 10, 68, 0, 5, 0), col: [0.64, 0.62, 0.58] },
  ];
  // 7 cantilevered stepped tiers widening upward
  for (let i = 0; i < 7; i++) {
    const w = 24 + i * 7.8;
    const y = 14 + i * 6.8;
    parts.push(
      { g: box(w, 4.2, w, 0, y, 0), col: RUST, emit: [0.30, 0.20, 0.12], fx: 2 },
      { g: box(w - 1.5, 2.4, w - 1.5, 0, y + 3.2, 0), col: DARK, emit: [0.65, 0.56, 0.36] },
    );
  }
  parts.push({ g: box(76, 4, 76, 0, 62, 0), col: [0.46, 0.44, 0.42] });
  return parts;
}

/** Hilltop stone colonnade and soaring granite obelisk (Slavín). */
function obeliskParts(): Part[] {
  const STONE: [number, number, number] = [0.86, 0.85, 0.82];
  const BRONZE: [number, number, number] = [0.35, 0.33, 0.28];
  return [
    { g: box(36, 5, 28, 0, 2.5, 0), col: STONE, emit: [0.28, 0.24, 0.18], fx: 2 },
    { g: box(24, 9, 18, 0, 9.5, 0), col: STONE, emit: [0.38, 0.34, 0.24], fx: 2 },
    { g: cyl(1.3, 3.2, 39.5, 4, 0, 33.5, 0), col: STONE, emit: [0.55, 0.48, 0.34], fx: 2 },
    { g: cyl(0.8, 1.1, 8, 8, 0, 57, 0), col: BRONZE, emit: [0.35, 0.30, 0.18], fx: 3 },
  ];
}

function buildParts(kind: Spec['kind']): Part[] {
  switch (kind) {
    case 'castle': return castleParts();
    case 'ufo-bridge': return ufoBridgeParts();
    case 'tv-tower': return tvTowerParts();
    case 'cathedral-spire': return cathedralSpireParts();
    case 'pyramid': return pyramidParts();
    case 'obelisk': return obeliskParts();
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
