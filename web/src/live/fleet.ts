import * as THREE from 'three';
import { MOVING, type Entity, type EntityKind } from '../../../shared/model.ts';
import { CITY } from '../../../shared/city.ts';
import { toX, toZ } from '../../../shared/geo.ts';
import { layer } from './layers.ts';
import { U } from '../engine/env.ts';
import type { Engine } from '../engine/engine.ts';
import { Batch, MODELS } from './models.ts';
import { COMMON_FRAG, COMMON_VERT } from '../engine/env.ts';

const BLK_SHIFT = 4; // 16 segments per coarse AABB block
const BLK_SIZE = 1 << BLK_SHIFT;

export class Path {
  s: Float32Array; len: number; n: number;
  private invL2: Float64Array;
  private segLen: Float64Array;
  private bMinX: Float32Array;
  private bMaxX: Float32Array;
  private bMinZ: Float32Array;
  private bMaxZ: Float32Array;
  private nBlocks: number;

  constructor(public p: Float32Array, public dir = -1, public closed = false) {
    this.n = p.length / 4;
    this.s = new Float32Array(this.n);
    const segs = Math.max(0, this.n - 1);
    this.invL2 = new Float64Array(segs);
    this.segLen = new Float64Array(segs);
    for (let i = 1; i < this.n; i++) {
      const dx = p[i * 4] - p[i * 4 - 4], dz = p[i * 4 + 1] - p[i * 4 - 3];
      const l2 = dx * dx + dz * dz, sl = Math.sqrt(l2);
      this.segLen[i - 1] = sl;
      this.s[i] = this.s[i - 1] + sl;
      this.invL2[i - 1] = l2 > 0 ? 1 / l2 : 1;
    }
    this.len = this.n > 0 ? this.s[this.n - 1] : 0;

    const nb = segs > 0 ? ((segs + BLK_SIZE - 1) >> BLK_SHIFT) : 0;
    this.nBlocks = nb;
    this.bMinX = new Float32Array(nb);
    this.bMaxX = new Float32Array(nb);
    this.bMinZ = new Float32Array(nb);
    this.bMaxZ = new Float32Array(nb);
    for (let b = 0; b < nb; b++) {
      const i0 = b << BLK_SHIFT, i1 = Math.min(segs, i0 + BLK_SIZE);
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let v = i0; v <= i1; v++) {
        const vx = p[v * 4], vz = p[v * 4 + 1];
        if (vx < minX) minX = vx;
        if (vx > maxX) maxX = vx;
        if (vz < minZ) minZ = vz;
        if (vz > maxZ) maxZ = vz;
      }
      this.bMinX[b] = minX; this.bMaxX[b] = maxX;
      this.bMinZ[b] = minZ; this.bMaxZ[b] = maxZ;
    }
  }
  at(s: number, o: { x: number; y: number; z: number; tx: number; tz: number; u: number }) {
    s = Math.min(this.len, Math.max(0, s)); let a = 0, b = this.n - 1; while (b - a > 1) { const m = (a + b) >> 1; if (this.s[m] <= s) a = m; else b = m; }
    const L = this.s[b] - this.s[a] || 1, t = (s - this.s[a]) / L, p = this.p, i = a * 4, j = b * 4; o.x = p[i] + (p[j] - p[i]) * t; o.z = p[i + 1] + (p[j + 1] - p[i + 1]) * t; o.y = p[i + 2] < 0 && p[i + 2] === -1 ? -1 : p[j + 2] === -1 ? -1 : p[i + 2] + (p[j + 2] - p[i + 2]) * t; o.tx = (p[j] - p[i]) / L; o.tz = (p[j + 1] - p[i + 1]) / L; o.u = t < 0.5 ? p[i + 3] : p[j + 3]; return o;
  }
  /** Closure-free, zero-allocation segment projection using 16-segment hierarchical AABB pruning + binary-searched hint seeding. */
  projectInto(x: number, z: number, hint: number, out: { s: number; d: number }): void {
    const segs = this.n - 1;
    if (segs <= 0) { out.s = 0; out.d = Infinity; return; }
    const p = this.p, S = this.s, invL2 = this.invL2, segLen = this.segLen;
    let bd = Infinity, bs = 0;

    // Seed bd tightly so coarse block AABBs prune 90%+ of the polyline immediately
    let seedBlk = -1;
    if (hint >= 0) {
      let lo = 0, hi = segs;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (S[m] <= hint) lo = m; else hi = m; }
      seedBlk = lo >> BLK_SHIFT;
    } else if (this.nBlocks > 1) {
      // Pick the block whose AABB is closest to (x, z) as the initial seed
      let bestBlkD2 = Infinity;
      const bMinX = this.bMinX, bMaxX = this.bMaxX, bMinZ = this.bMinZ, bMaxZ = this.bMaxZ, nb = this.nBlocks;
      for (let b = 0; b < nb; b++) {
        const dxb = x < bMinX[b] ? bMinX[b] - x : x > bMaxX[b] ? x - bMaxX[b] : 0;
        const dzb = z < bMinZ[b] ? bMinZ[b] - z : z > bMaxZ[b] ? z - bMaxZ[b] : 0;
        const d2 = dxb * dxb + dzb * dzb;
        if (d2 < bestBlkD2) { bestBlkD2 = d2; seedBlk = b; if (d2 === 0) break; }
      }
    }

    if (seedBlk >= 0) {
      const i0 = seedBlk << BLK_SHIFT, i1 = i0 + BLK_SIZE < segs ? i0 + BLK_SIZE : segs;
      for (let i = i0; i < i1; i++) {
        const i4 = i << 2, ax = p[i4], az = p[i4 + 1], dx = p[i4 + 4] - ax, dz = p[i4 + 5] - az;
        let t = ((x - ax) * dx + (z - az) * dz) * invL2[i];
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const ex = ax + dx * t - x, ez = az + dz * t - z;
        const s = S[i] + segLen[i] * t;
        let d = ex * ex + ez * ez;
        if (hint >= 0) {
          const ds = s >= hint ? s - hint : hint - s;
          d += (ds < 400 ? ds : 400) * 4;
        }
        if (d < bd) { bd = d; bs = s; }
      }
    }

    const bMinX = this.bMinX, bMaxX = this.bMaxX, bMinZ = this.bMinZ, bMaxZ = this.bMaxZ, nb = this.nBlocks;
    for (let b = 0; b < nb; b++) {
      if (b === seedBlk) continue;
      const dxb = x < bMinX[b] ? bMinX[b] - x : x > bMaxX[b] ? x - bMaxX[b] : 0;
      const dx2 = dxb * dxb;
      if (dx2 >= bd) continue;
      const dzb = z < bMinZ[b] ? bMinZ[b] - z : z > bMaxZ[b] ? z - bMaxZ[b] : 0;
      let minCost = dx2 + dzb * dzb;
      if (minCost >= bd) continue;
      const i0 = b << BLK_SHIFT, i1 = i0 + BLK_SIZE < segs ? i0 + BLK_SIZE : segs;
      if (hint >= 0) {
        const sLo = S[i0], sHi = S[i1];
        const minDs = hint < sLo ? sLo - hint : hint > sHi ? hint - sHi : 0;
        if (minDs > 0) {
          minCost += (minDs < 400 ? minDs : 400) * 4;
          if (minCost >= bd) continue;
        }
      }
      for (let i = i0; i < i1; i++) {
        const i4 = i << 2, ax = p[i4], az = p[i4 + 1], dx = p[i4 + 4] - ax, dz = p[i4 + 5] - az;
        let t = ((x - ax) * dx + (z - az) * dz) * invL2[i];
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const ex = ax + dx * t - x, ez = az + dz * t - z;
        const s = S[i] + segLen[i] * t;
        let d = ex * ex + ez * ez;
        if (hint >= 0) {
          const ds = s >= hint ? s - hint : hint - s;
          d += (ds < 400 ? ds : 400) * 4;
        }
        if (d < bd) { bd = d; bs = s; }
      }
    }
    out.s = bs;
    out.d = Math.sqrt(bd);
  }
  project(x: number, z: number, hint = -1): [number, number] {
    const tmp = { s: 0, d: 0 };
    this.projectInto(x, z, hint, tmp);
    return [tmp.s, tmp.d];
  }
}
export interface RailRoute { color: string; name: string; type: string; lines: Path[] }
/** Rendered state of one moving thing. Displayed position chases observed fixes; it never invents new ones. */
export interface Track { e: Entity; kind: EntityKind; x: number; y: number; z: number; hd: number; path: Path | null; s: number; s0: number; s1: number; x0: number; z0: number; y0: number; x1: number; z1: number; y1: number; t0: number; T: number; sgn: number; lastFix: number; gap: number; u: number; vx: number; vz: number; vy: number; seed: number; color: THREE.Color; model: string; born: number; trail: Float32Array; tn: number; ti: number; tt: number; fade: number; speed: number; fixes: number; route?: string; styleKey?: string }
const DR = new Set<EntityKind>(['aircraft', 'helicopter', 'vessel']);
const ICAO_W = /^(B76|B77|B78|A33|A34|A35|A30|A31[0]|MD11|DC10|B74|A38|IL96)/, ICAO_R = /^(E1[0-9]|E7|E9[0]|CRJ|E45|E135|E145|E170|E75)/, ICAO_P = /^(DH8|AT[4-7]|DHC|SF34|C402|TECN|P212|PC12|C208|B190|BE[129]|SW4|JS|E120)/, ICAO_B = /^(GL|CL[36]|C25|C5[0-9]|C6[0-9]|C7[0-9]|LJ|F2T|F9|FA|E5|H25|G[A1-9]|GA|ASTR|BE40|HDJT|PRM|PC24|SF50|EA50)/;
export function aircraftModel(type = '', cat = ''): string { if (/^B74|A38|A34/.test(type)) return 'quad'; if (ICAO_W.test(type) || cat === 'A5') return 'wide'; if (ICAO_R.test(type)) return 'regional'; if (ICAO_P.test(type)) return 'prop'; if (ICAO_B.test(type)) return 'bizjet'; if (cat === 'A7' || /^(H60|EC|AS3|B40|B06|R44|R22|S76|A109|A139|B429)/.test(type)) return 'heli'; if (cat === 'A1' || /^(C1|P28|SR2|DA|BE3|M20|PA|C82)/.test(type)) return 'ga'; return cat === 'A2' ? 'bizjet' : 'narrow'; }
/** Compress altitude so cruising traffic stays inside the diorama while approaches remain true. */
export const skyY = (alt: number) => (alt < 250 ? alt : 250 + (alt - 250) * 0.22);
const AIRLINE: [RegExp, string][] = [[/^JBU/, '#1b4f9c'], [/^DAL|^EDV/, '#a3132f'], [/^AAL|^RPA|^ENY|^JIA|^PDT/, '#2f66a8'], [/^UAL/, '#12418c'], [/^SWA/, '#e0a526'], [/^NKS/, '#e5c419'], [/^FFT/, '#2c7a4b'], [/^KAP/, '#2a6ca0'], [/^BAW/, '#1f3c7d'], [/^DLH/, '#1b2f5f'], [/^AFR/, '#2a3f8f'], [/^EIN/, '#1d8a6b'], [/^ICE/, '#173a72'], [/^UAE/, '#b4232c'], [/^QTR/, '#6b2140'], [/^THY/, '#b3202b'], [/^FDX/, '#5b2c86'], [/^UPS/, '#5c3b1e'], [/^ACA|^JZA/, '#b3202b'], [/^VIR/, '#a8182f'], [/^KLM/, '#2f9fd0'], [/^TAP/, '#2e8a4e'], [/^SAS/, '#23357a'], [/^IBE/, '#c8872a'], [/^HAL/, '#5b2a7a'], [/^ASA/, '#1d4f72']];
const COLOR_CACHE = new Map<string, THREE.Color>();
function cachedColor(hex: string): THREE.Color {
  let c = COLOR_CACHE.get(hex);
  if (!c) {
    if (COLOR_CACHE.size >= 256) COLOR_CACHE.clear();
    c = new THREE.Color(hex);
    COLOR_CACHE.set(hex, c);
  }
  return c;
}

export class Fleet {
  tracks = new Map<string, Track>(); rail: Record<string, RailRoute> = {}; bus: Record<string, Path[]> = {}; group = new THREE.Group(); private batch = new Map<string, Batch>(); hidden = new Set<string>(); selected: string | null = null; hover: string | null = null; trails = true; xray = 0; playback = 1; lines: THREE.Group = new THREE.Group(); private linesDraped = false; private dots: THREE.Points; private dotN = 0; private trailMesh: THREE.LineSegments; private wake: THREE.InstancedMesh; private wakeN = 0; visible: Track[] = []; show: (t: Track) => boolean = () => true; stationsY = new Map<string, number>(); private routeHi: THREE.Mesh | null = null; private routeHiKey = '';
  private M = new THREE.Matrix4(); private Q = new THREE.Quaternion(); private E = new THREE.Euler(0, 0, 0, 'YXZ'); private V = new THREE.Vector3(); private S = new THREE.Vector3(); private posOut = new THREE.Vector3(); private updSphere = new THREE.Sphere(); private projOut = { s: 0, d: 0 }; private o = { x: 0, y: 0, z: 0, tx: 0, tz: 0, u: 0 };
  private dpAttr: THREE.BufferAttribute; private dcAttr: THREE.BufferAttribute; private tpAttr: THREE.BufferAttribute; private tcAttr: THREE.BufferAttribute;
  private hadDots = false; private hadTrails = false; private hadWake = false;
  constructor(private en: Engine) {
    this.group.matrixAutoUpdate = false; en.scene.add(this.group); const N = 3000, g = new THREE.BufferGeometry(); for (const [k, n] of [['position', 3], ['col', 4]] as const) { const a = new THREE.BufferAttribute(new Float32Array(N * n), n); a.setUsage(THREE.DynamicDrawUsage); g.setAttribute(k, a); }
    this.dpAttr = g.getAttribute('position') as THREE.BufferAttribute;
    this.dcAttr = g.getAttribute('col') as THREE.BufferAttribute;
    this.dots = new THREE.Points(g, new THREE.ShaderMaterial({ transparent: true, depthWrite: false, depthTest: true, uniforms: { ...U }, vertexShader: 'attribute vec4 col; varying vec4 vC; void main(){ vC=col; vec4 mv=modelViewMatrix*vec4(position,1.); gl_Position=projectionMatrix*mv; gl_Position.z-=.0006*gl_Position.w; gl_PointSize=8.; }', fragmentShader: 'precision highp float; uniform float uLamps; varying vec4 vC; void main(){ vec2 p=gl_PointCoord*2.-1.; float d=length(p); if(d>1.) discard; float a=smoothstep(1.,.6,d); float r=smoothstep(.62,.5,d); vec3 c=mix(vec3(.98,.97,.94),vC.rgb,r); gl_FragColor=vec4(c*(1.+uLamps*1.6*r),a*vC.a); }' })); this.dots.frustumCulled = false; this.dots.renderOrder = 45; this.group.add(this.dots);
    const tg = new THREE.BufferGeometry(), TN = 40000; for (const [k, n] of [['position', 3], ['col', 4]] as const) { const a = new THREE.BufferAttribute(new Float32Array(TN * n), n); a.setUsage(THREE.DynamicDrawUsage); tg.setAttribute(k, a); }
    this.tpAttr = tg.getAttribute('position') as THREE.BufferAttribute;
    this.tcAttr = tg.getAttribute('col') as THREE.BufferAttribute;
    this.trailMesh = new THREE.LineSegments(tg, new THREE.ShaderMaterial({ transparent: true, depthWrite: false, uniforms: { ...U }, vertexShader: 'attribute vec4 col; varying vec4 vC; void main(){ vC=col; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }', fragmentShader: 'precision highp float; uniform float uLamps; varying vec4 vC; void main(){ gl_FragColor=vec4(vC.rgb*(1.+uLamps*.8),vC.a); }' })); this.trailMesh.frustumCulled = false; this.trailMesh.renderOrder = 44; this.group.add(this.trailMesh);
    const wg = new THREE.PlaneGeometry(1, 1); wg.rotateX(-Math.PI / 2); wg.translate(0, 0, 0.5); this.wake = new THREE.InstancedMesh(wg, new THREE.ShaderMaterial({ transparent: true, depthWrite: false, uniforms: { ...U }, vertexShader: 'varying vec2 vU; varying vec3 vW; void main(){ vU=vec2(position.x*2.,position.z); vec4 w=modelMatrix*instanceMatrix*vec4(position,1.); vW=w.xyz; gl_Position=projectionMatrix*viewMatrix*w; gl_Position.z-=.0002*gl_Position.w; }', fragmentShader: COMMON_FRAG + 'varying vec2 vU; varying vec3 vW; void main(){ float x=abs(vU.x),t=vU.y; float arm=exp(-pow((x-.12-t*.8)/(.05+t*.12),2.))*(1.-t); float core=exp(-pow(x/(.16+t*.2),2.))*exp(-t*3.); float n=.45+.8*noise(vW.xz*.05); float a=(arm*.5+core*.65)*n*smoothstep(0.,.03,t); gl_FragColor=vec4(vec3(.85,.9,.92)*(uSunCol*.28+uSkyCol*.9+uLamps*.02),a*.62); }' }), 128); this.wake.frustumCulled = false; this.wake.renderOrder = 6; this.group.add(this.wake); en.scene.add(this.lines);
  }
  async load() {
    const d = await (await fetch('/city/shapes.json?v=' + this.en.city.version)).json();
    for (const [id, r] of Object.entries<any>(d.rail)) this.rail[id] = { ...r, lines: r.lines.map((l: number[]) => new Path(Float32Array.from(l))) };
    for (const [id, ls] of Object.entries<any>(d.bus)) this.bus[id] = ls.map((l: number[]) => { const n = (l.length - 1) / 3, p = new Float32Array(n * 4); for (let i = 0; i < n; i++) { p[i * 4] = l[1 + i * 3]; p[i * 4 + 1] = l[2 + i * 3]; p[i * 4 + 2] = l[3 + i * 3]; } return new Path(p, l[0]); });
    // The baked pack keeps only the surface pieces. The city's static file stitches the tunnels, including downtown.
    if (CITY.id === 'dc') try {
      const metro = await (await fetch('/metrorail.json')).json() as { routes: { id: string; name: string; color: string; lines: number[][][] }[] };
      if (metro.routes?.length) {
        for (const id of Object.keys(this.rail)) if (this.rail[id].type === 'subway' || this.rail[id].type === 'lightrail') delete this.rail[id];
        for (const r of metro.routes) this.rail[r.id] = { color: r.color, name: r.name, type: 'subway', lines: r.lines.map((pts) => { const p = new Float32Array(pts.length * 4); pts.forEach(([x, z], i) => { p[i * 4] = x; p[i * 4 + 1] = z; p[i * 4 + 2] = 12; }); return new Path(p); }) };
      }
    } catch { /* the baked surface pieces remain */ }
    this.buildLines(); for (const t of this.tracks.values()) this.snap(t, t.x1, t.z1);
  }
  /** Route ribbons: quiet on the surface, dashed and x-rayed where they run underground. DC's rail is a thin screen-space stroke on the terrain, about 3.5 px, so a street view does not paint a band across the roofs. */
  private buildLines() {
    const buckets = new Map<string, { p: number[]; c: number[]; a: number[]; under: boolean; overlay: boolean; lid: string }>();
    const bucket = (lid: string, under: boolean, overlay: boolean) => {
      const k = lid + (under ? ':u' : overlay ? ':o' : ':s');
      let b = buckets.get(k);
      if (!b) buckets.set(k, (b = { p: [], c: [], a: [], under, overlay, lid }));
      return b;
    };
    const W = 1;
    for (const r of Object.values(this.rail)) {
      const lid = r.type === 'ferry' ? 'sea' : r.type === 'commuter' || r.type === 'amtrak' ? 'commuter' : r.type === 'silverline' ? 'bus' : 'rail';
      const dcMap = CITY.id === 'dc' && (lid === 'rail' || lid === 'commuter');
      const k = new THREE.Color(r.color), sv = r.type === 'ferry';
      for (const l of r.lines) {
        const p = l.p;
        for (let i = 0; i < l.n - 1; i++) {
          const a = i * 4, b = a + 4, dx = p[b] - p[a], dz = p[b + 1] - p[a + 1], L = Math.hypot(dx, dz) || 1, nx = -dz / L, nz = dx / L;
          const under = !dcMap && (p[a + 3] === 1 || p[b + 3] === 1), O = bucket(lid, under, dcMap);
          const yOf = (e: number) => (dcMap && this.en.city.heightData ? this.en.city.height(p[e], p[e + 1]) + 0.6 : p[e + 2] + (sv ? 0.8 : 1.2));
          const q = (e: number, sd: number, s: number) => { O.p.push(p[e], yOf(e), p[e + 1]); O.c.push(k.r, k.g, k.b); O.a.push(nx * sd * W, nz * sd * W, s, sv ? 1 : r.type === 'commuter' || r.type === 'amtrak' ? 2 : r.type === 'silverline' ? 3 : 0); };
          q(a, 1, l.s[i]); q(a, -1, l.s[i]); q(b, 1, l.s[i + 1]); q(b, 1, l.s[i + 1]); q(a, -1, l.s[i]); q(b, -1, l.s[i + 1]);
        }
      }
    }
    for (const b of buckets.values()) {
      if (!b.p.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(b.p, 3));
      g.setAttribute('col', new THREE.Float32BufferAttribute(b.c, 3));
      g.setAttribute('ex', new THREE.Float32BufferAttribute(b.a, 4));
      const m = new THREE.Mesh(g, new THREE.ShaderMaterial({ side: THREE.DoubleSide, transparent: true, depthWrite: false, depthTest: !b.under, uniforms: { ...U, uMpp: { value: 1 }, uUnder: { value: b.under ? 1 : 0 }, uOverlay: { value: b.overlay ? 1 : 0 } }, vertexShader: 'attribute vec3 col; attribute vec4 ex; uniform float uMpp,uOverlay; varying vec3 vC; varying float vS,vK; void main(){ float w=max(ex.w==1.?1.:1.6,uMpp*(ex.w==1.?.5:ex.w==2.?.9:ex.w==3.?.8:1.25)); if(uOverlay>.5) w=uMpp*1.75; vC=col; vS=ex.z; vK=ex.w; vec3 p=position; p.xz+=ex.xy*w; gl_Position=projectionMatrix*viewMatrix*vec4(p,1.); if(uOverlay<.5) gl_Position.z-=.0007*gl_Position.w; }', fragmentShader: 'precision highp float; uniform float uMpp,uUnder,uLamps,uXray,uOverlay; varying vec3 vC; varying float vS,vK; void main(){ if(uOverlay>.5){ gl_FragColor=vec4(vC,0.92); return; } float a=smoothstep(.35,2.6,uMpp)*.55; if(uUnder>.5){ float d=step(.45,fract(vS/(uMpp*9.))); a=mix(a*.30*mix(.12,1.,d),.95,uXray); } else a=max(a,uXray*.9); if(vK==1.){ float d=step(.5,fract(vS/(uMpp*10.))); a*=.1*d*(1.-.6*uLamps); } if(vK==2.) a*=.75; vec3 col=vK==1.?mix(vC,vec3(.72,.86,.92),.55):vC; gl_FragColor=vec4(col*(1.+uLamps*(vK==1.?-.5:.12)+uXray*.6),a); }' }));
      m.frustumCulled = false; m.renderOrder = b.overlay ? 8 : b.under ? 38 : 20; m.userData.lid = b.lid; m.userData.layerRef = layer(b.lid) ?? null; this.lines.add(m);
    }
    this.linesDraped = CITY.id !== 'dc' || !!this.en.city.heightData;
  }
  set(e: Entity, dur?: number) {
    if (!MOVING.has(e.kind)) return; const now = performance.now(), x = toX(e.lon), z = toZ(e.lat), air = e.kind === 'aircraft' || e.kind === 'helicopter'; let t = this.tracks.get(e.id); const ground = air && e.props.onGround === true, y = air ? (ground ? -2 : Math.max(0, e.alt ?? 0)) : -1;
    if (!t) { t = { e, kind: e.kind, x, y: 0, z, hd: e.heading ?? 0, path: null, s: 0, s0: 0, s1: 0, x0: x, z0: z, y0: y, x1: x, z1: z, y1: y, t0: now, T: 1, sgn: 1, lastFix: e.t, gap: 8000, u: 0, vx: 0, vz: 0, vy: 0, seed: Math.random(), color: new THREE.Color(), model: '', born: now, trail: new Float32Array(0), tn: 0, ti: 0, tt: 0, fade: 0, speed: e.speed ?? 0, fixes: 1, route: '' }; this.tracks.set(e.id, t); this.style(t); this.snap(t, x, z); t.s = t.s0 = t.s1; if (air && y >= 0) t.y = skyY(y); return; }
    t.e = e; this.style(t); t.speed = e.speed ?? t.speed; if (e.t === t.lastFix && x === t.x1 && z === t.z1) return; const g = Math.max(800, e.t - t.lastFix); t.gap = t.gap * 0.6 + Math.min(g, 30000) * 0.4; t.lastFix = e.t; t.fixes++;
    if (DR.has(e.kind)) { const v = e.speed ?? 0, h = ((e.heading ?? t.hd) * Math.PI) / 180; t.vx = Math.sin(h) * v; t.vz = -Math.cos(h) * v; t.vy = Number(e.props.vr ?? 0) || 0; t.x1 = x; t.z1 = z; t.y1 = y; t.t0 = now; t.T = dur ?? Math.min(2500, t.gap); t.x0 = t.x; t.z0 = t.z; t.y0 = t.y; return; }
    const ox = t.x, oz = t.z; t.x0 = ox; t.z0 = oz; t.x1 = x; t.z1 = z; t.t0 = now; t.T = dur ?? Math.min(22000, Math.max(3000, t.gap * 1.08)); const op = t.path; this.snap(t, x, z);
    if (t.path && t.path === op) { t.s0 = t.s; const ds = t.s1 - t.s0; if (Math.abs(ds) > 2500) t.s0 = t.s1; else if (Math.abs(ds) > 12) t.sgn = Math.sign(ds); }
    else if (t.path) { t.path.projectInto(ox, oz, -1, this.projOut); t.s0 = this.projOut.d < 260 ? this.projOut.s : t.s1; t.s = t.s0; const ds = t.s1 - t.s0; if (Math.abs(ds) > 2500) t.s0 = t.s1; else if (Math.abs(ds) > 6) t.sgn = Math.sign(ds); }
    const dx = x - ox, dz = z - oz;
    if (dx * dx + dz * dz > 16000000) { t.x = t.x0 = x; t.z = t.z0 = z; }
  }
  private snap(t: Track, x: number, z: number) {
    const r = t.route ?? String(t.e.props.route ?? ''), rr = this.rail[r], list = rr ? rr.lines : this.bus[r]; if (!list || t.kind === 'shuttle') { t.path = null; return; } const lim = rr ? (rr.type === 'ferry' ? 500 : 130) : 42, dir = t.e.props.dir as number; let best: Path | null = null, bd = Infinity, bs = 0;
    const po = this.projOut;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      p.projectInto(x, z, p === t.path ? t.s : -1, po);
      const k = po.d + (p === t.path ? -14 : 0) + (p.dir >= 0 && p.dir !== dir ? 9 : 0);
      if (k < bd) { bd = k; best = p; bs = po.s; }
    }
    if (!best || bd > lim) { t.path = null; return; }
    const fresh = t.path !== best; t.path = best; t.s1 = bs; if (fresh) { const o = best.at(bs, this.o); if (t.fixes <= 1 || !t.sgn) { if (best.dir >= 0) t.sgn = best.dir === dir ? 1 : -1; else { const h = ((t.e.heading ?? t.hd) * Math.PI) / 180; t.sgn = o.tx * Math.sin(h) - o.tz * Math.cos(h) >= 0 ? 1 : -1; } } }
  }
  private style(t: Track) {
    const e = t.e, p = e.props;
    t.route = p.route != null ? String(p.route) : '';
    const cs = p.callsign != null ? String(p.callsign) : '';
    const cIn = p.color != null ? String(p.color) : '';
    const tp = p.type != null ? String(p.type) : '';
    const cat = p.category != null ? String(p.category) : '';
    const cls = p.class != null ? String(p.class) : '';
    const key = `${e.kind}|${cIn}|${cs}|${tp}|${cat}|${cls}`;
    if (t.styleKey === key) return;
    t.styleKey = key;
    let c = cIn;
    switch (e.kind) { case 'subway': t.model = 'subway'; break; case 'lightrail': t.model = 'trolley'; break; case 'commuter': t.model = 'coach'; c ||= '#80276C'; break; case 'amtrak': t.model = 'coach'; c ||= '#1c5c8c'; break; case 'bus': t.model = 'bus'; c ||= '#FFC72C'; break; case 'silverline': t.model = 'artic'; c = '#8a959c'; break; case 'shuttle': t.model = 'shuttle'; c ||= '#b5653a'; break; case 'ferry': t.model = 'ferry'; c = '#2f86a6'; break; case 'helicopter': t.model = 'heli'; c ||= '#c25b3a'; break; case 'aircraft': t.model = aircraftModel(tp, cat); c = AIRLINE.find(([r]) => r.test(cs))?.[1] ?? c; c ||= '#7d8a94'; break;
      case 'vessel': t.model = ({ cargo: 'container', container: 'container', tanker: 'tanker', tug: 'tug', pilot: 'boat', passenger: 'ferry', ferry: 'ferry', cruise: 'cruise', sailing: 'sail', fishing: 'fishing', research: 'fishing' } as any)[cls] ?? 'boat'; c ||= ({ cargo: '#3a5a7a', container: '#3a5a7a', tanker: '#9a4a38', tug: '#c98a2b', cruise: '#2f6da8', sailing: '#e8dcc0', fishing: '#3d7d78' } as any)[cls] ?? '#56707f'; break; }
    if (c) t.color.copy(cachedColor(c));
  }
  drop(id: string) { this.tracks.delete(id); if (this.selected === id) this.selected = null; }
  clear() { this.tracks.clear(); }
  pos(id: string): THREE.Vector3 | null { const t = this.tracks.get(id); return t ? this.posOut.set(t.x, t.y, t.z) : null; }
  private b(k: string, ghost: boolean) { const key = k + (ghost ? '!' : ''); let b = this.batch.get(key); if (!b) this.batch.set(key, (b = new Batch(MODELS[k].geo, ghost, this.group, (o) => this.en.casters.push(o)))); return b; }
  /** visual exaggeration so miniatures stay legible as the view widens */
  scaleOf(t: Track, mpp: number): number { const L = t.kind === 'vessel' ? Math.max(8, Number(t.e.props.length) || 20) : MODELS[t.model].len, air = t.kind === 'aircraft' || t.kind === 'helicopter'; const px = air ? (t.model === 'ga' || t.model === 'heli' ? 14 : 22) : t.kind === 'ferry' ? 20 : t.kind === 'vessel' ? 15 : t.kind === 'bus' || t.kind === 'shuttle' ? 9.5 : t.kind === 'commuter' || t.kind === 'amtrak' ? 11 : 10; return Math.max(1, Math.min((px * mpp) / L, air ? 46 : 16)); }
  /** The selected bus's baked route, drawn only while it is selected. Rail lines stay as they are. */
  private routeHighlight() {
    const id = this.selected, t = id ? this.tracks.get(id) : undefined, route = t?.kind === 'bus' ? (t.route ?? String(t.e.props.route ?? '')) : '';
    const all = route && !this.rail[route] ? this.bus[route] : undefined;
    const dir = t?.e.props.dir as number | undefined;
    const paths = all && dir != null ? all.filter((p) => p.dir < 0 || p.dir === dir) : all;
    const draw = paths?.length ? paths : all;
    const key = draw?.length ? `${id}:${route}:${dir ?? ''}:${draw.length}` : '';
    if (key === this.routeHiKey) return;
    this.routeHiKey = key;
    if (this.routeHi) { this.routeHi.geometry.dispose(); (this.routeHi.material as THREE.Material).dispose(); this.routeHi.removeFromParent(); this.routeHi = null; }
    if (!draw?.length || !t) return;
    const pos: number[] = [], col: number[] = [], ex: number[] = [], color = t.color.clone();
    if (color.r + color.g + color.b < 0.45) color.set('#ffc72c');
    for (const l of draw) {
      const P = l.p;
      for (let i = 0; i < l.n - 1; i++) {
        const ia = i * 4, ib = ia + 4, dx = P[ib] - P[ia], dz = P[ib + 1] - P[ia + 1], L = Math.hypot(dx, dz) || 1, nx = -dz / L, nz = dx / L;
        const yOf = (e: number) => { const y = P[e + 2]; return (y < 0 ? this.en.city.height(P[e], P[e + 1]) : y) + 1.2; };
        const q = (e: number, sd: number) => { pos.push(P[e], yOf(e), P[e + 1]); col.push(color.r, color.g, color.b); ex.push(nx * sd, nz * sd, l.s[i]); };
        q(ia, 1); q(ia, -1); q(ib, 1); q(ia, -1); q(ib, -1); q(ib, 1);
      }
    }
    if (pos.length < 9) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('col', new THREE.Float32BufferAttribute(col, 3));
    g.setAttribute('ex', new THREE.Float32BufferAttribute(ex, 3));
    // 4px on screen, constant in clip space, drawn above the roads. A 1m side sample only supplies the direction; skip it when that sample crosses the camera, or the stroke fills the view.
    const m = new THREE.Mesh(g, new THREE.ShaderMaterial({ side: THREE.DoubleSide, transparent: true, depthWrite: false, depthTest: false, uniforms: { ...U, uMpp: { value: 1 } }, vertexShader: 'attribute vec3 col; attribute vec3 ex; uniform vec2 uRes; varying vec3 vC; void main(){ vC=col; vec4 clip=projectionMatrix*viewMatrix*vec4(position,1.); vec2 n=vec2(0.); if(clip.w>0.05){ vec4 side=projectionMatrix*viewMatrix*vec4(position+vec3(ex.x,0.,ex.y),1.); if(side.w>0.05){ vec2 d=side.xy/side.w-clip.xy/clip.w; float len=length(d); if(len>1e-5&&len<0.25) n=d/len; } clip.xy+=n*(4./uRes.y)*clip.w; } gl_Position=clip; gl_Position.z-=.001*gl_Position.w; }', fragmentShader: 'precision highp float; varying vec3 vC; void main(){ gl_FragColor=vec4(vC,0.72); }' }));
    m.frustumCulled = false; m.renderOrder = 36; m.userData.lid = 'bus'; m.userData.layerRef = layer('bus') ?? null; this.lines.add(m); this.routeHi = m;
  }
  update(now: number, dt: number, skew: number) {
    if (!this.linesDraped && this.en.city.heightData) { for (const m of [...this.lines.children] as THREE.Mesh[]) { m.geometry.dispose(); (m.material as THREE.Material).dispose(); } this.lines.clear(); this.routeHi = null; this.routeHiKey = ''; this.buildLines(); }
    this.routeHighlight();
    const mpp = this.en.mpp, city = this.en.city, o = this.o, fr = this.en.frustum, sph = this.updSphere;
    this.visible.length = 0; this.dotN = 0; this.wakeN = 0;
    const dp = this.dpAttr, dc = this.dcAttr, dpArr = dp.array as Float32Array, dcArr = dc.array as Float32Array;
    const tp = this.tpAttr, tc = this.tcAttr, tpArr = tp.array as Float32Array, tcArr = tc.array as Float32Array;
    const dotA = Math.min(1, Math.max(0, (mpp - 4.5) / 6)), srv = Date.now() + skew, tide = U.uTide.value;
    const eDr = 1 - Math.exp(-dt * (this.playback !== 1 ? 5 : 1.6));
    const eHd2 = 1 - Math.exp(-dt * 2), eAlt = 1 - Math.exp(-dt * 1.2), eHd7 = 1 - Math.exp(-dt * 7), eHd3 = 1 - Math.exp(-dt * 3);
    let tn = 0;
    const lineChildren = this.lines.children as THREE.Mesh[];
    for (let i = 0; i < lineChildren.length; i++) {
      const m = lineChildren[i], mat = m.material as THREE.ShaderMaterial;
      mat.uniforms.uMpp.value = mpp;
      const ly = m.userData.layerRef;
      if (ly !== undefined) m.visible = !ly || ly.on !== false;
      else if (m.userData.lid) { const found = layer(m.userData.lid) ?? null; m.userData.layerRef = found; m.visible = !found || found.on !== false; }
    }
    for (const t of this.tracks.values()) {
      const k = Math.min(1, (now - t.t0) / t.T), px = t.x, pz = t.z; let pitch = 0, bank = 0;
      if (DR.has(t.kind)) {
        const age = Math.min(25, Math.max(0, (this.playback !== 1 ? 0 : (srv - t.lastFix) * 0.001))), tx = t.x1 + t.vx * age, tz = t.z1 + t.vz * age;
        const jx = tx - t.x, jz = tz - t.z;
        if (jx * jx + jz * jz > 36000000) { t.x = tx; t.z = tz; }
        if (this.playback !== 1) { t.x = t.x0 + (t.x1 - t.x0) * k; t.z = t.z0 + (t.z1 - t.z0) * k; }
        else { t.x += t.vx * dt; t.z += t.vz * dt; t.x += (tx - t.x) * eDr; t.z += (tz - t.z) * eDr; }
        const hd = t.e.heading ?? t.hd, dh = ((((hd - t.hd) % 360) + 540) % 360) - 180; t.hd += dh * eHd2; bank = Math.max(-0.4, Math.min(0.4, dh * 0.03));
        if (t.kind === 'vessel') t.y = tide + Math.sin(now * 0.001 + t.seed * 9) * 0.12;
        else { const alt = t.y1 === -2 ? -2 : t.y1 + t.vy * age, g = Math.max(0, city.height(t.x, t.z)), ty = alt === -2 ? g + 0.1 : Math.max(g + 0.1, skyY(alt)); t.y += (ty - t.y) * eAlt; pitch = alt === -2 ? 0 : Math.max(-0.12, Math.min(0.25, t.vy * 0.016)); if (alt === -2) bank = 0; }
      } else if (t.path) {
        t.s = t.s0 + (t.s1 - t.s0) * k; t.path.at(t.s, o); t.x = o.x; t.z = o.z; t.y = o.y === -1 ? city.height(o.x, o.z) + 0.25 : t.kind === 'ferry' ? tide : o.y; t.u = o.u; const hd = Math.atan2(o.tx * t.sgn, -o.tz * t.sgn) * 57.2958; const dh = ((((hd - t.hd) % 360) + 540) % 360) - 180; t.hd += dh * eHd7;
      } else {
        t.x = t.x0 + (t.x1 - t.x0) * k; t.z = t.z0 + (t.z1 - t.z0) * k; t.u = 0; t.y = t.kind === 'ferry' ? tide : Math.max(city.height(t.x, t.z), 0) + 0.25;
        const mdx = t.x1 - t.x0, mdz = t.z1 - t.z0;
        const hd = mdx * mdx + mdz * mdz > 64 ? Math.atan2(mdx, -mdz) * 57.2958 : (t.e.heading ?? t.hd);
        const dh = ((((hd - t.hd) % 360) + 540) % 360) - 180; t.hd += dh * eHd3;
      }
      if (!this.show(t)) continue; t.fade = Math.min(1, t.fade + dt * 1.5); const sc = this.scaleOf(t, mpp), model = MODELS[t.model]; const air = t.kind === 'aircraft' || t.kind === 'helicopter';
      if (this.trails && (air || t.kind === 'ferry' || t.kind === 'vessel')) {
        const dtm = air ? 700 : 2500, cap = air ? 110 : 90;
        if (now - t.tt > dtm / Math.max(1, this.playback)) {
          t.tt = now;
          const stepDx = px - t.x, stepDz = pz - t.z;
          if (stepDx * stepDx + stepDz * stepDz < 9000000) {
            let push = t.tn === 0;
            if (!push) {
              const lastIdx = ((t.ti + cap - 1) % cap) * 3;
              const ldx = t.trail[lastIdx] - t.x, ldz = t.trail[lastIdx + 2] - t.z;
              push = ldx * ldx + ldz * ldz > (air ? 324 : 25);
            }
            if (push) {
              if (!t.trail.length) t.trail = new Float32Array(cap * 3);
              const off = t.ti * 3;
              t.trail[off] = t.x; t.trail[off + 1] = t.y + (air ? 2 * sc : 0.8); t.trail[off + 2] = t.z;
              t.ti = (t.ti + 1) % cap; t.tn = Math.min(cap, t.tn + 1);
            }
          }
        }
        const L = t.tn;
        if (L > 1 && (!t.e.props.onGround || !air)) {
          const trail = t.trail, baseAlpha = (t.e.id === this.selected ? 0.95 : 0.42) * t.fade, invLp1 = 1 / (L + 1);
          let lx = t.x, ly = t.y + (air ? 2 * sc : 0.8), lz = t.z;
          for (let i = 1; i <= L && tn < 39990; i++) {
            const j = ((t.ti - i + cap) % cap) * 3;
            const njx = trail[j], njy = trail[j + 1], njz = trail[j + 2];
            const sdx = lx - njx, sdz = lz - njz;
            if (sdx * sdx + sdz * sdz < 6250000) {
              const u = 1 - i * invLp1, a = u * Math.sqrt(u) * baseAlpha;
              const pOff = tn * 3, cOff = tn * 4;
              tpArr[pOff] = lx; tpArr[pOff + 1] = ly; tpArr[pOff + 2] = lz;
              tpArr[pOff + 3] = njx; tpArr[pOff + 4] = njy; tpArr[pOff + 5] = njz;
              tcArr[cOff] = 0.95; tcArr[cOff + 1] = 0.95; tcArr[cOff + 2] = 0.92; tcArr[cOff + 3] = a;
              tcArr[cOff + 4] = 0.95; tcArr[cOff + 5] = 0.95; tcArr[cOff + 6] = 0.92; tcArr[cOff + 7] = a * 0.95;
              tn += 2;
            }
            lx = njx; ly = njy; lz = njz;
          }
        }
      }
      sph.center.set(t.x, t.y, t.z); sph.radius = model.len * sc * 6; if (!fr.intersectsSphere(sph)) continue; this.visible.push(t); const sel = t.e.id === this.selected ? 1 : t.e.id === this.hover ? 0.6 : 0, ghost = t.u === 1;
      if (dotA > 0.01 && !air && this.dotN < 3000) {
        const di = this.dotN++, pOff = di * 3, cOff = di * 4;
        dpArr[pOff] = t.x; dpArr[pOff + 1] = t.y + 4 * sc; dpArr[pOff + 2] = t.z;
        dcArr[cOff] = t.color.r; dcArr[cOff + 1] = t.color.g; dcArr[cOff + 2] = t.color.b;
        dcArr[cOff + 3] = dotA * t.fade * (t.kind === 'bus' ? 0.75 : 1) * (ghost ? 0.6 : 1);
      }
      const rKey = t.route ?? String(t.e.props.route ?? '');
      if (t.path && this.rail[rKey] && t.kind !== 'ferry' && t.kind !== 'silverline') this.consist(t, sc, sel, ghost);
      else { const sx = t.kind === 'vessel' ? (Math.max(8, Number(t.e.props.length) || 20) / model.len) * sc : sc; this.E.set(pitch, (-t.hd * Math.PI) / 180, -bank); this.Q.setFromEuler(this.E); this.V.set(t.x, t.y, t.z); this.S.setScalar(sx * t.fade); this.M.compose(this.V, this.Q, this.S); this.b(t.model, ghost).add(this.M, t.color, t.seed, sel); }
      if ((t.kind === 'vessel' || t.kind === 'ferry') && this.wakeN < 128) { const v = t.kind === 'ferry' ? (t.path ? Math.abs(t.s1 - t.s0) / (t.T / 1000) : Math.hypot(t.x1 - t.x0, t.z1 - t.z0) / (t.T / 1000)) : t.speed; if (v > 1 && k < 1.01) { const L = model.len * sc * (t.kind === 'vessel' ? (Math.max(8, Number(t.e.props.length) || 20) / model.len) : 1); this.E.set(0, (-t.hd * Math.PI) / 180, 0); this.Q.setFromEuler(this.E); this.V.set(t.x, tide + 0.25, t.z); this.S.set(L * 1.5, 1, L * Math.min(6, 1.5 + v * 0.45)); this.M.compose(this.V, this.Q, this.S); this.wake.setMatrixAt(this.wakeN++, this.M); } }
    }
    for (const b of this.batch.values()) b.flush();
    if (this.dotN > 0 || this.hadDots) {
      if (this.dotN > 0) {
        dp.clearUpdateRanges(); dp.addUpdateRange(0, this.dotN * 3); dp.needsUpdate = true;
        dc.clearUpdateRanges(); dc.addUpdateRange(0, this.dotN * 4); dc.needsUpdate = true;
      }
      this.dots.geometry.setDrawRange(0, this.dotN);
      this.dots.visible = this.dotN > 0;
      this.hadDots = this.dotN > 0;
    }
    if (tn > 0 || this.hadTrails) {
      if (tn > 0) {
        tp.clearUpdateRanges(); tp.addUpdateRange(0, tn * 3); tp.needsUpdate = true;
        tc.clearUpdateRanges(); tc.addUpdateRange(0, tn * 4); tc.needsUpdate = true;
      }
      this.trailMesh.geometry.setDrawRange(0, tn);
      this.trailMesh.visible = tn > 0;
      this.hadTrails = tn > 0;
    }
    if (this.wakeN > 0 || this.hadWake) {
      this.wake.count = this.wakeN;
      this.wake.visible = this.wakeN > 0;
      if (this.wakeN > 0) {
        this.wake.instanceMatrix.clearUpdateRanges();
        this.wake.instanceMatrix.addUpdateRange(0, this.wakeN * 16);
        this.wake.instanceMatrix.needsUpdate = true;
      }
      this.hadWake = this.wakeN > 0;
    }
  }
  /** Multi-car trains bend along the track. */
  private consist(t: Track, sc: number, sel: number, ghost: boolean) {
    const p = t.path!, o = this.o, rawCars = Number(t.e.props.cars) || 1, cars = t.kind === 'subway' ? Math.max(rawCars, t.e.props.route === 'Blue' || t.e.props.route === 'Red' || t.e.props.route === 'Orange' ? 6 : 1) : t.kind === 'lightrail' ? Math.min(2, Math.max(1, rawCars)) : 6, shown = sc > 3 ? Math.min(cars, t.kind === 'lightrail' ? 2 : 4) : cars, M = t.kind === 'commuter' || t.kind === 'amtrak' ? 'coach' : t.model, step = (MODELS[M].len + 0.8) * sc;
    for (let i = 0; i < shown; i++) { const s = t.s - t.sgn * step * (i - (sc > 3 ? (shown - 1) / 2 : 0)); p.at(s, o); let { x, y, z } = o; const over = s < 0 ? s : s > p.len ? s - p.len : 0; x += o.tx * over; z += o.tz * over; const sl = t.sgn; this.E.set(0, Math.atan2(-o.tx * sl, -o.tz * sl) + 0, 0); this.Q.setFromEuler(this.E); this.V.set(x, y, z); this.S.setScalar(sc * t.fade); this.M.compose(this.V, this.Q, this.S); this.b(i === 0 && M === 'coach' ? 'loco' : M, ghost || o.u === 1).add(this.M, t.color, t.seed, sel); }
  }
  /** nearest visible thing to a screen point */
  pick(px: number, py: number, cam: THREE.Camera, w: number, h: number, r = 18): Track | null { let best: Track | null = null, bd = r * r; const v = this.V, mpp = this.en.mpp; for (const t of this.visible) { v.set(t.x, t.y + 1.5 * this.scaleOf(t, mpp), t.z).project(cam); const dx = ((v.x + 1) / 2) * w - px, dy = ((1 - v.y) / 2) * h - py, d = dx * dx + dy * dy; if (d < bd && v.z < 1) { bd = d; best = t; } } return best; }
}
