import * as THREE from 'three';
import type { Engine } from '../engine/engine.ts';
import { h } from './dom.ts';

export interface Place { n: string; x: number; z: number; rank: number; cls: string; lo: number; hi: number; pad?: number }

interface CompiledPlace {
  p: Place;
  id: string;
  approxHalfW: number;
  pad: number;
}

interface ActiveLabel {
  el: HTMLDivElement;
  cp: CompiledPlace;
  qx: number;
  qy: number;
  keepGen: number;
  dead: number;
  inOn: boolean;
}

const GRID_COLS = 64;
const GRID_ROWS = 32;
const GRID_CELLS = GRID_COLS * GRID_ROWS;

/**
 * Preallocated flat typed-array 2D spatial grid for screen-space label AABB de-collision.
 * Eliminates O(N²) box checks and per-frame tuple/array allocations via generation-stamped cell linked lists.
 */
export class LabelSpatialGrid {
  private boxes: Float32Array;
  private boxStamp: Uint32Array;
  private readonly cellStamp = new Uint32Array(GRID_CELLS);
  private readonly cellHead = new Int32Array(GRID_CELLS);
  private nodeBox: Int32Array;
  private nodeNext: Int32Array;
  private boxCap: number;
  private nodeCap: number;
  private boxCount = 0;
  private nodeCount = 0;
  private gen = 1;
  private queryGen = 1;

  constructor(initialBoxes = 128) {
    this.boxCap = initialBoxes;
    this.nodeCap = initialBoxes * 8;
    this.boxes = new Float32Array(this.boxCap * 4);
    this.boxStamp = new Uint32Array(this.boxCap);
    this.nodeBox = new Int32Array(this.nodeCap);
    this.nodeNext = new Int32Array(this.nodeCap);
  }

  /** O(1) per-frame reset without zeroing cell arrays. */
  reset(): void {
    this.boxCount = 0;
    this.nodeCount = 0;
    const next = (this.gen + 1) >>> 0;
    if (next === 0) {
      this.cellStamp.fill(0);
      this.gen = 1;
    } else {
      this.gen = next;
    }
  }

  private growBoxes(): void {
    this.boxCap *= 2;
    const nb = new Float32Array(this.boxCap * 4);
    nb.set(this.boxes);
    this.boxes = nb;
    const ns = new Uint32Array(this.boxCap);
    ns.set(this.boxStamp);
    this.boxStamp = ns;
  }

  private growNodes(need: number): void {
    while (this.nodeCap < need) this.nodeCap *= 2;
    const nb = new Int32Array(this.nodeCap);
    nb.set(this.nodeBox);
    this.nodeBox = nb;
    const nn = new Int32Array(this.nodeCap);
    nn.set(this.nodeNext);
    this.nodeNext = nn;
  }

  /**
   * Test candidate AABB `[x0, y0, x1, y1]` against already accepted boxes in overlapping 64×64px cells.
   * Returns `true` and records the box if non-overlapping; returns `false` immediately on collision.
   */
  tryInsert(x0: number, y0: number, x1: number, y1: number): boolean {
    let cx0 = Math.floor(x0) >> 6, cx1 = Math.floor(x1) >> 6;
    let cy0 = Math.floor(y0) >> 6, cy1 = Math.floor(y1) >> 6;
    if (cx0 < 0) cx0 = 0; else if (cx0 >= GRID_COLS) cx0 = GRID_COLS - 1;
    if (cx1 < 0) cx1 = 0; else if (cx1 >= GRID_COLS) cx1 = GRID_COLS - 1;
    if (cy0 < 0) cy0 = 0; else if (cy0 >= GRID_ROWS) cy0 = GRID_ROWS - 1;
    if (cy1 < 0) cy1 = 0; else if (cy1 >= GRID_ROWS) cy1 = GRID_ROWS - 1;

    const g = this.gen, cs = this.cellStamp, ch = this.cellHead, nb = this.nodeBox, nn = this.nodeNext, boxes = this.boxes;

    if (cx0 === cx1 && cy0 === cy1) {
      const cell = (cy0 << 6) + cx0;
      if (cs[cell] === g) {
        let ptr = ch[cell];
        while (ptr >= 0) {
          const o = nb[ptr] << 2;
          if (x0 < boxes[o + 2] && x1 > boxes[o] && y0 < boxes[o + 3] && y1 > boxes[o + 1]) return false;
          ptr = nn[ptr];
        }
      }
      this.insertUnchecked(x0, y0, x1, y1, cx0, cy0, cx1, cy1);
      return true;
    }

    let qg = (this.queryGen + 1) >>> 0;
    if (qg === 0) {
      this.boxStamp.fill(0);
      qg = 1;
    }
    this.queryGen = qg;
    const bs = this.boxStamp;

    for (let cy = cy0; cy <= cy1; cy++) {
      const rowOff = cy << 6;
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = rowOff + cx;
        if (cs[cell] !== g) continue;
        let ptr = ch[cell];
        while (ptr >= 0) {
          const bi = nb[ptr];
          if (bs[bi] !== qg) {
            bs[bi] = qg;
            const o = bi << 2;
            if (x0 < boxes[o + 2] && x1 > boxes[o] && y0 < boxes[o + 3] && y1 > boxes[o + 1]) return false;
          }
          ptr = nn[ptr];
        }
      }
    }

    this.insertUnchecked(x0, y0, x1, y1, cx0, cy0, cx1, cy1);
    return true;
  }

  /** Unconditionally block an AABB (e.g. fixed HUD/panel exclusion rects). */
  block(x0: number, y0: number, x1: number, y1: number): void {
    let cx0 = Math.floor(x0) >> 6, cx1 = Math.floor(x1) >> 6;
    let cy0 = Math.floor(y0) >> 6, cy1 = Math.floor(y1) >> 6;
    if (cx0 < 0) cx0 = 0; else if (cx0 >= GRID_COLS) cx0 = GRID_COLS - 1;
    if (cx1 < 0) cx1 = 0; else if (cx1 >= GRID_COLS) cx1 = GRID_COLS - 1;
    if (cy0 < 0) cy0 = 0; else if (cy0 >= GRID_ROWS) cy0 = GRID_ROWS - 1;
    if (cy1 < 0) cy1 = 0; else if (cy1 >= GRID_ROWS) cy1 = GRID_ROWS - 1;
    this.insertUnchecked(x0, y0, x1, y1, cx0, cy0, cx1, cy1);
  }

  private insertUnchecked(x0: number, y0: number, x1: number, y1: number, cx0: number, cy0: number, cx1: number, cy1: number): void {
    if (this.boxCount >= this.boxCap) this.growBoxes();
    const bi = this.boxCount++, bo = bi * 4;
    this.boxes[bo] = x0; this.boxes[bo + 1] = y0; this.boxes[bo + 2] = x1; this.boxes[bo + 3] = y1;

    const cellsNeeded = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
    if (this.nodeCount + cellsNeeded > this.nodeCap) this.growNodes(this.nodeCount + cellsNeeded);

    const g = this.gen, cs = this.cellStamp, ch = this.cellHead, nb = this.nodeBox, nn = this.nodeNext;
    for (let cy = cy0; cy <= cy1; cy++) {
      const rowOff = cy * GRID_COLS;
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = rowOff + cx;
        const prevHead = cs[cell] === g ? ch[cell] : -1;
        const ni = this.nodeCount++;
        nb[ni] = bi;
        nn[ni] = prevHead;
        cs[cell] = g;
        ch[cell] = ni;
      }
    }
  }
}

/** Cartographic lettering: a small pool of DOM labels placed by priority with flat spatial-grid collision avoidance. */
export class Labels {
  el = h('div', { class: 'labels', 'aria-hidden': 'true' });
  private compiled: CompiledPlace[] = [];
  on = true;
  private lastOpacityOn = true;
  private tick = 0;
  private keepGen = 1;
  private cur = new Map<string, ActiveLabel>();
  private widths = new Map<string, number>();
  private grid = new LabelSpatialGrid(128);
  private projVec = new THREE.Vector3();
  private px = 0;
  private py = 0;
  private uiEls: (HTMLElement | null)[] | null = null;
  private uiRects = new Float32Array(12);
  private uiRectCount = 0;

  constructor(private en: Engine) {}

  set(list: Place[]) {
    const sorted = list.sort((a, b) => a.rank - b.rank);
    this.compiled = new Array<CompiledPlace>(sorted.length);
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i];
      this.compiled[i] = {
        p,
        id: p.n + p.cls + p.x,
        approxHalfW: p.n.length * 3.5 + 12,
        pad: p.pad ?? 0,
      };
    }
  }

  private project(cp: CompiledPlace, cam: THREE.PerspectiveCamera, camPos: THREE.Vector3, maxDist2: number, halfW: number, halfH: number): boolean {
    const p = cp.p, v = this.projVec;
    const y = Math.max(0, this.en.city.height(p.x, p.z)) + cp.pad;
    const dx = p.x - camPos.x, dy = y - camPos.y, dz = p.z - camPos.z;
    if (dx * dx + dy * dy + dz * dz > maxDist2) return false;
    v.set(p.x, y, p.z).project(cam);
    if (v.z > 1 || Math.abs(v.x) > 1.05 || Math.abs(v.y) > 1.05) return false;
    this.px = (v.x + 1) * halfW;
    this.py = (1 - v.y) * halfH;
    return true;
  }

  private sampleUiRects() {
    this.uiRectCount = 0;
    if (document.body.classList.contains('ambient')) return;
    if (!this.uiEls) {
      this.uiEls = [
        document.querySelector('.feedbox') as HTMLElement | null,
        document.querySelector('.panel') as HTMLElement | null,
        document.querySelector('.drawer') as HTMLElement | null,
      ];
    }
    for (let i = 0; i < 3; i++) {
      let e = this.uiEls[i];
      if (!e || !e.isConnected) {
        const sel = i === 0 ? '.feedbox' : i === 1 ? '.panel' : '.drawer';
        e = this.uiEls[i] = document.querySelector(sel) as HTMLElement | null;
      }
      if (e && !e.hidden) {
        const r = e.getBoundingClientRect(), o = this.uiRectCount * 4;
        this.uiRects[o] = r.left; this.uiRects[o + 1] = r.top; this.uiRects[o + 2] = r.right; this.uiRects[o + 3] = r.bottom;
        this.uiRectCount++;
      }
    }
  }

  update() {
    if (this.on !== this.lastOpacityOn) {
      this.lastOpacityOn = this.on;
      this.el.style.opacity = this.on ? '1' : '0';
    }
    if (!this.on) return;

    const nextTick = this.tick + 1;
    if (nextTick % 6 === 0) this.sampleUiRects();
    this.tick = nextTick;
    const place = nextTick % 6 === 0;

    const W = this.en.canvas.clientWidth, H = this.en.canvas.clientHeight;
    const halfW = W * 0.5, halfH = H * 0.5;
    const cam = this.en.rig.cam, camPos = cam.position, mpp = this.en.mpp;
    const maxDist = this.en.rig.pose.dist * 2.1, maxDist2 = maxDist * maxDist;

    if (place) {
      const kg = ++this.keepGen;
      const grid = this.grid;
      grid.reset();
      grid.block(0, 0, 330, 100);
      grid.block(W - 250, 0, W, 66);
      for (let i = 0; i < this.uiRectCount; i++) {
        const o = i * 4;
        grid.block(this.uiRects[o], this.uiRects[o + 1], this.uiRects[o + 2], this.uiRects[o + 3]);
      }

      let n = 0;
      const list = this.compiled, len = list.length;
      for (let i = 0; i < len; i++) {
        if (n > 44) break;
        const cp = list[i], p = cp.p;
        if (mpp < p.lo || mpp > p.hi) continue;
        if (!this.project(cp, cam, camPos, maxDist2, halfW, halfH)) continue;
        const sx = this.px, sy = this.py, id = cp.id;
        const cachedW = this.widths.get(id);
        const w = cachedW !== undefined ? cachedW * 0.5 + 12 : cp.approxHalfW;
        if (!grid.tryInsert(sx - w, sy - 11, sx + w, sy + 11)) continue;

        n++;
        let entry = this.cur.get(id);
        if (!entry) {
          const domEl = h('div', { class: 'lb ' + p.cls }, p.n);
          entry = { el: domEl, cp, qx: -1e9, qy: -1e9, keepGen: kg, dead: 0, inOn: false };
          this.cur.set(id, entry);
          this.el.append(domEl);
          if (this.widths.size >= 4096) this.widths.clear();
          this.widths.set(id, domEl.offsetWidth);
          const ref = entry;
          requestAnimationFrame(() => { ref.el.classList.add('in'); ref.inOn = true; });
        } else {
          entry.keepGen = kg;
          if (!entry.inOn) { entry.el.classList.add('in'); entry.inOn = true; }
        }
      }

      for (const [id, entry] of this.cur) {
        if (entry.keepGen !== kg) {
          if (entry.inOn) { entry.el.classList.remove('in'); entry.inOn = false; }
          if (!entry.dead) {
            entry.dead = 1;
            setTimeout(() => {
              entry.dead = 0;
              if (!entry.el.classList.contains('in')) {
                entry.el.remove();
                this.cur.delete(id);
              }
            }, 450);
          }
        }
      }
    }

    for (const entry of this.cur.values()) {
      if (this.project(entry.cp, cam, camPos, maxDist2, halfW, halfH)) {
        const qx = Math.round(this.px * 10), qy = Math.round(this.py * 10);
        if (qx !== entry.qx || qy !== entry.qy) {
          entry.qx = qx;
          entry.qy = qy;
          entry.el.style.transform = `translate(${(qx * 0.1).toFixed(1)}px,${(qy * 0.1).toFixed(1)}px) translate(-50%,-50%)`;
        }
      } else if (entry.inOn) {
        entry.el.classList.remove('in');
        entry.inOn = false;
      }
    }
  }
}
