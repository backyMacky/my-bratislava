import * as THREE from 'three';
import { U } from './env.ts';
import { vehicleMat, vehicleDepth } from '../live/models.ts';
import type { Engine } from './engine.ts';

export interface RoadSeg {
  x0: number; y0: number; z0: number;
  x1: number; y1: number; z1: number;
  len: number;
  /** continuous along-road distance in metres from baked ribbon */
  s0: number; s1: number;
  /** unit tangent along the road */
  tx: number; tz: number;
  /** unit right normal (-tz, tx) */
  rx: number; rz: number;
  /** precomputed segment midpoint and pitch trig basis for zero-trig instance matrix composition */
  mx?: number; mz?: number; cosP?: number; sinP?: number;
  /** road class: 30 street, 31 avenue, 32 highway */
  cls: number;
  /** road total width in metres */
  w: number;
  lanes: number;
  oneway: boolean;
  seed: number;
}

class CarBuilder {
  p: number[] = []; n: number[] = []; c: number[] = []; g: number[] = [];
  private tri(a: number[], b: number[], c: number[], col: number[], tint: number, glow: number) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    for (const q of [a, b, c]) {
      this.p.push(q[0], q[1], q[2]);
      this.n.push(n[0] / l, n[1] / l, n[2] / l);
      this.c.push(col[0], col[1], col[2], tint);
      this.g.push(glow);
    }
  }
  private quad(a: number[], b: number[], c: number[], d: number[], col: number[], tint = 0, glow = 0) {
    this.tri(a, b, c, col, tint, glow);
    this.tri(a, c, d, col, tint, glow);
  }
  box(x: number, y: number, z: number, w: number, h: number, l: number, hex: string, o: { tint?: number; glow?: number; tx?: number; tz?: number; dz?: number } = {}) {
    const k = new THREE.Color(hex), col = [k.r, k.g, k.b];
    const { tint = 0, glow = 0, tx = 0, tz = 0, dz = 0 } = o;
    const X = w / 2, Z = l / 2;
    const a = [x - X, y, z - Z], b = [x + X, y, z - Z], c = [x + X, y, z + Z], d = [x - X, y, z + Z];
    const A = [x - X + tx, y + h, z - Z + tz + dz], B = [x + X - tx, y + h, z - Z + tz + dz], C = [x + X - tx, y + h, z + Z - tz + dz], D = [x - X + tx, y + h, z + Z - tz + dz];
    this.quad(A, D, C, B, col, tint, glow);
    this.quad(a, A, B, b, col, tint, glow);
    this.quad(b, B, C, c, col, tint, glow);
    this.quad(c, C, D, d, col, tint, glow);
    this.quad(d, D, A, a, col, tint, glow);
    return this;
  }
  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('col', new THREE.Float32BufferAttribute(this.c, 4));
    g.setAttribute('glow', new THREE.Float32BufferAttribute(this.g, 1));
    return g;
  }
}

const DARK = '#1c1e22', GLASS = '#1e2832', BODY = '#ffffff';

function sedanGeo(): THREE.BufferGeometry {
  const b = new CarBuilder();
  // Undercarriage & wheels
  b.box(0, 0.14, 0, 1.78, 0.28, 4.35, DARK);
  // Lower sculpted chassis (forward is -Z)
  b.box(0, 0.36, 0, 1.88, 0.56, 4.55, BODY, { tint: 1, tx: 0.06, tz: 0.12 });
  // Tapered glasshouse / cabin
  b.box(0, 0.90, 0.18, 1.62, 0.56, 2.35, GLASS, { tx: 0.16, tz: 0.42, dz: 0.06 });
  // Painted roof cap
  b.box(0, 1.44, 0.22, 1.32, 0.08, 1.46, BODY, { tint: 1 });
  // Dual warm LED headlights (-Z) & crisp ruby taillights (+Z)
  for (const s of [-0.62, 0.62]) {
    b.box(s, 0.58, -2.28, 0.34, 0.18, 0.10, '#fff7e0', { glow: 2 });
    b.box(s, 0.62, 2.28, 0.36, 0.18, 0.10, '#d81b1b', { glow: 3 });
  }
  return b.build();
}

function suvGeo(): THREE.BufferGeometry {
  const b = new CarBuilder();
  b.box(0, 0.16, 0, 1.88, 0.32, 4.30, DARK);
  b.box(0, 0.44, 0, 1.98, 0.64, 4.48, BODY, { tint: 1, tx: 0.05, tz: 0.10 });
  b.box(0, 1.06, 0.30, 1.74, 0.62, 2.75, GLASS, { tx: 0.14, tz: 0.32, dz: 0.12 });
  b.box(0, 1.66, 0.38, 1.48, 0.09, 2.02, BODY, { tint: 1 });
  for (const s of [-0.68, 0.68]) {
    b.box(s, 0.68, -2.25, 0.36, 0.20, 0.10, '#fff7e0', { glow: 2 });
    b.box(s, 0.72, 2.25, 0.36, 0.20, 0.10, '#d81b1b', { glow: 3 });
  }
  return b.build();
}

function vanGeo(): THREE.BufferGeometry {
  const b = new CarBuilder();
  b.box(0, 0.18, 0, 1.96, 0.34, 5.25, DARK);
  b.box(0, 0.46, 0.35, 2.08, 1.82, 4.65, '#f0eee8', { tint: 0.25, tx: 0.06, tz: 0.06 });
  b.box(0, 0.46, -2.25, 2.02, 0.85, 0.85, '#f0eee8', { tint: 0.25, tz: 0.15 });
  b.box(0, 1.28, -2.02, 1.90, 0.78, 0.56, GLASS, { tx: 0.08, tz: 0.22, dz: 0.12 });
  for (const s of [-0.72, 0.72]) {
    b.box(s, 0.72, -2.69, 0.34, 0.22, 0.10, '#fff7e0', { glow: 2 });
    b.box(s, 0.82, 2.69, 0.28, 0.34, 0.10, '#d81b1b', { glow: 3 });
  }
  return b.build();
}

const COLORS = [
  '#d8dadf', '#9da3ab', '#4b5058', '#1e2126', '#ebeae4',
  '#2c3f58', '#6e2626', '#2b4738', '#7d7365', '#36414d',
  '#c5c9ce', '#26292e', '#d6a638',
].map((hex) => new THREE.Color(hex));

const h1 = (n: number) => {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
};

interface Pool {
  mesh: THREE.InstancedMesh;
  tint: THREE.InstancedBufferAttribute;
  state: THREE.InstancedBufferAttribute;
  n: number;
  cap: number;
}

function makePool(geo: THREE.BufferGeometry, cap: number): Pool {
  const g = new THREE.BufferGeometry();
  for (const k of ['position', 'normal', 'col', 'glow']) g.setAttribute(k, geo.getAttribute(k));
  const tint = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
  const state = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2);
  g.setAttribute('iTint', tint);
  g.setAttribute('iState', state);
  const mesh = new THREE.InstancedMesh(g, vehicleMat, cap);
  mesh.frustumCulled = false;
  mesh.renderOrder = 10;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.userData.depth = vehicleDepth;
  mesh.matrixAutoUpdate = false;
  mesh.count = 0;
  mesh.visible = false;
  return { mesh, tint, state, n: 0, cap };
}

/**
 * Direct trig-free YXZ rotation + uniform scale + translation write into an InstancedMesh Float32Array.
 * Matches Euler(atan2(dy, len), atan2(-fx, -fz), 0, 'YXZ') + Matrix4.compose(pos, quat, (ex, ex, ex)).
 */
export function composeCarMatrix(
  out: Float32Array,
  mOff: number,
  x: number,
  y: number,
  z: number,
  fx: number,
  fz: number,
  cosP: number,
  sinP: number,
  ex: number,
): void {
  out[mOff] = -fz * ex;            out[mOff + 1] = 0;         out[mOff + 2] = fx * ex;             out[mOff + 3] = 0;
  out[mOff + 4] = -fx * sinP * ex; out[mOff + 5] = cosP * ex; out[mOff + 6] = -fz * sinP * ex;     out[mOff + 7] = 0;
  out[mOff + 8] = -fx * cosP * ex; out[mOff + 9] = -sinP * ex; out[mOff + 10] = -fz * cosP * ex;   out[mOff + 11] = 0;
  out[mOff + 12] = x;              out[mOff + 13] = y;        out[mOff + 14] = z;                  out[mOff + 15] = 1;
}

/** Real 3D instanced street cars driving smoothly along baked road and bridge ribbons. */
export class Traffic {
  group = new THREE.Group();
  private pools: [Pool, Pool, Pool];
  private baseGeos: THREE.BufferGeometry[];
  private wasActive = false;

  constructor(private en: Engine) {
    const g0 = sedanGeo(), g1 = suvGeo(), g2 = vanGeo();
    this.baseGeos = [g0, g1, g2];
    this.pools = [
      makePool(g0, 1400),
      makePool(g1, 850),
      makePool(g2, 350),
    ];
    for (const p of this.pools) {
      this.group.add(p.mesh);
      en.casters.push(p.mesh);
    }
    en.scene.add(this.group);
  }

  update(time: number) {
    const on = U.uTrafficOn.value > 0.5 && this.en.rig.pose.dist < 6200;
    if (!on) {
      if (this.wasActive) {
        for (const p of this.pools) { p.n = 0; p.mesh.count = 0; p.mesh.visible = false; }
        this.wasActive = false;
      }
      return;
    }

    const focus = this.en.rig.focus;
    const maxR = Math.min(3400, Math.max(1100, this.en.rig.pose.dist * 1.15));
    const maxR2 = maxR * maxR;
    const density = Math.max(0.28, U.uTraffic.value);
    // Slight miniature exaggeration when zoomed out so cars stay crisp and readable
    const ex = Math.min(1.9, Math.max(1.05, 0.9 + this.en.rig.pose.dist / 3200));

    const p0 = this.pools[0], p1 = this.pools[1], p2 = this.pools[2];
    p0.n = 0; p1.n = 0; p2.n = 0;

    const segs = this.en.city.activeRoads(focus.x, focus.z, maxR2);
    const nColors = COLORS.length;

    for (let si = 0; si < segs.length; si++) {
      const s = segs[si];
      const sSpan = s.s1 - s.s0;
      if (sSpan <= 0) continue;
      const invSpan = 1 / sSpan;
      const dxSeg = s.x1 - s.x0, dySeg = s.y1 - s.y0, dzSeg = s.z1 - s.z0;
      let cosP = s.cosP!, sinP0 = s.sinP!;
      if (cosP === undefined) {
        const hyp = Math.hypot(s.len, dySeg) || 1;
        cosP = s.len / hyp;
        sinP0 = dySeg / hyp;
      }

      const nLanes = Math.max(1, s.lanes);
      const laneW = Math.max(2.6, (s.w - (s.cls === 32 ? 2.0 : 1.4)) / nLanes);
      const baseSpeed = s.cls === 32 ? 22 : s.cls === 31 ? 13 : 8;
      const baseGap = s.cls === 32 ? 36 : s.cls === 31 ? 34 : 52;
      const invGap = 1 / baseGap;
      const jitterScale = baseGap * 0.30;
      const spawnProb = density * (s.cls === 32 ? 0.95 : s.cls === 31 ? 0.78 : 0.44);

      for (let ln = 0; ln < nLanes; ln++) {
        // Right-hand driving: lanes >= nLanes/2 travel forward (+1), others backward (-1)
        const dir = s.oneway ? 1 : ln >= nLanes * 0.5 ? 1 : -1;
        const speed = baseSpeed * (0.88 + 0.24 * h1(s.seed + ln * 13.7));
        const offset = -laneW * nLanes * 0.5 + (ln + 0.5) * laneW;
        const offX = s.rx * offset, offZ = s.rz * offset;
        // Continuous world-along position so cars glide seamlessly across curves, bridges, and tile seams
        const travel = dir * time * speed;
        const kStart = Math.floor((s.s0 - travel) * invGap) - 1;
        const kEnd = Math.ceil((s.s1 - travel) * invGap) + 1;

        const fx = dir * s.tx, fz = dir * s.tz, sinP = dir * sinP0;
        const m0 = -fz * ex, m2 = fx * ex;
        const m4 = -fx * sinP * ex, m5 = cosP * ex, m6 = -fz * sinP * ex;
        const m8 = -fx * cosP * ex, m9 = -sinP * ex, m10 = -fz * cosP * ex;
        const cidBase = s.seed * 97 + ln * 31;

        for (let k = kStart; k <= kEnd; k++) {
          const cid = cidBase + k * 7.3;
          if (h1(cid) > spawnProb) continue;
          const carS = k * baseGap + travel + (h1(cid + 1.9) - 0.5) * jitterScale;
          if (carS < s.s0 || carS >= s.s1) continue;

          const u = (carS - s.s0) * invSpan;
          const x = s.x0 + dxSeg * u + offX;
          const y = s.y0 + dySeg * u + 0.12;
          const z = s.z0 + dzSeg * u + offZ;

          const kindRoll = h1(cid + 5.1);
          const pool = kindRoll > 0.88 ? p2 : kindRoll > 0.55 ? p1 : p0;
          if (pool.n >= pool.cap) continue;

          const idx = pool.n++;
          const ma = pool.mesh.instanceMatrix.array as Float32Array;
          const mOff = idx * 16;
          ma[mOff] = m0;     ma[mOff + 1] = 0;   ma[mOff + 2] = m2;   ma[mOff + 3] = 0;
          ma[mOff + 4] = m4; ma[mOff + 5] = m5;  ma[mOff + 6] = m6;   ma[mOff + 7] = 0;
          ma[mOff + 8] = m8; ma[mOff + 9] = m9;  ma[mOff + 10] = m10; ma[mOff + 11] = 0;
          ma[mOff + 12] = x; ma[mOff + 13] = y;  ma[mOff + 14] = z;   ma[mOff + 15] = 1;

          const col = COLORS[(h1(cid + 11.3) * nColors) | 0];
          const ta = pool.tint.array as Float32Array, tOff = idx * 3;
          ta[tOff] = col.r; ta[tOff + 1] = col.g; ta[tOff + 2] = col.b;
          const sa = pool.state.array as Float32Array, sOff = idx * 2;
          sa[sOff] = h1(cid + 17.7); sa[sOff + 1] = 0;
        }
      }
    }

    let any = false;
    for (let i = 0; i < 3; i++) {
      const p = this.pools[i];
      p.mesh.count = p.n;
      p.mesh.visible = p.n > 0;
      if (p.n > 0) {
        any = true;
        p.mesh.instanceMatrix.clearUpdateRanges();
        p.mesh.instanceMatrix.addUpdateRange(0, p.n * 16);
        p.mesh.instanceMatrix.needsUpdate = true;
        p.tint.clearUpdateRanges();
        p.tint.addUpdateRange(0, p.n * 3);
        p.tint.needsUpdate = true;
        p.state.clearUpdateRanges();
        p.state.addUpdateRange(0, p.n * 2);
        p.state.needsUpdate = true;
      }
    }
    this.wasActive = any;
  }

  dispose() {
    for (const p of this.pools) {
      this.group.remove(p.mesh);
      const ci = this.en.casters.indexOf(p.mesh);
      if (ci >= 0) this.en.casters.splice(ci, 1);
      p.mesh.geometry.dispose();
      p.mesh.dispose();
    }
    for (const g of this.baseGeos) g.dispose();
    this.en.scene.remove(this.group);
  }
}
