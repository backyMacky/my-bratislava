import * as THREE from 'three';
import { Ribbons, speedColor, type RibbonPath } from './ribbon.ts';
import { MOVING, type CityEvent, type Entity } from '../../../shared/model.ts';
import { toX, toZ } from '../../../shared/geo.ts';
import { COMMON_FRAG, COMMON_VERT, U } from '../engine/env.ts';
import type { Engine } from '../engine/engine.ts';
import { h } from '../ui/dom.ts';
import { LAYERS, layer, layerOfEntity, layerOfEvent, type Layer } from './layers.ts';
import type { Live } from './store.ts';
import type { Fleet } from './fleet.ts';
import { Docks, DOT_COLOURS, dockState } from './docks.ts';

const ICONS: Record<string, string> = {
  train: 'M8 5h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM6 11h12M9 13.6v.1M15 13.6v.1M9 16l-2 3M15 16l2 3', bus: 'M6 6h12v10H6zM6 11h12M8.5 16v2M15.5 16v2', plane: 'M12 4v16M4 13l8-4 8 4M9 20l3-2 3 2', boat: 'M4 14h16l-3 5H7zM8 14V9h8v5M12 9V5', car: 'M5 15v-3l2-4h10l2 4v3zM5 15v2M19 15v2', T: 'M12 8.200a3.800 3.800 0 1 0 0 7.600a3.800 3.800 0 1 0 0-7.600', alert: 'M12 5l8 14H4zM12 10v4M12 16.4v.2', wave: 'M4 10c2.7-3 5.3 3 8 0s5.3 3 8 0M4 15c2.7-3 5.3 3 8 0s5.3 3 8 0', anchor: 'M12 8v11M8 11h8M5 14c0 3 3 5 7 5s7-2 7-5M12 8a1.6 1.6 0 1 0 0-3.2A1.6 1.6 0 0 0 12 8', star: 'M12 4l2 6 6 2-6 2-2 6-2-6-6-2 6-2z', cloud: 'M7 16a3.5 3.5 0 0 1 0-7 5 5 0 0 1 9.5 1A3 3 0 0 1 17 16z', camera: 'M5 8h9v8H5zM14 11l5-2.5v7L14 13', cone: 'M10.5 5h3l4 13h-11zM9 13h6M4.5 18.5h15', bike: 'M7.5 18a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM16.500 18a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM7.500 15l3-6h4l2 6M10.500 9l2.500 6', bolt: 'M13 4l-6 9h5l-1 7 6-9h-5z', dot: 'M12 10.200a1.800 1.800 0 1 0 0 3.600a1.800 1.800 0 1 0 0-3.600', ball: 'M12 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM8 6.500c3 3 3 8 0 11M16 6.500c-3 3-3 8 0 11', note: 'M9 17V6l8-1.500V15M9 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM17 15a2 2 0 1 1-4 0 2 2 0 0 1 4 0', book: 'M12 7c-2-1.500-5-1.500-7-1v11c2-.5 5-.5 7 1 2-1.500 5-1.500 7-1V6c-2-.5-5-.5-7 1zM12 7v11', flag: 'M7 19V5l10 3-10 4', venue: 'M5 18V10l7-5 7 5v8M9 18v-6M15 18v-6M4 18.500h16', art: 'M12 5l6 7-6 7-6-7z', crane: 'M8 19V5M5 8h14M8 5l8 3M16 8v5M5.500 19h5', gavel: 'M7 18h10M9 15l6-6M12 6l5 5', bird: 'M4 13c4 0 4-5 8-5 2 0 3 1 4 2l4 0-3 2c0 4-4 6-8 5', sensor: 'M12 19v-8M8.500 11.500a5 5 0 1 1 7 0M12 8.200v.2', drop: 'M12 4.500c3 3.800 5 6.500 5 9.200a5 5 0 0 1-10 0c0-2.700 2-5.400 5-9.200z',
};
const NAMES = Object.keys(ICONS), AT = 8, CELL = 64;
const ICON_INDEX: Record<string, number> = Object.fromEntries(NAMES.map((n, i) => [n, i]));
function atlas() { const c = document.createElement('canvas'); c.width = AT * CELL; c.height = Math.ceil(NAMES.length / AT) * CELL; const g = c.getContext('2d')!; g.strokeStyle = '#fff'; g.lineWidth = 2; g.lineCap = g.lineJoin = 'round'; NAMES.forEach((n, i) => { g.save(); g.translate((i % AT) * CELL, Math.floor(i / AT) * CELL); g.scale(CELL / 24, CELL / 24); g.stroke(new Path2D(ICONS[n])); g.restore(); }); const t = new THREE.CanvasTexture(c); t.flipY = false; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.colorSpace = THREE.NoColorSpace; return { t, w: AT, h: Math.ceil(NAMES.length / AT) }; }
export const iconPath = (n: string) => ICONS[n] ?? ICONS.dot;

/** Ward tint from pale (0) to deep (1). 311 stays blue; safety and crashes use a warm scale so they are not the same wash. */
export function wardShade(lid: string, t: number): string {
  const k = Math.min(1, Math.max(0, t));
  const mix = (a: [number, number, number], b: [number, number, number]) => '#' + a.map((v, i) => Math.round(v + (b[i] - v) * k).toString(16).padStart(2, '0')).join('');
  if (lid === 'safety') return mix([243, 228, 196], [122, 42, 28]);
  if (lid === 'crashes') return mix([244, 214, 196], [150, 48, 32]);
  return mix([214, 228, 242], [22, 74, 138]);
}
const WARD_KEY: Record<string, [string, string]> = {
  '311': ['311 requests', 'prior day, by ward'],
  safety: ['Published safety reports', 'property and traffic, at least a day old'],
  crashes: ['Injury crashes', '30 days ending yesterday'],
};
const WARD_BUMP: Record<string, number> = { '311': 0, safety: 22, crashes: 44 };

/**
 * Reusable flat typed-array spatial hash grid for 60fps screen-space glyph medallion de-collision.
 * Uses a generation stamp so per-frame reset() is O(1) with zero heap allocations and zero array fills.
 */
export class GlyphOccupancyGrid {
  private readonly mask: number;
  private readonly stamp: Uint32Array;
  private readonly keys: Int32Array;
  private readonly vals: Int32Array;
  private gen = 1;

  constructor(pow2Size = 16384) {
    this.mask = pow2Size - 1;
    this.stamp = new Uint32Array(pow2Size);
    this.keys = new Int32Array(pow2Size);
    this.vals = new Int32Array(pow2Size);
  }

  /** O(1) frame reset without clearing backing buffers. */
  reset(): void {
    const next = (this.gen + 1) >>> 0;
    if (next === 0) {
      this.stamp.fill(0);
      this.gen = 1;
    } else {
      this.gen = next;
    }
  }

  /**
   * Look up or claim cell `(gx, gy)` for item index `idx`.
   * Returns `-1` if the cell was free (and is now claimed by `idx`), or the previously occupying item index `>= 0`.
   * When `overwrite` is true (e.g. selected/hovered mark), updates the stored index to `idx` even if occupied.
   */
  claim(gx: number, gy: number, idx: number, overwrite = false): number {
    const k = (((gx + 16384) & 0x7fff) << 16) | ((gy + 16384) & 0xffff);
    const mask = this.mask, g = this.gen, st = this.stamp, ks = this.keys, vs = this.vals;
    let slot = (Math.imul(k, 0x9e3779b1) >>> 17) & mask;
    for (let probes = 0; probes <= mask; probes++) {
      if (st[slot] !== g) {
        st[slot] = g;
        ks[slot] = k;
        vs[slot] = idx;
        return -1;
      }
      if (ks[slot] === k) {
        const prev = vs[slot];
        if (overwrite) vs[slot] = idx;
        return prev;
      }
      slot = (slot + 1) & mask;
    }
    return -1;
  }
}

export interface Mark { /** overrides the layer's zoom threshold */ far?: number; /** a screen-sized dot on the ground, with no stem (bike share stations) */ flat?: boolean; /** sit on the ground and depth-test, so a building in front hides the pin */ ground?: boolean; id: string; x: number; y: number; z: number; lift: number; size: number; color: THREE.Color; icon: number; layer: Layer; e?: Entity; ev?: CityEvent; state: number; fill: number; n: number; a: number; sx: number; sy: number }
const MAX = 6000;
/** Small glyph medallions on hairline stems, shown progressively with zoom. */
export class World {
  private speed = new Ribbons(3.2, 2.2);
  /** bike share stations as 3D docks close up; see docks.ts */
  docks: Docks;
  marks = new Map<string, Mark>(); private geo = new THREE.InstancedBufferGeometry(); private geoG = new THREE.InstancedBufferGeometry(); private mat: THREE.ShaderMaterial; private matG!: THREE.ShaderMaterial; private stem: THREE.LineSegments; private order: Mark[] = []; private dirty = true; selected: string | null = null; hover: string | null = null; group = new THREE.Group(); private fills = new THREE.Group(); beams: THREE.InstancedMesh; private beamList: { x: number; y: number; z: number; c: THREE.Color; r: number; h: number }[] = []; activeVenues = new Map<string, CityEvent[]>(); venues = new Map<string, Entity>(); paths: THREE.LineSegments; shown: Mark[] = []; playback = false; time = () => this.live.now(); onWard: (id: string) => void = () => {}; private wardList: { id: string; place: string; n: number; x: number; z: number; lid: string; qx: number; qy: number; vis: boolean }[] = []; private wardEls = new Map<string, HTMLButtonElement>(); private wardLayer = h('div', { class: 'wardtags' }); private wardKey = h('div', { class: 'wardkey' }); private raycaster = new THREE.Raycaster();
  private occGrid = new GlyphOccupancyGrid(16384);
  private updVec = new THREE.Vector3();
  private projVec = new THREE.Vector3();
  private fPos!: THREE.InstancedBufferAttribute; private fCol!: THREE.InstancedBufferAttribute; private fInf!: THREE.InstancedBufferAttribute;
  private gPos!: THREE.InstancedBufferAttribute; private gCol!: THREE.InstancedBufferAttribute; private gInf!: THREE.InstancedBufferAttribute;
  private stemPos!: THREE.BufferAttribute; private stemCol!: THREE.BufferAttribute;
  private hadF = false; private hadG = false; private hadStem = false;
  constructor(private en: Engine, private live: Live, private fleet: Fleet) {
    en.scene.add(this.group); this.docks = new Docks(en.scene); en.casters.push(this.docks.mesh); const a = atlas(), q = new THREE.PlaneGeometry(2, 2); this.geo.index = q.index; this.geo.setAttribute('position', q.getAttribute('position')); for (const [k, n] of [['iPos', 4], ['iCol', 4], ['iInf', 4]] as const) { const b = new THREE.InstancedBufferAttribute(new Float32Array(MAX * n), n); b.setUsage(THREE.DynamicDrawUsage); this.geo.setAttribute(k, b); }
    this.fPos = this.geo.getAttribute('iPos') as THREE.InstancedBufferAttribute;
    this.fCol = this.geo.getAttribute('iCol') as THREE.InstancedBufferAttribute;
    this.fInf = this.geo.getAttribute('iInf') as THREE.InstancedBufferAttribute;
    this.mat = new THREE.ShaderMaterial({ transparent: true, depthWrite: false, depthTest: false, uniforms: { ...U, uAtlas: { value: a.t }, uGrid: { value: new THREE.Vector2(a.w, a.h) }, uRes: { value: new THREE.Vector2(1, 1) } }, vertexShader: `attribute vec4 iPos,iCol,iInf; uniform vec2 uRes; varying vec2 vU; varying vec4 vC,vI; void main(){ vU=position.xy; vC=iCol; vI=iInf; vec4 p=projectionMatrix*viewMatrix*vec4(iPos.xyz,1.); p.xy+=position.xy*iPos.w*2./uRes*p.w; p.z-=.0012*p.w; gl_Position=p; }`,
      fragmentShader: `precision highp float; uniform sampler2D uAtlas; uniform vec2 uGrid; uniform float uNight,uLamps,uTime; varying vec2 vU; varying vec4 vC,vI; float sgB(vec2 p,vec2 a,vec2 b){ vec2 pa=p-a,ba=b-a; float h=clamp(dot(pa,ba)/dot(ba,ba),0.,1.); return length(pa-ba*h); } void main(){ float d=length(vU); float aa=fwidth(d); float disc=1.-smoothstep(.80-aa,.80,d); float rim=1.-smoothstep(.93-aa,.93,d); float halo=0.; if(vI.w>.5){ halo=(1.-smoothstep(.75,1.,d))*(.5+.5*sin(uTime*3.)); } if(rim<.01&&halo<.01) discard; vec2 uv=(vU*vec2(1.,-1.)*.82*.5+.5); vec2 cell=vec2(mod(vI.x,uGrid.x),floor(vI.x/uGrid.x)); float ic=texture2D(uAtlas,(cell+clamp(uv,.02,.98))/uGrid).r; vec3 paper=mix(vec3(.93,.91,.86),vec3(.16,.17,.19),uNight*.0); float sel=vI.z; vec3 base=mix(paper,vC.rgb,max(sel,step(.5,vI.w))); vec3 ink=mix(vC.rgb*.8,vec3(1.),max(sel,step(.5,vI.w))); float ang=atan(vU.x,vU.y)/6.2832+.5; ang=fract(ang+.5); float arc=vI.y>=0.?step(ang,vI.y):1.; vec3 ringc=mix(vec3(.72,.70,.66),vC.rgb,arc); vec3 c=mix(ringc,base,disc); c=mix(c,ink,ic*disc); if(vI.y<-1.5){ vec2 q=vU*vec2(1.,-1.); float wh=min(abs(length(q-vec2(-.34,.17))-.19),abs(length(q-vec2(.34,.17))-.19)); float fr=min(min(sgB(q,vec2(-.34,.17),vec2(-.04,.17)),sgB(q,vec2(-.04,.17),vec2(.16,-.15))),min(min(sgB(q,vec2(.16,-.15),vec2(-.16,-.15)),sgB(q,vec2(-.16,-.15),vec2(-.34,.17))),min(sgB(q,vec2(.16,-.15),vec2(.34,.17)),min(sgB(q,vec2(-.16,-.15),vec2(-.2,-.27)),sgB(q,vec2(.16,-.15),vec2(.2,-.3)))))); float bk=1.-smoothstep(.06-aa*.55,.06+aa*.55,min(wh,fr)); c=mix(vec3(.98,.97,.94),pow(vC.rgb,vec3(.4545)),disc); c=mix(c,vec3(1.),bk*disc*.95); } c*=vI.y<-1.5?mix(1.,.42,uNight)*mix(1.,1.2,sel):mix(.8,.5,uNight)*mix(1.,1.5,sel); gl_FragColor=vec4(c,max(rim,halo*.5)*vC.a); }` });
    const m = new THREE.Mesh(this.geo, this.mat); m.frustumCulled = false; m.renderOrder = 60; this.group.add(m);
    this.geoG.index = this.geo.index; this.geoG.setAttribute('position', this.geo.getAttribute('position')); for (const [k, n] of [['iPos', 4], ['iCol', 4], ['iInf', 4]] as const) { const b = new THREE.InstancedBufferAttribute(new Float32Array(MAX * n), n); b.setUsage(THREE.DynamicDrawUsage); this.geoG.setAttribute(k, b); }
    this.gPos = this.geoG.getAttribute('iPos') as THREE.InstancedBufferAttribute;
    this.gCol = this.geoG.getAttribute('iCol') as THREE.InstancedBufferAttribute;
    this.gInf = this.geoG.getAttribute('iInf') as THREE.InstancedBufferAttribute;
    this.matG = this.mat.clone(); this.matG.uniforms = this.mat.uniforms; this.matG.depthTest = true; this.matG.depthWrite = false;
    // A world-sized billboard, so a building in front hides the pin instead of the sprite floating over the skyline.
    this.matG.vertexShader = `attribute vec4 iPos,iCol,iInf; varying vec2 vU; varying vec4 vC,vI; void main(){ vU=position.xy; vC=iCol; vI=iInf; vec3 right=vec3(viewMatrix[0][0],viewMatrix[1][0],viewMatrix[2][0]); vec3 up=vec3(viewMatrix[0][1],viewMatrix[1][1],viewMatrix[2][1]); float s=4.2; vec3 w=iPos.xyz+right*position.x*s+up*(position.y+1.)*s; gl_Position=projectionMatrix*viewMatrix*vec4(w,1.); }`;
    document.body.append(this.wardLayer, this.wardKey);
    const mg = new THREE.Mesh(this.geoG, this.matG); mg.frustumCulled = false; mg.renderOrder = 58; this.group.add(mg); this.group.add(this.fills);
    const sg = new THREE.BufferGeometry(); for (const [k, n] of [['position', 3], ['col', 4]] as const) { const b = new THREE.BufferAttribute(new Float32Array(MAX * 2 * n), n); b.setUsage(THREE.DynamicDrawUsage); sg.setAttribute(k, b); }
    this.stemPos = sg.getAttribute('position') as THREE.BufferAttribute;
    this.stemCol = sg.getAttribute('col') as THREE.BufferAttribute;
    const lm = new THREE.ShaderMaterial({ transparent: true, depthWrite: false, vertexShader: 'attribute vec4 col; varying vec4 vC; void main(){ vC=col; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); gl_Position.z-=.0008*gl_Position.w; }', fragmentShader: 'precision highp float; varying vec4 vC; void main(){ gl_FragColor=vC; }' }); this.stem = new THREE.LineSegments(sg, lm); this.stem.frustumCulled = false; this.stem.renderOrder = 59; this.group.add(this.stem);
    const pg = new THREE.BufferGeometry(); this.paths = new THREE.LineSegments(pg, lm.clone()); this.paths.frustumCulled = false; this.paths.renderOrder = 42; this.group.add(this.paths);
    this.group.add(this.speed.mesh);
    const cg = new THREE.CylinderGeometry(1, 0.55, 1, 28, 1, true); cg.translate(0, 0.5, 0); this.beams = new THREE.InstancedMesh(cg, new THREE.ShaderMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, uniforms: { ...U }, vertexShader: COMMON_VERT + 'varying vec3 vP; varying vec3 vC; varying vec3 vW; void main(){ vP=position; vC=instanceColor; vec4 w=modelMatrix*instanceMatrix*vec4(position,1.); vW=w.xyz; gl_Position=projectionMatrix*viewMatrix*w; }', fragmentShader: COMMON_FRAG + 'varying vec3 vP; varying vec3 vC; varying vec3 vW; void main(){ float a=atan(vP.x,vP.z); float s=.55+.45*sin(a*3.+uTime*.35+vW.x*.01)*sin(a*5.-uTime*.22); float f=pow(clamp(1.-vP.y,0.,1.),1.7); gl_FragColor=vec4(vC*f*f*s*(.02+.2*uLamps),1.); }' }), 160); this.beams.frustumCulled = false; this.beams.renderOrder = 50; this.beams.setColorAt(0, new THREE.Color()); this.group.add(this.beams);
    live.onStatic.push(() => (this.dirty = true)); live.onEvents.push(() => (this.dirty = true)); setInterval(() => (this.dirty = true), 30000);
  }
  invalidate() { this.dirty = true; }
  /** The street a station stands beside, so its rack lines up with the kerb; east-west when no street is loaded there. */
  private streetAngle(x: number, z: number) { return this.en.city.streetAngle(x, z) ?? 0; }
  private cols = new Map<string, THREE.Color>(); private col(s: string) { let c = this.cols.get(s); if (!c) { if (this.cols.size >= 512) this.cols.clear(); this.cols.set(s, (c = new THREE.Color(s))); } return c; }
  isLive(ev: CityEvent, t: number) { if (ev.props.state === 'live') return true; if (!ev.start) return false; const end = ev.end && ev.end > ev.start ? ev.end : ev.start + (ev.kind === 'sports' ? 3 : 2.5) * 3600e3; return t > ev.start - 45 * 60e3 && t < end && end - ev.start < 26 * 3600e3; }
  private rebuild() {
    this.dirty = false; for (const mesh of [...this.fills.children] as THREE.Mesh[]) { mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose(); } this.fills.clear(); const t = this.time(), old = this.marks; this.marks = new Map(); this.activeVenues.clear(); this.venues.clear(); const P: number[] = [], C: number[] = [];
    // live road speeds: a glowing ribbon on the road, its flow dashes moving faster where traffic does
    const roads: RibbonPath[] = [];
    const road = (path: any, ratio: number) => { if (!Array.isArray(path) || path.length < 2) return; const pts: [number, number, number][] = []; for (let i = 0; i < path.length; i++) { const [la, lo] = path[i], x = toX(lo), z = toZ(la); if (i) { const [x0, , z0] = pts[pts.length - 1], n = Math.min(12, Math.floor(Math.hypot(x - x0, z - z0) / 60)); for (let k = 1; k <= n; k++) { const f = k / (n + 1), xx = x0 + (x - x0) * f, zz = z0 + (z - z0) * f; pts.push([xx, this.en.city.height(xx, zz) + 0.6, zz]); } } pts.push([x, this.en.city.height(x, z) + 0.6, z]); } roads.push({ pts, color: this.col(speedColor(ratio)), flow: 0.05 + Math.max(0, Math.min(1, ratio)) * 0.45, alpha: 0.88 }); };
    const line = (path: any, c: THREE.Color, a: number) => { if (!Array.isArray(path)) return; for (let i = 0; i + 1 < path.length; i++) { const [la, lo] = path[i], [lb, lp] = path[i + 1], x0 = toX(lo), z0 = toZ(la), x1 = toX(lp), z1 = toZ(lb), n = Math.min(12, Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 60))); for (let k = 0; k < n; k++) for (const f of [k / n, (k + 1) / n]) { const x = x0 + (x1 - x0) * f, z = z0 + (z1 - z0) * f; P.push(x, this.en.city.height(x, z) + 2.5, z); C.push(c.r, c.g, c.b, a); } } };
    const areas: { ring: [number, number][]; n: number; lid: string; id: string; place: string }[] = [];
    const fill = (ring: [number, number][], color: string, opacity: number, eventId: string, y: number) => {
      if (ring.length < 3) return; const shape = new THREE.Shape();
      ring.forEach(([lat, lon], i) => { const x = toX(lon), z = toZ(lat); if (i === 0) shape.moveTo(x, -z); else shape.lineTo(x, -z); });
      const g = new THREE.ShapeGeometry(shape); g.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
      mesh.position.y = y; mesh.renderOrder = 17; mesh.frustumCulled = false; mesh.userData.eventId = eventId; this.fills.add(mesh);
    };
    for (const e of this.live.entitiesOfKind('venue').values()) this.venues.set(String(e.props.venue), e);
    const spots = new Map<string, number>(); const bikes: Parameters<Docks['set']>[0] = [];
    const put = (id: string, lat: number, lon: number, l: Layer, o: Partial<Mark>) => { const x = toX(lon), z = toZ(lat), k = `${Math.round(x / 6)},${Math.round(z / 6)}`, lk = k + l.id; const n = spots.get(k) ?? 0; if (n && id !== this.selected && spots.has(lk)) return; spots.set(lk, 1); spots.set(k, n + 1); const y = Math.max(this.en.city.height(x, z), 0); this.marks.set(id, { id, x, y, z, lift: 1 + n * 0.9, size: 9.5, color: this.col(l.color), icon: ICON_INDEX[l.icon] ?? -1, layer: l, state: 0, fill: -1, n: 1, a: old.get(id)?.a ?? 0, sx: 0, sy: 0, ...o }); };
    for (const e of this.live.entities.values()) { if (MOVING.has(e.kind)) continue; const l = layerOfEntity(e); if (!l) continue; if (!l.on && e.id !== this.selected) continue; const p = e.props as any; if (e.kind === 'roadsegment') { road(p.path, +p.ratio || 0); continue; } const o: Partial<Mark> = { e }; if (e.kind === 'bikeshare') { const st = dockState(p); o.fill = -2; o.color = this.col(DOT_COLOURS[st]); o.size = 11; o.flat = true; o.far = 30; const x = toX(e.lon), z = toZ(e.lat); bikes.push({ x, z, y: Math.max(this.en.city.height(x, z), 0), angle: this.streetAngle(x, z), c: p }); } if (e.kind === 'station') { const c = this.col(/^#[0-9a-f]{6}$/i.test(p.color ?? '') ? p.color : '#3a3f45'); o.color = Math.min(c.r, c.g, c.b) > 0.6 ? this.col('#3a3f45') : c; o.size = p.lines?.length > 1 ? 9.5 : 8.5; } if (e.kind === 'venue') o.size = 8.5; if (e.kind === 'ev' || e.kind === 'art') o.size = 8; put(e.id, e.lat, e.lon, l, o); }
    this.beamList = [];
    for (const ev of this.live.events.values()) {
      if (!this.playback && ev.end && ev.end < t - 3600e3 && ev.basis === 'scheduled') continue; const l = layerOfEvent(ev); if (!l) continue; const live = this.isLive(ev, t), v = ev.props.venue ? this.venues.get(String(ev.props.venue)) : undefined, lat = ev.lat ?? v?.lat, lon = ev.lon ?? v?.lon;
      if (live && v) { const a = this.activeVenues.get(String(ev.props.venue)) ?? []; a.push(ev); this.activeVenues.set(String(ev.props.venue), a); if (l.on && ['sports', 'concert', 'theater', 'festival', 'fireworks'].includes(ev.kind) && a.length === 1) { const x = toX(v.lon), z = toZ(v.lat), cap = Number(v.props.capacity) || 1500; this.beamList.push({ x, z, y: this.en.city.height(x, z), c: this.col(ev.kind === 'sports' ? '#ffe2b0' : ev.kind === 'concert' ? '#e07ac0' : '#f0b070'), r: 22 + Math.sqrt(cap) * 0.55, h: 110 + Math.sqrt(cap) * 2.2 }); } }
      if (!l.on && ev.id !== this.selected) continue; const ring = (ev.props as any).rings; const ward = l.on && Array.isArray(ring) && ring.length > 2 && typeof ring[0]?.[0] === 'number'; if (ward) areas.push({ ring, n: Number((ev.props as any).count) || 0, lid: l.id, id: ev.id, place: ev.place || ev.title }); const pth = (ev.props as any).path ?? (ev.props as any).polygon; if (pth && l.id !== 'weatheralerts' && (ev.id === this.selected || (!['marine', 'fireworks', 'community', 'port-call'].includes(ev.kind) && (!ev.start || ev.start < t + 3 * 3600e3)))) line(pth, this.col(l.color), 0.75); if (lat == null || lon == null || ward) continue; if (['sports', 'concert', 'theater', 'film', 'museum', 'lecture', 'university', 'community', 'market', 'festival'].includes(ev.kind) && ev.start && (ev.start > t + 20 * 3600e3)) continue; put(ev.id, lat, lon, l, { ev, state: live || ev.severity >= 2 ? 1 : 0, size: live ? 11.5 : ev.severity >= 2 ? 11 : l.icon === 'dot' ? 6.5 : 9, far: ev.kind === 'elevator-outage' ? 1.5 : ev.kind === 'transit-alert' && ev.severity < 2 ? 2.4 : undefined });
    }
    const span = new Map<string, { lo: number; hi: number }>(); for (const a of areas) { const s = span.get(a.lid) ?? { lo: a.n, hi: a.n }; s.lo = Math.min(s.lo, a.n); s.hi = Math.max(s.hi, a.n); span.set(a.lid, s); }
    this.wardList = []; const seen = new Set<string>();
    areas.forEach((a, i) => { const s = span.get(a.lid)!; const u = s.hi === s.lo ? 0.62 : (a.n - s.lo) / (s.hi - s.lo); const color = wardShade(a.lid, u); fill(a.ring, color, 0.5, a.id, 16 + i * 0.02); line(a.ring, this.col(color), 0.95); let x = 0, z = 0; for (const [lat, lon] of a.ring) { x += toX(lon); z += toZ(lat); } this.wardList.push({ id: a.id, place: a.place, n: a.n, x: x / a.ring.length, z: z / a.ring.length, lid: a.lid, qx: -1e9, qy: -1e9, vis: true }); seen.add(a.id); });
    for (const [id, el] of this.wardEls) if (!seen.has(id)) { el.remove(); this.wardEls.delete(id); }
    for (const w of this.wardList) { let el = this.wardEls.get(w.id); if (!el) { el = h('button', { type: 'button', onclick: () => this.onWard(w.id) }); this.wardEls.set(w.id, el); this.wardLayer.append(el); } el.replaceChildren(h('b', {}, w.place), h('span', {}, w.n.toLocaleString())); el.style.color = wardShade(w.lid, 1); }
    const lids = [...span.keys()]; this.wardKey.replaceChildren(...lids.map((lid) => { const s = span.get(lid)!, [title, note] = WARD_KEY[lid] ?? [lid, 'by ward']; return h('div', {}, h('b', {}, title), h('em', {}, note), h('i', { style: `background:linear-gradient(90deg,${wardShade(lid, 0)},${wardShade(lid, 1)})` }), h('span', {}, `${s.lo.toLocaleString()} – ${s.hi.toLocaleString()}`)); })); this.wardKey.hidden = lids.length === 0;
    this.speed.set(roads); this.docks.set(bikes);
    this.paths.geometry.dispose(); const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); g.setAttribute('col', new THREE.Float32BufferAttribute(C, 4)); this.paths.geometry = g; this.paths.visible = P.length > 0;
    const M = new THREE.Matrix4(); this.beamList.slice(0, 160).forEach((b, i) => { M.makeScale(b.r, b.h, b.r).setPosition(b.x, b.y, b.z); this.beams.setMatrixAt(i, M); this.beams.setColorAt(i, b.c); }); this.beams.count = Math.min(160, this.beamList.length); this.beams.instanceMatrix.needsUpdate = true; if (this.beams.instanceColor) this.beams.instanceColor.needsUpdate = true;
    this.order = [...this.marks.values()].sort((a, b) => b.state - a.state);
  }
  update(dt: number) {
    if (this.dirty) this.rebuild();
    const bikesOn = layer('bikes')?.on ?? false;
    const mpp = this.en.mpp;
    this.docks.update(mpp, bikesOn);
    const dotW = this.docks.dotWeight(mpp);
    const fr = this.en.frustum, p = this.updVec, q = this.projVec, cam = this.en.rig.cam;
    const W = this.en.canvas.clientWidth, H = this.en.canvas.clientHeight;
    const uRes = this.mat.uniforms.uRes.value as THREE.Vector2;
    if (uRes.x !== W || uRes.y !== H) uRes.set(W, H);

    const fPosArr = this.fPos.array as Float32Array, fColArr = this.fCol.array as Float32Array, fInfArr = this.fInf.array as Float32Array;
    const gPosArr = this.gPos.array as Float32Array, gColArr = this.gCol.array as Float32Array, gInfArr = this.gInf.array as Float32Array;
    const spArr = this.stemPos.array as Float32Array, scArr = this.stemCol.array as Float32Array;

    let n = 0, ng = 0;
    this.shown.length = 0;
    const occ = this.occGrid; occ.reset();
    const order = this.order, orderLen = order.length;
    const blend = Math.min(1, dt * 8), halfW = W * 0.5, halfH = H * 0.5;
    const selId = this.selected, hovId = this.hover;

    for (let idx = 0; idx < orderLen; idx++) {
      const m = order[idx];
      const far = (m.far ?? m.layer.far) * (m.state ? 2.6 : 1);
      const bk = m.e?.kind === 'bikeshare';
      const isSel = m.id === selId, isHov = m.id === hovId;
      const want = isSel || mpp < far ? (bk && !isSel ? Math.max(dotW, isHov ? 0.85 : 0) : 1) : 0;
      const dockOnly = bk && want === 0 && mpp < far;
      if (!want && m.a <= 0.01 && !dockOnly) continue;
      p.set(m.x, m.y, m.z);
      if (!fr.containsPoint(p)) { m.a = want; continue; }

      const big = isSel || isHov;
      const size = m.size * (big ? 1.35 : 1) * (mpp > far * 0.6 ? 0.8 : 1);
      const lift = m.ground || m.flat ? 0 : (size * 1.1 + 5) * mpp * m.lift;
      p.y += lift;
      q.copy(p).project(cam);
      const sx = (q.x + 1) * halfW, sy = (1 - q.y) * halfH;

      let a = want;
      if (!dockOnly) {
        const invCell = 1 / (size * 1.9);
        const gx = Math.round(sx * invCell), gy = Math.round(sy * invCell);
        const prevIdx = occ.claim(gx, gy, idx, big);
        if (prevIdx >= 0 && !big) {
          a = 0;
          order[prevIdx].n++;
        } else {
          m.n = 1;
        }
      }
      m.a += (a - m.a) * blend;
      const slot = m.ground ? ng : n;
      if (dockOnly) { m.sx = sx; m.sy = sy; this.shown.push(m); }
      if (m.a < 0.02 || slot >= MAX || n + ng >= MAX) continue;

      const s4 = slot * 4;
      if (m.ground) {
        gPosArr[s4] = p.x; gPosArr[s4 + 1] = p.y; gPosArr[s4 + 2] = p.z; gPosArr[s4 + 3] = size;
        gColArr[s4] = m.color.r; gColArr[s4 + 1] = m.color.g; gColArr[s4 + 2] = m.color.b; gColArr[s4 + 3] = m.a;
        gInfArr[s4] = m.icon; gInfArr[s4 + 1] = m.fill; gInfArr[s4 + 2] = big ? 1 : 0; gInfArr[s4 + 3] = m.state;
      } else {
        fPosArr[s4] = p.x; fPosArr[s4 + 1] = p.y; fPosArr[s4 + 2] = p.z; fPosArr[s4 + 3] = size;
        fColArr[s4] = m.color.r; fColArr[s4 + 1] = m.color.g; fColArr[s4 + 2] = m.color.b; fColArr[s4 + 3] = m.a;
        fInfArr[s4] = m.icon; fInfArr[s4 + 1] = m.fill; fInfArr[s4 + 2] = big ? 1 : 0; fInfArr[s4 + 3] = m.state;
      }

      const s = n + ng, sp6 = s * 6, sc8 = s * 8;
      spArr[sp6] = m.x; spArr[sp6 + 1] = m.y; spArr[sp6 + 2] = m.z;
      spArr[sp6 + 3] = p.x; spArr[sp6 + 4] = p.y; spArr[sp6 + 5] = p.z;
      scArr[sc8] = m.color.r; scArr[sc8 + 1] = m.color.g; scArr[sc8 + 2] = m.color.b; scArr[sc8 + 3] = 0;
      scArr[sc8 + 4] = 0.9; scArr[sc8 + 5] = 0.88; scArr[sc8 + 6] = 0.84; scArr[sc8 + 7] = m.ground || m.flat ? 0 : m.a * 0.6;
      if (m.ground) ng++; else n++;
      m.sx = sx; m.sy = sy;
      if (m.a > 0.4 && !dockOnly) this.shown.push(m);
    }

    if (n > 0 || this.hadF) {
      this.geo.instanceCount = n;
      if (n > 0) {
        const count4 = n * 4;
        this.fPos.clearUpdateRanges(); this.fPos.addUpdateRange(0, count4); this.fPos.needsUpdate = true;
        this.fCol.clearUpdateRanges(); this.fCol.addUpdateRange(0, count4); this.fCol.needsUpdate = true;
        this.fInf.clearUpdateRanges(); this.fInf.addUpdateRange(0, count4); this.fInf.needsUpdate = true;
      }
      this.hadF = n > 0;
    }
    if (ng > 0 || this.hadG) {
      this.geoG.instanceCount = ng;
      if (ng > 0) {
        const count4 = ng * 4;
        this.gPos.clearUpdateRanges(); this.gPos.addUpdateRange(0, count4); this.gPos.needsUpdate = true;
        this.gCol.clearUpdateRanges(); this.gCol.addUpdateRange(0, count4); this.gCol.needsUpdate = true;
        this.gInf.clearUpdateRanges(); this.gInf.addUpdateRange(0, count4); this.gInf.needsUpdate = true;
      }
      this.hadG = ng > 0;
    }
    const ns = n + ng;
    if (ns > 0 || this.hadStem) {
      if (ns > 0) {
        this.stemPos.clearUpdateRanges(); this.stemPos.addUpdateRange(0, ns * 6); this.stemPos.needsUpdate = true;
        this.stemCol.clearUpdateRanges(); this.stemCol.addUpdateRange(0, ns * 8); this.stemCol.needsUpdate = true;
      }
      this.stem.geometry.setDrawRange(0, ns * 2);
      this.hadStem = ns > 0;
    }
    this.beams.visible = this.beams.count > 0;

    const wards = this.wardList;
    for (let i = 0; i < wards.length; i++) {
      const w = wards[i], el = this.wardEls.get(w.id);
      if (!el) continue;
      p.set(w.x, 24, w.z).project(cam);
      if (p.z > 1 || Math.abs(p.x) > 1.08 || Math.abs(p.y) > 1.08) {
        if (w.vis) { el.hidden = true; w.vis = false; }
        continue;
      }
      if (!w.vis) { el.hidden = false; w.vis = true; }
      const qx = Math.round(((p.x + 1) * halfW) * 10);
      const qy = Math.round(((1 - p.y) * halfH + (WARD_BUMP[w.lid] ?? 0)) * 10);
      if (qx !== w.qx || qy !== w.qy) {
        w.qx = qx; w.qy = qy;
        el.style.transform = `translate(${(qx * 0.1).toFixed(1)}px,${(qy * 0.1).toFixed(1)}px) translate(-50%,-50%)`;
      }
    }
  }
  /** The ward shaded under the cursor, if a ward layer is on. */
  pickFill(ray: THREE.Ray): string | null { this.raycaster.ray.copy(ray); const hit = this.raycaster.intersectObjects(this.fills.children, false)[0]; const id = hit?.object.userData.eventId; return typeof id === 'string' ? id : null; }
  pick(x: number, y: number): Mark | null {
    let b: Mark | null = null, bd2 = 1e18;
    const shown = this.shown;
    for (let i = 0; i < shown.length; i++) {
      const m = shown[i], dx = m.sx - x, dy = m.sy - y, d2 = dx * dx + dy * dy, r = m.size * 1.35;
      if (d2 < r * r && d2 < bd2) { bd2 = d2; b = m; }
    }
    return b;
  }
}
export const visibleLayers = () => LAYERS.filter((l) => l.on);
