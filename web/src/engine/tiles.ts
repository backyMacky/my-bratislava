import * as THREE from 'three';
import { CITY, hasProduct } from '../../../shared/city.ts';
import { landmarkIsInjected, repairLandmarkTile, suppressLandmarkOverlaps, tilesKeptNear, keepFootprints, raiseReflectingPool } from './landmarks.ts';
import { U } from './env.ts';
import { groundMaterial } from './ground.ts';
import { buildingMaterial, depthMaterial, farDepthMaterial } from './buildings.ts';
import { waterMaterial, shore } from './water.ts';
import { decodeHeight, type Sections } from './codec.ts';
import { lampMaterial, treeDepth, treeGeometry, treeMaterial, treeUniforms } from './trees.ts';
import type { RoadSeg } from './traffic.ts';

export interface CityMeta {
  lat0: number; lon0: number; tile: number; cell: number; gx0: number; gn0: number; gw: number; gh: number; built: string; v?: string;
  tiles: Record<'g' | 'f' | 'b' | 'm' | 'l' | 't', [number, number][]>; hoods: { n: string; x: number; y: number; a: number; r: [number, number][] }[]; styles: string[];
}
type Decoded = { head: any; s: Sections; bytes: number };
interface Tile { key: string; kind: string; kindId: number; tx: number; ty: number; cx: number; cz: number; state: 0 | 1 | 2 | 3; objs: THREE.Object3D[]; used: number; info?: Int16Array; names?: string[]; bytes: number; wantT: number; fails: number }
interface FarEntry { tx: number; ty: number; packed: number; tile: Tile }

const KIND_ID: Record<string, number> = { g: 1, f: 2, b: 3, m: 4, l: 5, t: 6 };

/** Pack signed tile grid coordinates (tx, ty in [-16384, 16383]) into a 31-bit unboxed SMI key. */
export function packTileCoord(tx: number, ty: number): number {
  return (((tx + 16384) & 0x7fff) << 16) | ((ty + 16384) & 0xffff);
}

/** Pack (kindId 1..6, tx, ty in [-4096, 4095]) into a unique 30-bit unboxed SMI key. */
export function packKindTileKey(kindId: number, tx: number, ty: number): number {
  return kindId * 67108864 + (((tx + 4096) & 0x1fff) << 13) + ((ty + 4096) & 0x1fff);
}

/** normalized int16 -> metres */
const SC = 32767 / 16;
/** Free the CPU copy once the GPU has it; a lost context reloads the page. */
function once<T extends THREE.BufferAttribute>(a: T): T { a.onUpload(function (this: any) { this.array = null; } as any); return a; }
function geom(p: Int16Array, a: Uint8Array, i: Uint16Array | Uint32Array, r: number): THREE.BufferGeometry {
  // normalized formats only: SSCALED/USCALED have no native D3D/Metal equivalent and get converted on the CPU
  const g = new THREE.BufferGeometry();
  g.setAttribute('pos4', once(new THREE.BufferAttribute(p, 4, true)));
  g.setAttribute('attr', once(new THREE.BufferAttribute(a, 4, true))); g.setIndex(once(new THREE.BufferAttribute(i, 1)));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 40 / SC, 0), r / SC);
  return g;
}

/** Streams and level-of-details the baked city. */
export class City {
  group = new THREE.Group();
  heightData!: Float32Array; meta!: CityMeta; version = '';
  private have: Record<string, Set<string>> = {};
  private havePacked = new Set<number>();
  private tiles = new Map<string, Tile>();
  private tileByPacked = new Map<number, Tile>();
  private farEntries: { f: FarEntry[]; l: FarEntry[] } = { f: [], l: [] };
  private groundTiles: Tile[] = [];
  private queue: Tile[] = []; private queueDirty = false; private inflight = 0; private ready: (() => void)[] = []; private readyHead = 0;
  private loadedNearBytes = 0; private evictBuf: Tile[] = [];
  private gmaskMap = new Map<number, number>(); private bmaskMap = new Map<number, number>();
  private updSphere = new THREE.Sphere(); private pickSphere = new THREE.Sphere(new THREE.Vector3(), 820);
  private seaV2 = new THREE.Vector2(); private seaV3 = new THREE.Vector3();
  private keepVec = CITY.monuments?.length
    ? CITY.monuments.map((m) => {
        const r = m.kind === 'castle' ? 58 : m.kind === 'devin-castle' ? 48 : m.kind === 'skypark' ? 95 : m.kind === 'theatre' ? 65 : m.kind === 'danubiana' ? 45 : m.kind === 'ufo-bridge' ? 34 : m.kind === 'arch-bridge' || m.kind === 'port-cranes' ? 0 : m.kind === 'pyramid' ? 42 : m.kind === 'tv-tower' ? 30 : m.kind === 'cathedral-spire' ? 22 : m.kind === 'obelisk' ? 22 : 18;
        return new THREE.Vector4(m.x, m.z, r, r);
      }).filter((v) => v.z > 0).slice(0, 12)
    : keepFootprints(CITY.models ?? []).map(([x, z, hx, hz]) => new THREE.Vector4(x, z, hx, hz));
  private mats = { base: groundMaterial('base'), overlay: groundMaterial('overlay'), structure: groundMaterial('structure'), far: groundMaterial('far'), farov: groundMaterial('faroverlay'), bld: buildingMaterial(false, this.keepVec), bldFar: buildingMaterial(true, this.keepVec), water: waterMaterial('inland'), waterFar: waterMaterial('far'), sea: waterMaterial('sea') };
  private treeGeo = [treeGeometry(1), treeGeometry(0)];
  quality = 1; showTrees = true; frame = 0; /** counts tiles built, so dependants know the city changed */ built = 0; sea!: THREE.Mesh; loadedOnce = false; pending = 0;
  casters: THREE.Object3D[] = []; /** street lamps, for the water to reflect */ lights: THREE.Object3D[] = [];
  /** bytes of decoded tiles kept on the GPU */
  budget = 260e6;
  /** Named landmarks stay on the full mesh. The mid and far tiles are flat windowed hulls. */
  private keptNear = tilesKeptNear(CITY.models ?? []);
  private keptNearPacked = new Set<number>([...this.keptNear].map((k) => { const [tx, ty] = k.split('_').map(Number); return packTileCoord(tx, ty); }));
  /** the far tiles' shadow caster: same cell mask and landmark cut-outs as the visible pass (buildings.ts farDepthMaterial) */
  private farDepth = farDepthMaterial(this.keepVec);

  private workers: Worker[] = []; private jobs = new Map<number, { ok: (d: Decoded) => void; no: (e: unknown) => void }>(); private jid = 0;
  private decode(url: string): Promise<Decoded> {
    if (!this.workers.length) for (let i = 0; i < Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 4) - 1)); i++) { const w = new Worker(new URL('./tile.worker.ts', import.meta.url), { type: 'module' }); w.onmessage = (e) => { const j = this.jobs.get(e.data.id); this.jobs.delete(e.data.id); if (e.data.error) j?.no(e.data.error); else j?.ok(e.data); }; this.workers.push(w); }
    return new Promise((ok, no) => { const id = ++this.jid; this.jobs.set(id, { ok, no }); this.workers[id % this.workers.length].postMessage({ id, url: new URL(url, location.href).href }); });
  }
  async init(onProgress: (s: string) => void) {
    this.meta = await (await fetch('/city/meta.json', { cache: 'no-cache' })).json(); this.version = this.meta.v ?? this.meta.built;
    this.havePacked.clear(); this.farEntries.f.length = 0; this.farEntries.l.length = 0;
    for (const [k, v] of Object.entries(this.meta.tiles)) {
      const kid = KIND_ID[k] ?? 0;
      const set = new Set<string>();
      for (let i = 0; i < v.length; i++) {
        const tx = v[i][0], ty = v[i][1];
        set.add(`${tx}_${ty}`);
        if (kid) this.havePacked.add(packKindTileKey(kid, tx, ty));
      }
      this.have[k] = set;
      if (k === 'f' || k === 'l') {
        const dst = this.farEntries[k];
        for (let i = 0; i < v.length; i++) {
          const tx = v[i][0], ty = v[i][1], tile = this.getById(k, kid, tx, ty)!;
          dst.push({ tx, ty, packed: packTileCoord(tx, ty), tile });
        }
      }
    }
    onProgress('terrain');
    const m = this.meta, h = decodeHeight(await (await fetch('/city/height.bin?v=' + this.version)).arrayBuffer(), m.gw, m.gh);
    this.heightData = new Float32Array(h.length); const tex = new Uint16Array(m.gw * m.gh);
    for (let r = 0; r < m.gh; r++) for (let c = 0; c < m.gw; c++) { const v = h[r * m.gw + c] / 16; this.heightData[r * m.gw + c] = v; tex[(m.gh - 1 - r) * m.gw + c] = THREE.DataUtils.toHalfFloat(v); }
    const t = new THREE.DataTexture(tex, m.gw, m.gh, THREE.RedFormat, THREE.HalfFloatType); t.minFilter = t.magFilter = THREE.LinearFilter; t.needsUpdate = true;
    U.uHeight.value = t; const z0 = -(m.gn0 + (m.gh - 1) * m.cell); U.uHeightBox.value.set(m.gx0 - m.cell / 2, z0 - m.cell / 2, m.gw * m.cell, m.gh * m.cell);
    try {
      const b = await (await fetch('/city/shore.bin?v=' + this.version)).arrayBuffer(), dv = new Float32Array(b, 0, 6), [x, z, w, hh, nw, nh] = dv; this.shoreData = new Uint8Array(b, 24); this.shoreBox = [x, z, w, hh, nw, nh];
      const st = new THREE.DataTexture(new Uint8Array(b, 24), nw, nh, THREE.RedFormat); st.minFilter = st.magFilter = THREE.LinearFilter; st.wrapS = st.wrapT = THREE.ClampToEdgeWrapping; st.needsUpdate = true;
      shore.uShore.value = st; shore.uShoreBox.value.set(x, z, w, hh);
    } catch { /* sea still renders, without depth tint */ }
    const sg = new THREE.PlaneGeometry(260000, 260000, 1, 1); sg.rotateX(-Math.PI / 2); { const a = sg.getAttribute('position'), q = new Float32Array(a.count * 4); for (let i = 0; i < a.count; i++) q.set([a.getX(i), a.getY(i), a.getZ(i), 0], i * 4); sg.setAttribute('pos4', new THREE.BufferAttribute(q, 4)); }
    this.sea = new THREE.Mesh(sg, this.mats.sea); this.sea.frustumCulled = false; this.sea.renderOrder = 9; /* after the land, so hidden water costs nothing */ this.sea.visible = CITY.waterLevelM == null; this.group.add(this.sea);
  }
  height(x: number, z: number): number {
    const m = this.meta, fx = Math.min(Math.max((x - m.gx0) / m.cell, 0), m.gw - 1.001), fn = Math.min(Math.max((-z - m.gn0) / m.cell, 0), m.gh - 1.001), i = fx | 0, j = fn | 0, a = fx - i, b = fn - j, H = this.heightData, o = j * m.gw + i;
    return (H[o] * (1 - a) + H[o + 1] * a) * (1 - b) + (H[o + m.gw] * (1 - a) + H[o + m.gw + 1] * a) * b;
  }
  waterInView = true; private shoreData: Uint8Array | null = null; private shoreBox = [0, 0, 1, 1, 1, 1]; private ray = new THREE.Raycaster();
  /** Is open sea on screen? Tested at a few points against the shore raster. */
  private seaInView(cam: THREE.PerspectiveCamera) {
    const d = this.shoreData; if (!d) return true; const [x0, z0, w, h, nw, nh] = this.shoreBox, v = this.seaV2, p = this.seaV3;
    for (let j = 0; j < 4; j++) for (let i = 0; i < 6; i++) { this.ray.setFromCamera(v.set((i + 0.5) / 3 - 1, (j + 0.5) / 2 - 1), cam); const r = this.ray.ray; if (r.direction.y > -0.02) continue; p.copy(r.origin).addScaledVector(r.direction, -r.origin.y / r.direction.y); const u = Math.floor(((p.x - x0) / w) * nw), q = Math.floor(((p.z - z0) / h) * nh); if (u < 0 || q < 0 || u >= nw || q >= nh || d[q * nw + u] > 0) return true; }
    return false;
  }
  /** Scene objects for a loaded tile, hidden until chosen. */
  private build(t: Tile, d: Decoded) {
    const { head, s } = d; t.bytes = d.bytes;
    if (t.kindId !== 2 && t.kindId !== 5) this.loadedNearBytes += d.bytes;
    const add = (o: THREE.Mesh, order: number, cast = false) => {
      o.position.set(t.cx, 0, t.cz); o.scale.setScalar(SC); o.renderOrder = order; o.matrixAutoUpdate = false; o.updateMatrix(); o.visible = false; if (cast) { o.userData.cast = true; o.userData.depth = depthMaterial; }
      this.group.add(o); t.objs.push(o); o.updateMatrixWorld(true);
    };
    const masked = (o: THREE.Mesh, which: 'gmask' | 'bmask') => {
      o.onBeforeRender = (_r, _s, _c, _g, mat: any) => {
        const u = mat.uniforms?.uMaskLo;
        if (!u) return;
        const next = (t as any)[which] ?? 0;
        if (u.value !== next) {
          u.value = next;
          mat.uniformsNeedUpdate = true;
        }
      };
    };
    const R = t.kind === 'f' || t.kind === 'l' ? 2900 : 740;
    if (t.kind === 'g') {
      (t as any).roads = undefined;
      (t as any).wet = false;
      this.roadSig = -1;
      if (s.bp) add(new THREE.Mesh(geom(s.bp, s.ba, s.bi, R), this.mats.base), 0);
      if (s.wp) { raiseReflectingPool(s.wp, t.cx, -t.cz, (e, n) => this.height(e, -n)); add(new THREE.Mesh(geom(s.wp, s.wa, s.wi, R), this.mats.water), 4); const wl = CITY.waterLevelM ?? 2; (t as any).wet = Math.abs(this.height(t.cx, t.cz) - wl) < (CITY.waterLevelM != null ? 24 : 6); }
      if (s.op) { add(new THREE.Mesh(geom(s.op, s.oa, s.oi, R), this.mats.overlay), 1); this.learnStreets(t, s.op, s.oa); }
      if (s.sp) { add(new THREE.Mesh(geom(s.sp, s.sa, s.si, R + 500), this.mats.structure), 6, true); this.learnStreets(t, s.sp, s.sa, true); }
    } else if (t.kind === 'f') {
      if (s.bp) { const o = new THREE.Mesh(geom(s.bp, s.ba, s.bi, R), this.mats.far); masked(o, 'gmask'); add(o, 0); }
      if (s.wp) { raiseReflectingPool(s.wp, t.cx, -t.cz, (e, n) => this.height(e, -n)); const o = new THREE.Mesh(geom(s.wp, s.wa, s.wi, R), this.mats.waterFar); masked(o, 'gmask'); add(o, 4); }
      if (s.op) { const o = new THREE.Mesh(geom(s.op, s.oa, s.oi, R), this.mats.farov); masked(o, 'gmask'); add(o, 1); }
    } else if (t.kind === 'b' || t.kind === 'm') {
      if (t.kind === 'b') {
        repairLandmarkTile(head, s, t.tx, t.ty, (e, n) => this.height(e, -n));
        suppressLandmarkOverlaps(head, s, t.tx, t.ty);
      }
      const o = new THREE.Mesh(geom(s.p, s.a, s.i, R + 200), this.mats.bld); add(o, 7, true);
      if (t.kind === 'b') { t.info = s.info.byteOffset === 0 && s.info.byteLength === s.info.buffer.byteLength ? s.info : s.info.slice(); t.names = head.names; }
      (t as any).bmesh = o; (t as any).dated = false; if (this.yearOn) void this.dated(t);
    } else if (t.kind === 'l') { const o = new THREE.Mesh(geom(s.p, s.a, s.i, R), this.mats.bldFar); masked(o, 'bmask'); add(o, 7, true); o.userData.depth = this.farDepth; (t as any).bmesh = o; (t as any).dated = false; if (this.yearOn) void this.dated(t); }
    else if (t.kind === 't') {
      if (s.t) {
        const g = new THREE.InstancedBufferGeometry(); g.setAttribute('position', this.treeGeo[0].getAttribute('position')); g.setAttribute('inst', once(new THREE.InstancedBufferAttribute(s.t, 4, true))); g.instanceCount = s.t.length / 4; g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 20, 0), R);
        const o = new THREE.Mesh(g, treeMaterial); o.position.set(t.cx, 0, t.cz); o.renderOrder = 8; o.visible = false; o.matrixAutoUpdate = false; o.updateMatrix(); o.userData.cast = true; o.userData.depth = treeDepth; o.userData.n = s.t.length / 4; this.group.add(o); t.objs.push(o); o.updateMatrixWorld(true);
      }
      if (s.l) {
        const g = new THREE.BufferGeometry(); g.setAttribute('position', once(new THREE.BufferAttribute(s.l, 4, true))); g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 20 / SC, 0), R / SC);
        const o = new THREE.Points(g, lampMaterial); o.position.set(t.cx, 0, t.cz); o.scale.setScalar(SC); o.renderOrder = 30; o.visible = false; o.matrixAutoUpdate = false; o.updateMatrix(); o.userData.lamp = true; this.group.add(o); t.objs.push(o); o.updateMatrixWorld(true);
      }
    }
  }
  private getById(kind: string, kindId: number, tx: number, ty: number): Tile | null {
    const pk = packKindTileKey(kindId, tx, ty);
    let t = this.tileByPacked.get(pk);
    if (t) return t;
    if (!this.havePacked.has(pk)) return null;
    const k = `${tx}_${ty}`, key = kind + k, S = kindId === 2 || kindId === 5 ? 4000 : 1000;
    t = { key, kind, kindId, tx, ty, cx: tx * S + S / 2, cz: -(ty * S + S / 2), state: 0, objs: [], used: 0, bytes: 0, wantT: 0, fails: 0 };
    this.tiles.set(key, t);
    this.tileByPacked.set(pk, t);
    if (kindId === 1) this.groundTiles.push(t);
    return t;
  }
  private get(kind: string, tx: number, ty: number): Tile | null {
    return this.getById(kind, KIND_ID[kind] ?? 0, tx, ty);
  }
  private want(t: Tile | null, pri: number) {
    if (!t) return;
    t.used = this.frame;
    if (t.state === 0) {
      t.state = 1;
      t.wantT = pri;
      this.queue.push(t);
      this.queueDirty = true;
    } else if (t.state === 1 && t.wantT !== pri) {
      t.wantT = pri;
      this.queueDirty = true;
    } else {
      t.wantT = pri;
    }
  }
  private pump() {
    if (this.queueDirty && this.queue.length > 1) {
      // Descending sort so pop() extracts the highest-priority (lowest wantT) tile in O(1)
      this.queue.sort((a, b) => b.wantT - a.wantT);
      this.queueDirty = false;
    }
    while (this.inflight < 10 && this.queue.length) {
      const t = this.queue.pop()!;
      if (this.frame - t.used > 90) { t.state = 0; continue; }
      this.inflight++;
      this.decode(`/city/${t.kind}/${t.tx}_${t.ty}.bin?v=${this.version}`)
        .then((d) => this.ready.push(() => { this.build(t, d); t.state = 2; this.built++; }))
        .catch(() => { t.fails++; setTimeout(() => { t.state = 0; }, Math.min(30000, 1000 * 2 ** t.fails)); })
        .finally(() => { this.inflight--; });
    }
  }
  private show(t: Tile | null, on: boolean) { if (t && t.state === 2) for (let i = 0; i < t.objs.length; i++) t.objs[i].visible = on; }

  /** Choose levels for this frame. `dist` is camera distance to each tile in metres. */
  update(cam: THREE.PerspectiveCamera, frustum: THREE.Frustum, focus: THREE.Vector3, budgetMs = 5) {
    this.frame++;
    if (this.readyHead < this.ready.length) {
      const end = performance.now() + budgetMs;
      while (this.readyHead < this.ready.length && performance.now() < end) this.ready[this.readyHead++]!();
      if (this.readyHead >= this.ready.length) { this.ready.length = 0; this.readyHead = 0; }
    }
    const pxScale = Math.tan((cam.fov * Math.PI) / 360) * 2, q = this.quality, sph = this.updSphere;
    const NEAR_G = (3300 * q) / pxScale, FULL = (2100 * q) / pxScale, MID = (6400 * q) / pxScale, TREE = (2700 * q) / pxScale, TREE1 = (1000 * q) / pxScale; let water = false;
    for (const t of this.tiles.values()) if (t.state === 2) { const objs = t.objs; for (let i = 0; i < objs.length; i++) objs[i].visible = false; }
    const gmask = this.gmaskMap, bmask = this.bmaskMap; gmask.clear(); bmask.clear();
    this.casters.length = 0; this.lights.length = 0;
    const cp = cam.position; let miss = 0;
    const X0 = this.meta.gx0 / 1000, X1 = X0 + (this.meta.gw - 1) / 32, Y0 = this.meta.gn0 / 1000, Y1 = Y0 + (this.meta.gh - 1) / 32;
    // near tiles in a window around the focus
    const reach = Math.ceil(Math.min(MID, cp.distanceTo(focus) * 2.2) / 1000) + 1, fx = Math.floor(focus.x / 1000), fy = Math.floor(-focus.z / 1000), rr = Math.min(reach, 20);
    const tyLo = Math.max(Y0, fy - rr), tyHi = Math.min(Y1 - 1, fy + rr);
    const txLo = Math.max(X0, fx - rr), txHi = Math.min(X1 - 1, fx + rr);
    for (let ty = tyLo; ty <= tyHi; ty++) for (let tx = txLo; tx <= txHi; tx++) {
      const cx = tx * 1000 + 500, cz = -(ty * 1000 + 500), d = Math.max(1, Math.hypot(cp.x - cx, cp.y, cp.z - cz) - 500);
      const keep = this.keptNearPacked.has(packTileCoord(tx, ty));
      if (d > MID && !keep) continue;
      sph.center.set(cx, 60, cz); sph.radius = 800; const vis = frustum.intersectsSphere(sph); sph.radius = 1500; const nearVis = vis || frustum.intersectsSphere(sph);
      if (!nearVis) continue;
      const pk = packTileCoord(tx >> 2, ty >> 2), bit = 1 << (((ty & 3) << 2) | (tx & 3)), pri = d + (vis ? 0 : 1e5);
      let gLoaded: Tile | undefined;
      if (d < NEAR_G) {
        const g = this.getById('g', 1, tx, ty);
        if (g) {
          this.want(g, pri);
          if (g.state === 2) {
            gLoaded = g;
            if (vis) { this.show(g, true); if ((g as any).wet) water = true; }
            gmask.set(pk, (gmask.get(pk) ?? 0) | bit);
          } else if (vis) miss++;
        }
      }
      const full = d < FULL || keep, b = full ? this.getById('b', 3, tx, ty) : null, m = this.getById('m', 4, tx, ty);
      this.want(b, pri + 50); let shown: Tile | null = null;
      if (b && b.state === 2) shown = b;
      else {
        this.want(m, pri + 20);
        if (m && m.state === 2) shown = m;
        else if (!full) {
          const b2 = this.tileByPacked.get(packKindTileKey(3, tx, ty));
          if (b2?.state === 2) shown = b2;
        }
        if (vis && (full ? b : m && !shown)) miss++;
      }
      if (shown) {
        shown.used = this.frame;
        bmask.set(pk, (bmask.get(pk) ?? 0) | bit);
        const objs = shown.objs;
        for (let i = 0; i < objs.length; i++) { const o = objs[i]; o.visible = vis; this.casters.push(o); }
      }
      if (gLoaded) {
        const objs = gLoaded.objs;
        for (let i = 0; i < objs.length; i++) { const o = objs[i]; if (o.userData.cast) this.casters.push(o); }
      }
      if (d < TREE && this.showTrees) {
        const t = this.getById('t', 6, tx, ty);
        this.want(t, pri + 400);
        if (t?.state === 2) {
          const objs = t.objs;
          for (let i = 0; i < objs.length; i++) {
            const o = objs[i];
            if (o.userData.lamp) {
              o.visible = vis && U.uLamps.value > 0.02;
              if (U.uLamps.value > 0.02) this.lights.push(o);
            } else {
              o.visible = vis;
              const g = (o as THREE.Mesh).geometry as THREE.InstancedBufferGeometry, src = this.treeGeo[d < TREE1 ? 0 : 1].getAttribute('position');
              if (g.getAttribute('position') !== src) g.setAttribute('position', src);
              const k = Math.min(1, Math.max(0.22, 1.25 - d / TREE));
              g.instanceCount = Math.round(o.userData.n * k * (0.4 + 0.6 * Math.min(1, q)));
              if (d < TREE * 0.6) this.casters.push(o);
            }
          }
        }
      }
    }
    for (let ki = 0; ki < 2; ki++) {
      const isL = ki === 1, entries = isL ? this.farEntries.l : this.farEntries.f, maskMap = isL ? bmask : gmask;
      for (let ei = 0; ei < entries.length; ei++) {
        const fe = entries[ei], t = fe.tile, cx = fe.tx * 4000 + 2000, cz = -(fe.ty * 4000 + 2000);
        sph.center.set(cx, 60, cz); sph.radius = 3000;
        if (!frustum.intersectsSphere(sph)) continue;
        const full = maskMap.get(fe.packed) ?? 0;
        const d = Math.hypot(cp.x - cx, cp.y, cp.z - cz);
        this.want(t, d * 0.5 + (isL ? 3000 : 0));
        (t as any).gmask = (t as any).bmask = full;
        if (t.state === 2 && full < 65535) {
          const objs = t.objs;
          for (let i = 0; i < objs.length; i++) { const o = objs[i]; o.visible = true; if (isL && d < MID * 1.6) this.casters.push(o); }
        } else if (t.state !== 2) miss++;
      }
    }
    // Distant terrain and skyline are small. Once the first view is in, fetch all of it so no flight ever outruns the ground.
    if (this.loadedOnce && q >= 0.7 && this.queue.length === 0 && this.inflight < 3) {
      for (let ki = 0; ki < 2; ki++) {
        const entries = ki === 1 ? this.farEntries.l : this.farEntries.f;
        let n = 0;
        for (let ei = 0; ei < entries.length; ei++) {
          const t = entries[ei].tile;
          if (t.state === 0 && n++ < 2) this.want(t, 9e5);
          else if (t.state !== 0) t.used = this.frame;
        }
      }
    }
    this.waterInView = water || this.seaInView(cam);
    this.pending = miss + (this.ready.length - this.readyHead);
    if (!this.loadedOnce && miss === 0 && this.frame > 5) this.loadedOnce = true;
    this.pump(); if (this.frame % 120 === 0) this.evict();
    this.sea.position.set(0, U.uTide.value, 0);
    treeUniforms.uKeep.value = 1;
  }
  private evict() {
    const cap = this.budget * Math.min(1, this.quality);
    if (this.loadedNearBytes < cap) return;
    const list = this.evictBuf; list.length = 0;
    let bytes = 0;
    for (const t of this.tiles.values()) {
      if (t.state === 2 && t.kindId !== 2 && t.kindId !== 5) {
        list.push(t);
        bytes += t.bytes;
      }
    }
    this.loadedNearBytes = bytes;
    if (bytes < cap) { list.length = 0; return; }
    list.sort((a, b) => a.used - b.used);
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (bytes < cap || this.frame - t.used < 240) break;
      bytes -= t.bytes;
      for (let j = 0; j < t.objs.length; j++) { const o = t.objs[j]; this.group.remove(o); (o as THREE.Mesh).geometry.dispose(); }
      t.objs = []; t.state = 0; t.info = undefined; (t as any).roads = undefined; (t as any).bmesh = undefined; (t as any).dated = false; this.roadSig = -1;
    }
    this.loadedNearBytes = bytes;
    list.length = 0;
  }
  /** March a ray through building boxes of loaded tiles. Returns the first building hit; its id is the tile and the record's place in it. */
  // ---- the city in a chosen year. A city may bake, beside its tiles, the year of the building each vertex belongs to
  // (years/meta.json and years/<kind>/<tx>_<ty>.bin, runs of [count, year] as uint16 pairs). Nothing is fetched until asked for.
  private yearOn = false; private yearMeta: { v: string; from: number; to: number; tiles: Record<string, string[]> } | null | undefined; private yearHas = new Set<string>();
  /** The span of years this city can show, or null when it has none baked. */
  async yearSpan(): Promise<{ from: number; to: number } | null> {
    if (!hasProduct('years')) { this.yearMeta = null; return null; }
    if (this.yearMeta === undefined) { try { const r = await fetch('/city/years/meta.json', { priority: 'low' }); this.yearMeta = r.ok ? await r.json() : null; } catch { this.yearMeta = null; } for (const [k, l] of Object.entries(this.yearMeta?.tiles ?? {})) for (const key of l) this.yearHas.add(k + key); }
    return this.yearMeta ? { from: this.yearMeta.from, to: this.yearMeta.to } : null;
  }
  /** Show only what stood in a year; null for the city as it is. Buildings of unknown age always show. */
  async showYear(y: number | null) {
    if (y != null && !(await this.yearSpan())) return; U.uYear.value = y ?? 9999; if (y == null || this.yearOn) return;
    this.yearOn = true; for (const t of this.tiles.values()) if ((t as any).bmesh) void this.dated(t);
  }
  private async dated(t: Tile) {
    const m = (t as any).bmesh as THREE.Mesh | undefined, key = `${t.tx}_${t.ty}`; if (!m || (t as any).dated || !this.yearHas.has(t.kind + key)) return; (t as any).dated = true;
    try {
      const r = await fetch(`/city/years/${t.kind}/${key}.bin?v=${this.yearMeta!.v}`); if (!r.ok) return; const runs = new Uint16Array(await r.arrayBuffer()), n = m.geometry.getAttribute('pos4')?.count ?? 0, a = new Uint8Array(n * 4); let v = 0;
      for (let i = 0; i + 1 < runs.length && v < n; i += 2) { const y = runs[i + 1], end = Math.min(n, v + runs[i]); if (y) for (; v < end; v++) { a[v * 4] = y & 255; a[v * 4 + 1] = y >> 8; } else v = end; }
      if ((t as any).bmesh === m) m.geometry.setAttribute('yr4', once(new THREE.BufferAttribute(a, 4, true)));
    } catch { (t as any).dated = false; }
  }
  /**
   * Which way the street runs, near each point: the ground overlay's road ribbons come in pairs of vertices across the
   * road (left, right), so each pair is a cross-section and the gap from one pair to the next is the road's direction.
   * Kept per 16 m cell, the widest road winning, for whatever a city stands beside a kerb (a bike share rack).
   */
  private streetDir = new Map<number, { a: number; w: number }>();
  private learnStreets(t: Tile, p: Int16Array, a: Uint8Array, bridge = false) {
    const CELL = 16, n = p.length / 4, k = 1 / 16;
    const segs: RoadSeg[] = ((t as any).roads ??= []);
    for (let i = 0; i + 3 < n; i += 2) {
      const m = a[i * 4], w8 = a[i * 4 + 2], info = a[i * 4 + 3];
      if (m < 29 || m > 32 || a[(i + 2) * 4] !== m || a[i * 4 + 1] !== 0 || a[(i + 1) * 4 + 1] !== 255 || a[(i + 2) * 4 + 1] !== 0 || a[(i + 3) * 4 + 1] !== 255) continue;
      const cx = (p[i * 4] + p[(i + 1) * 4]) * 0.5 * k + t.cx, cy = (p[i * 4 + 1] + p[(i + 1) * 4 + 1]) * 0.5 * k, cz = (p[i * 4 + 2] + p[(i + 1) * 4 + 2]) * 0.5 * k + t.cz;
      const nx = (p[(i + 2) * 4] + p[(i + 3) * 4]) * 0.5 * k + t.cx, ny = (p[(i + 2) * 4 + 1] + p[(i + 3) * 4 + 1]) * 0.5 * k, nz = (p[(i + 2) * 4 + 2] + p[(i + 3) * 4 + 2]) * 0.5 * k + t.cz;
      const dx = nx - cx, dz = nz - cz, len2 = dx * dx + dz * dz; if (len2 < 1 || len2 > 400 * 400) continue;
      const len = Math.sqrt(len2);
      const s0 = p[i * 4 + 3] * 0.25, s1 = p[(i + 2) * 4 + 3] * 0.25;
      if (Math.abs((s1 - s0) - len) > 3.5) continue;
      const ang = Math.atan2(dz, dx);
      if (!bridge) {
        for (let f = 0; f <= 1; f += 0.25) {
          const key = Math.round((cx + dx * f) / CELL) * 65536 + Math.round((cz + dz * f) / CELL), o = this.streetDir.get(key);
          if (!o || w8 > o.w) this.streetDir.set(key, { a: ang, w: w8 });
        }
      }
      if (m >= 30 && m <= 32 && info < 250 && len >= 2 && len <= 220) {
        const tx = dx / len, tz = dz / len, dy = ny - cy, hyp = Math.hypot(len, dy);
        segs.push({
          x0: cx, y0: cy, z0: cz, x1: nx, y1: ny, z1: nz, len, s0, s1, tx, tz, rx: -tz, rz: tx,
          mx: (cx + nx) * 0.5, mz: (cz + nz) * 0.5, cosP: len / hyp, sinP: dy / hyp,
          cls: m, w: Math.max(5, w8 * 0.25), lanes: Math.max(1, info & 15), oneway: !!(info & 16),
          seed: (m * 1009 + w8 * 37 + info * 7) % 100000,
        });
      }
    }
  }
  private roadTilePool: { d2: number; segs: RoadSeg[] }[] = [];
  private roadTileActive: { d2: number; segs: RoadSeg[] }[] = [];
  private roadOut: RoadSeg[] = [];
  private roadFx = NaN; private roadFz = NaN; private roadMaxR2 = NaN; private roadBuilt = -1; private roadSig = -1;
  /** Road & bridge segments from currently visible ground tiles within radius² of (fx, fz), ordered closest-first. */
  activeRoads(fx: number, fz: number, maxR2: number): RoadSeg[] {
    const gTiles = this.groundTiles, lim = maxR2 + 1.2e6;
    let sig = 1, count = 0;
    const pool = this.roadTilePool, active = this.roadTileActive;
    active.length = 0;
    for (let i = 0; i < gTiles.length; i++) {
      const t = gTiles[i];
      if (t.state !== 2 || this.frame - t.used > 5) continue;
      const segs: RoadSeg[] | undefined = (t as any).roads;
      if (!segs?.length) continue;
      const dx = t.cx - fx, dz = t.cz - fz, d2 = dx * dx + dz * dz;
      if (d2 > lim) continue;
      sig = ((sig * 31) + i) | 0;
      let slot = pool[count];
      if (!slot) pool[count] = slot = { d2, segs };
      else { slot.d2 = d2; slot.segs = segs; }
      active.push(slot);
      count++;
    }
    if (sig === this.roadSig && this.built === this.roadBuilt && fx === this.roadFx && fz === this.roadFz && maxR2 === this.roadMaxR2) {
      return this.roadOut;
    }
    this.roadSig = sig; this.roadBuilt = this.built; this.roadFx = fx; this.roadFz = fz; this.roadMaxR2 = maxR2;
    if (count > 1) active.sort((a, b) => a.d2 - b.d2);
    const out = this.roadOut; out.length = 0;
    for (let ti = 0; ti < count; ti++) {
      const segs = active[ti].segs;
      for (let si = 0; si < segs.length; si++) {
        const s = segs[si];
        const mx = (s.mx ?? (s.x0 + s.x1) * 0.5) - fx, mz = (s.mz ?? (s.z0 + s.z1) * 0.5) - fz;
        if (mx * mx + mz * mz <= maxR2) out.push(s);
      }
    }
    return out;
  }
  /** The direction (radians, scene x/z) of the street nearest a point within about 40 m, or null. */
  streetAngle(x: number, z: number): number | null {
    const CELL = 16, cx = Math.round(x / CELL), cz = Math.round(z / CELL); let best: { a: number; w: number } | null = null, bd = 1e9;
    for (let r = 0; r <= 2; r++) for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
      if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue;
      const o = this.streetDir.get((cx + i) * 65536 + (cz + j)); if (!o) continue;
      const d = i * i + j * j - o.w / 400; if (d < bd) { bd = d; best = o; }
    }
    return best ? best.a : null;
  }
  pick(ray: THREE.Ray): { id: string; name: string; x: number; z: number; base: number; top: number; box: [number, number, number, number]; point: THREE.Vector3 } | null {
    // A few models are whole complexes or bridges, with boxes hundreds of metres wide that a ray enters long before it
    // reaches anything. One of those is only the answer when no ordinary building is hit.
    const o = ray.origin, d = ray.direction;
    type Cand = { lo: number; wide: boolean; inj: boolean; hit: { id: string; name: string; x: number; z: number; base: number; top: number; box: [number, number, number, number]; point: THREE.Vector3 }; };
    const cands: Cand[] = [];
    const overlap = (a: [number, number, number, number], b: [number, number, number, number]) => {
      const x0 = Math.max(a[0], b[0]), x1 = Math.min(a[2], b[2]), z0 = Math.max(a[1], b[1]), z1 = Math.min(a[3], b[3]);
      return x1 > x0 && z1 > z0 ? (x1 - x0) * (z1 - z0) : 0;
    };
    const hit = this.pickSphere;
    for (const t of this.tiles.values()) {
      if (!t.info || t.state !== 2 || this.frame - t.used > 5) continue;
      hit.center.set(t.cx, 60, t.cz); if (!ray.intersectsSphere(hit)) continue;
      const I = t.info; const injBoxes: [number, number, number, number][] = [];
      for (let k = 0; k < I.length; k += 7) {
        const nm = t.names?.[I[k + 6]] ?? '';
        if (!landmarkIsInjected(nm)) continue;
        injBoxes.push([t.cx + I[k] / 4, t.cz - I[k + 3] / 4, t.cx + I[k + 2] / 4, t.cz - I[k + 1] / 4]);
      }
      for (let k = 0; k < I.length; k += 7) {
        const x0 = t.cx + I[k] / 4, z1 = t.cz - I[k + 1] / 4, x1 = t.cx + I[k + 2] / 4, z0 = t.cz - I[k + 3] / 4, y0 = I[k + 4] / 4, y1 = I[k + 5] / 4;
        const nm = t.names?.[I[k + 6]] ?? '';
        const box: [number, number, number, number] = [x0, z0, x1, z1];
        if (!landmarkIsInjected(nm) && injBoxes.some((b) => overlap(box, b) > 0.25)) continue;
        const big = !nm.includes('©') && (x1 - x0 > 250 || z0 - z1 > 250 || z1 - z0 > 250);
        let lo = 0, hi = 1e12;
        let a = (x0 - o.x) / d.x, b = (x1 - o.x) / d.x; lo = Math.max(lo, Math.min(a, b)); hi = Math.min(hi, Math.max(a, b));
        a = (z0 - o.z) / d.z; b = (z1 - o.z) / d.z; lo = Math.max(lo, Math.min(a, b)); hi = Math.min(hi, Math.max(a, b));
        a = (y0 - o.y) / d.y; b = (y1 - o.y) / d.y; lo = Math.max(lo, Math.min(a, b)); hi = Math.min(hi, Math.max(a, b));
        if (lo > hi) continue;
        cands.push({
          lo, wide: big, inj: landmarkIsInjected(nm),
          hit: { id: `${t.key}:${k / 7}`, name: nm, x: (x0 + x1) / 2, z: (z0 + z1) / 2, base: y0, top: y1, box, point: o.clone().addScaledVector(d, lo) },
        });
      }
    }
    const narrow = cands.filter((c) => !c.wide);
    const pool = narrow.length ? narrow : cands;
    pool.sort((p, q) => {
      if (p.inj !== q.inj) return p.inj ? -1 : 1;
      if (p.inj && q.inj) {
        const pc = p.hit.name.includes('©') ? 0 : 1;
        const qc = q.hit.name.includes('©') ? 0 : 1;
        if (pc !== qc) return pc - qc;
      }
      return p.lo - q.lo;
    });
    return pool[0]?.hit ?? null;
  }
  /** Where a ray meets the ground (or water). */
  ground(ray: THREE.Ray, out = new THREE.Vector3()): THREE.Vector3 | null {
    if (ray.direction.y > -0.01) return null; let y = 10;
    for (let i = 0; i < 5; i++) { const t = (y - ray.origin.y) / ray.direction.y; out.copy(ray.origin).addScaledVector(ray.direction, t); y = Math.max(0, this.height(out.x, out.z)); }
    return out;
  }
  stats() { let n = 0, b = 0; for (const t of this.tiles.values()) if (t.state === 2) { n++; b += t.bytes; } return { tiles: n, mb: Math.round(b / 1e6), queue: this.queue.length, pending: this.pending }; }
}
