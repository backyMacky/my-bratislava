/**
 * Bike share stations as small 3D docks.
 *
 * Close up, a station is a short concrete plinth with one post per dock. A post carries a bike where the feed says one is
 * parked: blue for a classic bike, a brighter teal for an electric one, a dull red for a bike docked but out of service.
 * An empty dock is a bare gray post. So a full station reads as a block of colour and an empty one as a row of gray.
 *
 * Further out, the docks give way to one coloured dot per station, by how many bikes can be rented: green for plenty,
 * amber for a few, red for none, gray for a station that is not renting. The dots are drawn by World (world.ts), which
 * reads `dockState` from here.
 *
 * Everything is in one instanced mesh, so 900 stations cost one draw call. Posts are laid out along the station's
 * long axis, two rows deep past 20 docks, so a 55-dock hub at Union Station is a believable length.
 */
import * as THREE from 'three';
import { COMMON_FRAG, COMMON_VERT, U } from '../engine/env.ts';

export interface DockCounts { bikes?: number; ebikes?: number; disabled?: number; docks?: number; docksOff?: number; capacity?: number; status?: string }
/** What one dock slot holds: 0 empty, 1 classic bike, 2 e-bike, 3 bike out of service, 4 dock out of service. */
export type Slot = 0 | 1 | 2 | 3 | 4;

/**
 * The slots of one station, in order. Bikes first (e-bikes, then classic), then broken bikes, then out-of-service docks,
 * then open docks. The feed does not say which physical dock holds which bike, so this is a faithful count, not a map
 * of the rack. The feed's counts do not always sum to its capacity (a station mid-update, or a dock not yet listed);
 * the slot count is the larger of the two, so nothing the feed reports is dropped.
 */
export function dockSlots(c: DockCounts): Slot[] {
  const bikes = Math.max(0, c.bikes ?? 0), e = Math.min(bikes, Math.max(0, c.ebikes ?? 0)), broken = Math.max(0, c.disabled ?? 0);
  const open = Math.max(0, c.docks ?? 0), off = Math.max(0, c.docksOff ?? 0);
  const reported = bikes + broken + open + off, n = Math.min(80, Math.max(reported, c.capacity ?? 0));
  const out = new Array<Slot>(n);
  let k = 0;
  for (let i = 0; i < e && k < n; i++) out[k++] = 2;
  for (let i = 0; i < bikes - e && k < n; i++) out[k++] = 1;
  for (let i = 0; i < broken && k < n; i++) out[k++] = 3;
  for (let i = 0; i < off && k < n; i++) out[k++] = 4;
  while (k < n) out[k++] = 0;
  return out;
}

/** The zoomed-out colour of a station: 3 not renting, 2 empty, 1 a few bikes, 0 plenty. */
export function dockState(c: DockCounts): 0 | 1 | 2 | 3 {
  if (c.status === 'Out of service' || c.status === 'Returns only') return 3;
  const b = c.bikes ?? 0, cap = c.capacity ?? 0;
  if (b <= 0) return 2;
  if (b <= 2 || (cap > 0 && b / cap < 0.2)) return 1;
  return 0;
}
export const DOT_COLOURS = ['#3fae6a', '#e0a23a', '#d0503f', '#8b9096'] as const;

/** Where each post of a station stands, in metres from the station point, along an axis turned `angle` radians. */
export function dockLayout(n: number, angle: number): { x: number; z: number }[] {
  const rows = n > 20 ? 2 : 1, per = Math.ceil(n / rows), step = 0.95, rowGap = 1.7, ca = Math.cos(angle), sa = Math.sin(angle), out = new Array<{ x: number; z: number }>(n);
  for (let i = 0; i < n; i++) {
    const r = (i / per) | 0, k = i - r * per, along = (k - (per - 1) * 0.5) * step, across = (r - (rows - 1) * 0.5) * rowGap;
    out[i] = { x: along * ca - across * sa, z: along * sa + across * ca };
  }
  return out;
}

const MAX = 24000;
const MAX_STATIONS = 2000;
const SLOT_R = [0.56, 0.18, 0.15, 0.66, 0.32];
const SLOT_G = [0.58, 0.47, 0.74, 0.27, 0.33];
const SLOT_B = [0.60, 0.78, 0.72, 0.22, 0.35];

function computeCounts(c: DockCounts) {
  const rawBikes = Math.max(0, c.bikes ?? 0);
  const rawE = Math.min(rawBikes, Math.max(0, c.ebikes ?? 0));
  const rawClassic = rawBikes - rawE;
  const rawBroken = Math.max(0, c.disabled ?? 0);
  const open = Math.max(0, c.docks ?? 0);
  const rawOff = Math.max(0, c.docksOff ?? 0);
  const slots = Math.min(80, Math.max(rawBikes + rawBroken + open + rawOff, c.capacity ?? 0));
  const ebikes = Math.min(slots, rawE);
  const classic = Math.min(slots - ebikes, rawClassic);
  const broken = Math.min(slots - ebikes - classic, rawBroken);
  const off = Math.min(slots - ebikes - classic - broken, rawOff);
  const availSig = (ebikes & 0x7f) | ((classic & 0x7f) << 7) | ((broken & 0x7f) << 14) | ((off & 0x7f) << 21);
  return { ebikes, classic, broken, off, slots, availSig };
}

/** Docks for every station on the map. `set` dirty-checks layout & availability so GPU buffers only upload changed slices; `update` fades them in and out with distance. */
export class Docks {
  mesh: THREE.InstancedMesh; private plinth: THREE.InstancedMesh; private col: THREE.InstancedBufferAttribute; private n = 0; private np = 0;
  /** Number of GPU buffer upload transactions performed (for diagnostics and micro-benchmarks). */
  uploads = 0;
  /** Total dock slot instances uploaded across calls (for diagnostics and micro-benchmarks). */
  uploadedSlots = 0;
  private stCount = -1;
  private stX = new Float32Array(MAX_STATIONS);
  private stY = new Float32Array(MAX_STATIONS);
  private stZ = new Float32Array(MAX_STATIONS);
  private stAngle = new Float32Array(MAX_STATIONS);
  private stSlots = new Uint8Array(MAX_STATIONS);
  private stAvail = new Int32Array(MAX_STATIONS);
  private stOffset = new Int32Array(MAX_STATIONS);
  private lastFade = -1;
  private lastVis = true;

  /** metres per pixel past which the docks fade out and the dots take over */
  static readonly NEAR = 0.2;
  constructor(private scene: THREE.Scene) {
    // a post: a slim upright with a bike-sized block on top; one box, scaled per instance
    const g = new THREE.BoxGeometry(0.34, 1, 1.5); g.translate(0, 0.5, 0);
    this.col = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 4), 4); this.col.setUsage(THREE.DynamicDrawUsage); g.setAttribute('iCol', this.col);
    const mat = new THREE.ShaderMaterial({
      uniforms: { ...U, uFade: { value: 1 } },
      vertexShader: COMMON_VERT + /* glsl */ `attribute vec4 iCol; varying vec3 vW; varying vec3 vN; varying vec4 vC; uniform float uFade;
        void main(){ vec4 w=modelMatrix*instanceMatrix*vec4(position,1.); vW=w.xyz; vN=normalize(mat3(instanceMatrix)*normal); vC=iCol; gl_Position=projectionMatrix*viewMatrix*w; }`,
      fragmentShader: COMMON_FRAG + /* glsl */ `varying vec3 vW; varying vec3 vN; varying vec4 vC; uniform float uFade;
        void main(){ if(uFade<.01) discard; vec3 N=normalize(vN); vec3 c=lit(vC.rgb,N,vW,mix(.7,1.,N.y*.5+.5));
          ${'' /* a bike's reflector and the dock's status light catch the street lamps after dark */}
          c+=vC.rgb*uLamps*(vC.a>.5?.55:.12); gl_FragColor=vec4(c,uFade); }`,
      transparent: true,
    });
    this.mesh = new THREE.InstancedMesh(g, mat, MAX); this.mesh.frustumCulled = false; this.mesh.count = 0; this.mesh.renderOrder = 12;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const pg = new THREE.BoxGeometry(1, 0.22, 1); pg.translate(0, 0.11, 0);
    const pm = mat.clone(); pm.uniforms = mat.uniforms;
    const pc = new THREE.InstancedBufferAttribute(new Float32Array(MAX_STATIONS * 4), 4); pg.setAttribute('iCol', pc); for (let i = 0; i < MAX_STATIONS; i++) pc.setXYZW(i, 0.62, 0.61, 0.58, 0);
    this.plinth = new THREE.InstancedMesh(pg, pm, MAX_STATIONS); this.plinth.frustumCulled = false; this.plinth.count = 0; this.plinth.renderOrder = 11;
    scene.add(this.mesh, this.plinth);
  }

  private writeStationSlots(
    baseIdx: number,
    sx: number,
    sy: number,
    sz: number,
    ca: number,
    sa: number,
    slots: number,
    ebikes: number,
    classic: number,
    broken: number,
    off: number,
  ): number {
    const rows = slots > 20 ? 2 : 1, per = Math.ceil(slots / rows);
    const halfPer = (per - 1) * 0.5, halfRow = (rows - 1) * 0.5;
    const ma = this.mesh.instanceMatrix.array as Float32Array;
    const caArr = this.col.array as Float32Array;
    const eEnd = ebikes, cEnd = eEnd + classic, bEnd = cEnd + broken, oEnd = bEnd + off;
    const limit = Math.min(slots, MAX - baseIdx);
    const py = sy + 0.22;
    for (let i = 0; i < limit; i++) {
      const k: Slot = i < eEnd ? 2 : i < cEnd ? 1 : i < bEnd ? 3 : i < oEnd ? 4 : 0;
      const tall = k === 1 || k === 2 || k === 3 ? 1.05 : 0.62;
      const szScale = k === 0 || k === 4 ? 0.3 : 1;
      const r = (i / per) | 0, colIdx = i - r * per;
      const along = (colIdx - halfPer) * 0.95, across = (r - halfRow) * 1.7;
      const px = sx + along * ca - across * sa;
      const pz = sz + along * sa + across * ca;

      const idx = baseIdx + i, mOff = idx * 16;
      ma[mOff] = ca;                  ma[mOff + 1] = 0;     ma[mOff + 2] = sa;                   ma[mOff + 3] = 0;
      ma[mOff + 4] = 0;               ma[mOff + 5] = tall;  ma[mOff + 6] = 0;                    ma[mOff + 7] = 0;
      ma[mOff + 8] = -sa * szScale;   ma[mOff + 9] = 0;     ma[mOff + 10] = ca * szScale;        ma[mOff + 11] = 0;
      ma[mOff + 12] = px;             ma[mOff + 13] = py;   ma[mOff + 14] = pz;                  ma[mOff + 15] = 1;

      const cOff = idx * 4;
      caArr[cOff] = SLOT_R[k]; caArr[cOff + 1] = SLOT_G[k]; caArr[cOff + 2] = SLOT_B[k]; caArr[cOff + 3] = k === 1 || k === 2 ? 1 : 0;
    }
    return baseIdx + limit;
  }

  /**
   * Lay out the docks. `stations` gives each station's point (scene metres), the ground height there, its counts and the
   * direction of the street it stands on (radians), so a rack lines up with the kerb rather than facing north.
   * Dirty-checked: skips GPU buffer upload when unchanged, and uploads only the dirty sub-range when availability changes.
   */
  set(stations: { x: number; y: number; z: number; angle: number; c: DockCounts }[]) {
    const count = Math.min(stations.length, MAX_STATIONS);
    let layoutSame = count === this.stCount;
    let availSame = layoutSame;

    if (layoutSame) {
      for (let i = 0; i < count; i++) {
        const st = stations[i];
        const { slots, availSig } = computeCounts(st.c);
        if (
          slots !== this.stSlots[i] ||
          Math.fround(st.x) !== this.stX[i] ||
          Math.fround(st.y) !== this.stY[i] ||
          Math.fround(st.z) !== this.stZ[i] ||
          Math.fround(st.angle) !== this.stAngle[i]
        ) {
          layoutSame = false;
          availSame = false;
          break;
        }
        if (availSig !== this.stAvail[i]) availSame = false;
      }
    }

    // Fast Path 1: Zero stations changed layout or bike counts -> skip all CPU matrix work and all WebGL uploads!
    if (layoutSame && availSame) return;

    // Fast Path 2: Station layout/angles/capacities unchanged, only bike availability changed at >=1 station -> partial sub-range upload!
    if (layoutSame) {
      let minSlot = MAX, maxSlot = 0;
      for (let i = 0; i < count; i++) {
        const st = stations[i];
        const { ebikes, classic, broken, off, slots, availSig } = computeCounts(st.c);
        if (availSig === this.stAvail[i]) continue;
        this.stAvail[i] = availSig;
        if (slots === 0) continue;
        const start = this.stOffset[i];
        if (start >= MAX) continue;
        const ca = Math.cos(st.angle), sa = Math.sin(st.angle);
        const end = this.writeStationSlots(start, st.x, st.y, st.z, ca, sa, slots, ebikes, classic, broken, off);
        if (start < minSlot) minSlot = start;
        if (end > maxSlot) maxSlot = end;
      }
      if (maxSlot > minSlot) {
        const span = maxSlot - minSlot;
        const im = this.mesh.instanceMatrix;
        if (im.updateRanges.length >= 32) {
          im.clearUpdateRanges();
          im.addUpdateRange(0, this.n * 16);
        } else {
          im.addUpdateRange(minSlot * 16, span * 16);
        }
        im.needsUpdate = true;
        const col = this.col;
        if (col.updateRanges.length >= 32) {
          col.clearUpdateRanges();
          col.addUpdateRange(0, this.n * 4);
        } else {
          col.addUpdateRange(minSlot * 4, span * 4);
        }
        col.needsUpdate = true;
        this.uploads++;
        this.uploadedSlots += span;
      }
      return;
    }

    // Fast Path 3: Full layout build (initial load or street kerb angle update) using direct trig-Once matrix writes
    this.stCount = count;
    const pa = this.plinth.instanceMatrix.array as Float32Array;
    let n = 0, np = 0;
    for (let i = 0; i < count; i++) {
      const st = stations[i];
      const { ebikes, classic, broken, off, slots, availSig } = computeCounts(st.c);
      this.stX[i] = st.x; this.stY[i] = st.y; this.stZ[i] = st.z; this.stAngle[i] = st.angle;
      this.stSlots[i] = slots;
      this.stAvail[i] = availSig;
      this.stOffset[i] = n;
      if (!slots) continue;

      const rows = slots > 20 ? 2 : 1, per = Math.ceil(slots / rows);
      const ca = Math.cos(st.angle), sa = Math.sin(st.angle);
      if (np < MAX_STATIONS) {
        const sx = per * 0.95 + 0.9, sz = rows * 1.7 + 0.5, pOff = np * 16;
        pa[pOff] = ca * sx;  pa[pOff + 1] = 0;  pa[pOff + 2] = sa * sx;   pa[pOff + 3] = 0;
        pa[pOff + 4] = 0;    pa[pOff + 5] = 1;  pa[pOff + 6] = 0;         pa[pOff + 7] = 0;
        pa[pOff + 8] = -sa * sz; pa[pOff + 9] = 0; pa[pOff + 10] = ca * sz; pa[pOff + 11] = 0;
        pa[pOff + 12] = st.x; pa[pOff + 13] = st.y; pa[pOff + 14] = st.z; pa[pOff + 15] = 1;
        np++;
      }
      if (n < MAX) {
        n = this.writeStationSlots(n, st.x, st.y, st.z, ca, sa, slots, ebikes, classic, broken, off);
      }
    }
    this.n = n; this.np = np; this.mesh.count = n; this.plinth.count = np;
    if (n > 0) {
      this.mesh.instanceMatrix.clearUpdateRanges();
      this.mesh.instanceMatrix.addUpdateRange(0, n * 16);
      this.mesh.instanceMatrix.needsUpdate = true;
      this.col.clearUpdateRanges();
      this.col.addUpdateRange(0, n * 4);
      this.col.needsUpdate = true;
    }
    if (np > 0) {
      this.plinth.instanceMatrix.clearUpdateRanges();
      this.plinth.instanceMatrix.addUpdateRange(0, np * 16);
      this.plinth.instanceMatrix.needsUpdate = true;
    }
    this.uploads++;
    this.uploadedSlots += n;
    // Re-sync visibility if count transitioned between 0 and >0
    const vis = this.lastFade > 0.01 && this.n > 0;
    if (vis !== this.lastVis) { this.mesh.visible = this.plinth.visible = vis; this.lastVis = vis; }
  }

  /** Fade with zoom: full below NEAR metres per pixel, gone by 1.75 times that, where a post is under two pixels wide. */
  update(mpp: number, on: boolean) {
    const f = on ? 1 - Math.min(1, Math.max(0, (mpp - Docks.NEAR) / (Docks.NEAR * 0.75))) : 0;
    if (f !== this.lastFade) {
      this.lastFade = f;
      (this.mesh.material as THREE.ShaderMaterial).uniforms.uFade.value = f;
    }
    const vis = f > 0.01 && this.n > 0;
    if (vis !== this.lastVis) {
      this.lastVis = vis;
      this.mesh.visible = this.plinth.visible = vis;
    }
  }
  /** 0 when the docks are fully drawn (no dot needed), 1 when they are gone (dot only). */
  dotWeight(mpp: number) { return Math.min(1, Math.max(0, (mpp - Docks.NEAR * 1.1) / (Docks.NEAR * 0.5))); }
  dispose() {
    this.scene.remove(this.mesh, this.plinth);
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.mesh.dispose();
    this.plinth.geometry.dispose();
    (this.plinth.material as THREE.Material).dispose();
    this.plinth.dispose();
  }
}
