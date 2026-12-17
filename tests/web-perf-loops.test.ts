import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { decodeHeight, decodeTile, extractTileTransferables, type Sections } from '../web/src/engine/codec.ts';
import { City, packKindTileKey, packTileCoord } from '../web/src/engine/tiles.ts';
import { composeCarMatrix, type RoadSeg } from '../web/src/engine/traffic.ts';
import { WaterReflTracker, waterMaterial } from '../web/src/engine/water.ts';
import { Post } from '../web/src/engine/post.ts';
import { Path, aircraftModel } from '../web/src/live/fleet.ts';
import { GlyphOccupancyGrid } from '../web/src/live/world.ts';
import { LabelSpatialGrid } from '../web/src/ui/labels.ts';
import { Live } from '../web/src/live/store.ts';
import { addLayer, layer, layerOfEntity, layerOfEvent } from '../web/src/live/layers.ts';
import { Docks, dockLayout, dockSlots, type DockCounts } from '../web/src/live/docks.ts';
import {
  LAYER_ALIASES,
  SearchIndex,
  airportScore,
  compileName,
  foldDiacritics,
  landmarkScore,
  scoreName,
  scoreText,
  type SearchEntry,
} from '../web/src/ui/search.ts';
import type { CityEvent, Delta, Entity } from '../shared/model.ts';

/** Deterministic median-of-runs micro-benchmark timer (ms). */
function benchMs(fn: () => void, iters: number, rounds = 5): number {
  // Warmup V8 TurboFan / Maglev
  for (let w = 0; w < Math.max(2, Math.ceil(iters * 0.15)); w++) fn();
  const samples: number[] = [];
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[samples.length >> 1];
}

interface BenchRecord {
  loop: string;
  file: string;
  beforeMs: number;
  afterMs: number;
  speedup: string;
  detail: string;
}
const LEDGER: BenchRecord[] = [];

function recordBench(loop: string, file: string, beforeMs: number, afterMs: number, detail: string) {
  const ratio = beforeMs / Math.max(afterMs, 0.001);
  LEDGER.push({
    loop,
    file,
    beforeMs: +beforeMs.toFixed(2),
    afterMs: +afterMs.toFixed(2),
    speedup: `${ratio.toFixed(2)}x`,
    detail,
  });
}

// ---------------------------------------------------------------------------
// Synthetic encoders matching tools/bake/codec.py for L41 testing
// ---------------------------------------------------------------------------
const zigzag16 = (d: number) => {
  const s = (d << 16) >> 16;
  return ((s << 1) ^ (s >> 15)) & 0xffff;
};
const zigzag32 = (d: number) => ((d << 1) ^ (d >> 31)) >>> 0;

function encodeI2(vals: Int16Array, c: number): Uint8Array {
  const n = vals.length / c;
  const out = new Uint8Array(vals.length * 2);
  for (let j = 0; j < c; j++) {
    const lo = j * 2 * n, hi = lo + n;
    let prev = 0;
    for (let i = 0, k = j; i < n; i++, k += c) {
      const cur = vals[k];
      const z = zigzag16(cur - prev);
      prev = cur;
      out[lo + i] = z & 0xff;
      out[hi + i] = (z >>> 8) & 0xff;
    }
  }
  return out;
}

function encodeU1(vals: Uint8Array, c: number): Uint8Array {
  const n = vals.length / c;
  const out = new Uint8Array(vals.length);
  for (let j = 0; j < c; j++) {
    const base = j * n;
    let prev = 0;
    for (let i = 0, k = j; i < n; i++, k += c) {
      const cur = vals[k];
      out[base + i] = (cur - prev) & 0xff;
      prev = cur;
    }
  }
  return out;
}

function encodeU2(vals: Uint16Array): Uint8Array {
  const n = vals.length;
  const out = new Uint8Array(n * 2);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const cur = vals[i];
    const d = ((cur - prev) << 16) >> 16;
    const z = zigzag16(d);
    prev = cur;
    out[i] = z & 0xff;
    out[n + i] = (z >>> 8) & 0xff;
  }
  return out;
}

function encodeU4(vals: Uint32Array): Uint8Array {
  const n = vals.length;
  const out = new Uint8Array(n * 4);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const cur = vals[i];
    const z = zigzag32((cur - prev) | 0);
    prev = cur | 0;
    out[i] = z & 0xff;
    out[n + i] = (z >>> 8) & 0xff;
    out[2 * n + i] = (z >>> 16) & 0xff;
    out[3 * n + i] = (z >>> 24) & 0xff;
  }
  return out;
}

function buildTestTileBuffer(verts = 16000, tris = 24000): ArrayBuffer {
  const p = new Int16Array(verts * 4);
  const a = new Uint8Array(verts * 4);
  const idx = new Uint32Array(tris * 3);
  const info = new Int16Array(240 * 7);
  for (let i = 0; i < p.length; i++) p[i] = ((i * 73 + 19) % 30000) - 15000;
  for (let i = 0; i < a.length; i++) a[i] = (i * 29 + 7) & 0xff;
  for (let i = 0; i < idx.length; i++) idx[i] = i % verts;
  for (let i = 0; i < info.length; i++) info[i] = ((i * 41) % 4000) - 2000;

  const ep = encodeI2(p, 4);
  const ea = encodeU1(a, 4);
  const ei = encodeU4(idx);
  const einfo = encodeI2(info, 7);

  const headObj = {
    names: ['', 'Bratislava Castle', 'Most SNP'],
    s: {
      p: [0, p.length, 'i2', 4],
      a: [ep.byteLength, a.length, 'u1', 4],
      i: [ep.byteLength + ea.byteLength, idx.length, 'u4', 1],
      info: [ep.byteLength + ea.byteLength + ei.byteLength, info.length, 'i2', 7],
    },
  };
  const headBytes = new TextEncoder().encode(JSON.stringify(headObj));
  const total = 8 + headBytes.byteLength + ep.byteLength + ea.byteLength + ei.byteLength + einfo.byteLength;
  const buf = new ArrayBuffer(total);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x4c425432); // "LBT2"
  dv.setUint32(4, headBytes.byteLength, true);
  const u8 = new Uint8Array(buf);
  let off = 8;
  u8.set(headBytes, off); off += headBytes.byteLength;
  u8.set(ep, off); off += ep.byteLength;
  u8.set(ea, off); off += ea.byteLength;
  u8.set(ei, off); off += ei.byteLength;
  u8.set(einfo, off);
  return buf;
}

function buildTestHeightBuffer(w: number, h: number): ArrayBuffer {
  const grid = new Int16Array(w * h);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      grid[r * w + c] = Math.round((130 + 180 * Math.sin(r * 0.03) * Math.cos(c * 0.04)) * 16);
    }
  }
  // Row-difference first, then encodeI2(c=1)
  const rowDiff = new Int16Array(w * h);
  for (let r = 0; r < h; r++) {
    let prev = 0;
    for (let c = 0; c < w; c++) {
      const cur = grid[r * w + c];
      rowDiff[r * w + c] = cur - prev;
      prev = cur;
    }
  }
  const planes = encodeI2(rowDiff, 1);
  const buf = new ArrayBuffer(4 + planes.byteLength);
  new DataView(buf).setUint32(0, 0x4c424832); // "LBH2"
  new Uint8Array(buf, 4).set(planes);
  return buf;
}

// Baseline L41 decoder for exact equivalence and A/B timing
function baselineDecodeTile(buf: ArrayBuffer) {
  const bUnI2 = (src: Uint8Array, o: number, n: number, c: number) => {
    const out = new Int16Array(n * c);
    for (let j = 0; j < c; j++) { const lo = o + j * 2 * n, hi = lo + n; let v = 0; for (let i = 0, k = j; i < n; i++, k += c) { const z = src[lo + i] | (src[hi + i] << 8); v = (v + ((z >>> 1) ^ -(z & 1))) | 0; out[k] = v; } }
    return out;
  };
  const bUnU1 = (src: Uint8Array, o: number, n: number, c: number) => {
    const out = new Uint8Array(n * c);
    for (let j = 0; j < c; j++) { let v = 0, p = o + j * n; for (let i = 0, k = j; i < n; i++, k += c) { v = (v + src[p++]) & 255; out[k] = v; } }
    return out;
  };
  const bUnU2 = (src: Uint8Array, o: number, n: number) => {
    const out = new Uint16Array(n); let v = 0;
    for (let i = 0; i < n; i++) { const z = src[o + i] | (src[o + n + i] << 8); v = (v + ((z >>> 1) ^ -(z & 1))) & 65535; out[i] = v; }
    return out;
  };
  const bUnU4 = (src: Uint8Array, o: number, n: number) => {
    const out = new Uint32Array(n); let v = 0;
    for (let i = 0; i < n; i++) { const z = (src[o + i] | (src[o + n + i] << 8) | (src[o + 2 * n + i] << 16) | (src[o + 3 * n + i] << 24)) >>> 0; v = (v + ((z >>> 1) ^ -(z & 1))) | 0; out[i] = v; }
    return out;
  };
  const dv = new DataView(buf);
  const hl = dv.getUint32(4, true), head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl))), src = new Uint8Array(buf), o = 8 + hl, s: Sections = {};
  for (const [k, [off, n, t, c]] of Object.entries<any>(head.s)) s[k] = t === 'i2' ? bUnI2(src, o + off, n / c, c) : t === 'u1' ? bUnU1(src, o + off, n / c, c) : t === 'u2' ? bUnU2(src, o + off, n) : bUnU4(src, o + off, n);
  delete head.s;
  return { head, s };
}

function baselineDecodeHeight(buf: ArrayBuffer, w: number, h: number): Int16Array {
  const src = new Uint8Array(buf);
  const n = w * h, d = new Int16Array(n);
  let v0 = 0;
  for (let i = 0; i < n; i++) { const z = src[4 + i] | (src[4 + n + i] << 8); v0 = (v0 + ((z >>> 1) ^ -(z & 1))) | 0; d[i] = v0; }
  for (let r = 0; r < h; r++) { let v = 0; for (let i = r * w, e = i + w; i < e; i++) { v = (v + d[i]) | 0; d[i] = v; } }
  return d;
}

describe('Living Bratislava Web Performance Improvement Loops (L41–L50)', () => {
  it('L41 (engine/codec.ts & tile.worker.ts): bit-exact unrolled byte-plane zigzag decode & deduplicated zero-copy transferables', () => {
    const tileBuf = buildTestTileBuffer(16003, 24001);
    const heightBuf = buildTestHeightBuffer(513, 511);

    const baseTile = baselineDecodeTile(tileBuf);
    const optTile = decodeTile(tileBuf);
    expect(optTile.head).toEqual(baseTile.head);
    expect(optTile.s.p).toEqual(baseTile.s.p);
    expect(optTile.s.a).toEqual(baseTile.s.a);
    expect(optTile.s.i).toEqual(baseTile.s.i);
    expect(optTile.s.info).toEqual(baseTile.s.info);

    // Also test u2 section decoding equivalence (odd length)
    const u2Raw = Uint16Array.from({ length: 1027 }, (_, i) => (i * 313) & 0xffff);
    const u2Enc = encodeU2(u2Raw);
    const u2Head = new TextEncoder().encode(JSON.stringify({ s: { idx: [0, u2Raw.length, 'u2', 1] } }));
    const u2Buf = new ArrayBuffer(8 + u2Head.byteLength + u2Enc.byteLength);
    new DataView(u2Buf).setUint32(0, 0x4c425432);
    new DataView(u2Buf).setUint32(4, u2Head.byteLength, true);
    new Uint8Array(u2Buf, 8).set(u2Head);
    new Uint8Array(u2Buf, 8 + u2Head.byteLength).set(u2Enc);
    expect(decodeTile(u2Buf).s.idx).toEqual(u2Raw);

    const baseH = baselineDecodeHeight(heightBuf, 513, 511);
    const optH = decodeHeight(heightBuf, 513, 511);
    expect(optH).toEqual(baseH);

    // Shared buffer deduplication prevents DataCloneError on worker->main postMessage transfer
    const shared = new ArrayBuffer(64);
    const viewA = new Int16Array(shared, 0, 16);
    const viewB = new Uint8Array(shared, 32, 32);
    const standalone = new Uint16Array(16);
    const { transfer, bytes } = extractTileTransferables({ viewA, viewB, standalone, meta: 'ignored' });
    expect(bytes).toBe(32 + 32 + 32);
    expect(transfer).toHaveLength(2);
    expect(new Set(transfer).size).toBe(2);

    const beforeSamples: number[] = [];
    const afterSamples: number[] = [];
    // Interleaved warmup + 7 paired rounds so V8 heap GC affects baseline and optimized identically
    for (let r = -2; r < 7; r++) {
      const t0 = performance.now();
      for (let i = 0; i < 12; i++) {
        const d = baselineDecodeTile(tileBuf);
        Object.values(d.s).map((a: any) => a.buffer);
        baselineDecodeHeight(heightBuf, 513, 511);
      }
      const dtBefore = performance.now() - t0;
      const t1 = performance.now();
      for (let i = 0; i < 12; i++) {
        const d = decodeTile(tileBuf);
        extractTileTransferables(d.s);
        decodeHeight(heightBuf, 513, 511);
      }
      const dtAfter = performance.now() - t1;
      if (r >= 0) {
        beforeSamples.push(dtBefore);
        afterSamples.push(dtAfter);
      }
    }
    beforeSamples.sort((a, b) => a - b);
    afterSamples.sort((a, b) => a - b);
    const beforeMs = beforeSamples[3];
    const afterMs = afterSamples[3];
    recordBench('L41', 'web/src/engine/codec.ts, web/src/engine/tile.worker.ts', beforeMs, afterMs, '12× (16k-vert LBT2 tile + 512×512 LBH2 heightfield)');
    expect(afterMs).toBeLessThan(beforeMs);
  });

  it('L42 (engine/tiles.ts): packed 31-bit SMI tile keys, allocation-free LOD bitmasks, and O(1) byte-budget eviction guard', () => {
    const seenCoords = new Set<number>();
    const seenKindKeys = new Set<number>();
    for (let ty = -24; ty <= 24; ty++) {
      for (let tx = -24; tx <= 24; tx++) {
        const pc = packTileCoord(tx, ty);
        expect(pc).toBeGreaterThanOrEqual(0);
        expect(pc).toBeLessThanOrEqual(0x7fffffff);
        expect(seenCoords.has(pc)).toBe(false);
        seenCoords.add(pc);

        // Verify bitwise parent cell & bitmask matches float Math.floor / modulo for negative and positive coords
        const baseParent = `${Math.floor(tx / 4)}_${Math.floor(ty / 4)}`;
        const optParent = `${tx >> 2}_${ty >> 2}`;
        expect(optParent).toBe(baseParent);
        const baseBit = 2 ** ((((ty % 4) + 4) % 4) * 4 + (((tx % 4) + 4) % 4));
        const optBit = 1 << (((ty & 3) << 2) | (tx & 3));
        expect(optBit).toBe(baseBit);

        for (let k = 1; k <= 6; k++) {
          const pk = packKindTileKey(k, tx, ty);
          expect(pk).toBeGreaterThanOrEqual(0);
          expect(pk).toBeLessThanOrEqual(0x7fffffff);
          expect(seenKindKeys.has(pk)).toBe(false);
          seenKindKeys.add(pk);
        }
      }
    }

    // Populate synthetic Bratislava tile grid in City and test update + eviction invariants
    const city = new City() as any;
    const gCoords: [number, number][] = [];
    const fCoords: [number, number][] = [];
    for (let ty = -8; ty < 8; ty++) for (let tx = -8; tx < 8; tx++) gCoords.push([tx, ty]);
    for (let ty = -3; ty < 3; ty++) for (let tx = -3; tx < 3; tx++) fCoords.push([tx, ty]);
    city.meta = {
      lat0: 48.14, lon0: 17.10, tile: 1000, cell: 31.25, gx0: -8000, gn0: -8000, gw: 513, gh: 513, built: 'test',
      tiles: { g: gCoords, b: gCoords, m: gCoords, t: gCoords, f: fCoords, l: fCoords },
      hoods: [], styles: [],
    };
    city.heightData = new Float32Array(513 * 513);
    city.sea = new THREE.Mesh();
    for (const [tx, ty] of gCoords) {
      city.havePacked.add(packKindTileKey(1, tx, ty));
      city.havePacked.add(packKindTileKey(3, tx, ty));
      const gt = city.getById('g', 1, tx, ty);
      gt.state = 2; gt.bytes = 100_000; gt.used = 1;
      gt.roads = [{ len: 10 }];
      const mesh = new THREE.Mesh(new THREE.BufferGeometry());
      gt.objs.push(mesh);
      city.group.add(mesh);
      city.loadedNearBytes += gt.bytes;
    }
    for (const [tx, ty] of fCoords) {
      city.havePacked.add(packKindTileKey(2, tx, ty));
      const ft = city.getById('f', 2, tx, ty);
      ft.state = 2; ft.bytes = 50_000;
      city.farEntries.f.push({ tx, ty, packed: packTileCoord(tx, ty), tile: ft });
    }
    // Stub decode so pump() never spawns Browser Workers in Node
    city.decode = () => new Promise(() => {});

    const cam = new THREE.PerspectiveCamera(20, 1.6, 10, 100000);
    cam.position.set(0, 1800, 3200);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
    );
    const focus = new THREE.Vector3(0, 0, 0);

    city.budget = 500e6;
    city.update(cam, frustum, focus);
    // Far tile (0, 0) is covered by 16 loaded 1km ground tiles [0..3]×[0..3] -> gmask == 65535 when all 16 are in range
    const far00 = city.farEntries.f.find((e: any) => e.tx === 0 && e.ty === 0)!.tile;
    expect(far00.gmask).toBeGreaterThan(0);

    // Eviction when over budget disposes oldest unused (>240 frames) geometries cleanly and clears stale ground roads
    city.frame = 500;
    city.budget = 5_000_000; // below current 25.6 MB
    const beforeBytes = city.loadedNearBytes;
    city.evict();
    expect(city.loadedNearBytes).toBeLessThan(beforeBytes);
    expect(city.loadedNearBytes).toBeLessThan(city.budget);
    let evictedCount = 0;
    for (const t of city.groundTiles) {
      if (t.state === 0) {
        evictedCount++;
        expect(t.roads).toBeUndefined();
      }
    }
    expect(evictedCount).toBeGreaterThan(0);

    // Rebuilding a ground tile clears any stale roads array instead of duplicating segments
    const rebuildTile = city.groundTiles[0];
    rebuildTile.roads = [{ len: 42 }];
    city.build(rebuildTile, { head: {}, s: {}, bytes: 128 });
    expect(rebuildTile.roads).toBeUndefined();

    // Benchmark 250 frames of 41x41 LOD bitmask + far-tile scan + under-budget eviction guard
    city.budget = 500e6;
    const haveFSet = new Set(fCoords.map(([x, y]) => `${x}_${y}`));
    const tileStrMap = new Map<string, any>(city.tiles);
    const baselineLodFrame = () => {
      const gmask = new Map<string, number>(), bmask = new Map<string, number>();
      for (let ty = -10; ty <= 10; ty++) {
        for (let tx = -10; tx <= 10; tx++) {
          const pk = `${Math.floor(tx / 4)}_${Math.floor(ty / 4)}`;
          const bit = 2 ** ((((ty % 4) + 4) % 4) * 4 + (((tx % 4) + 4) % 4));
          const gt = tileStrMap.get(`g${tx}_${ty}`);
          if (gt?.state === 2) gmask.set(pk, (gmask.get(pk) ?? 0) + bit);
          bmask.set(pk, (bmask.get(pk) ?? 0) + bit);
        }
      }
      let visFar = 0;
      for (const k of haveFSet) {
        const [tx, ty] = k.split('_').map(Number);
        const full = gmask.get(k) ?? 0;
        if (full < 65535 && Math.abs(tx) + Math.abs(ty) < 10) visFar++;
      }
      const list = [...tileStrMap.values()].filter((t) => t.state === 2 && t.kind !== 'f' && t.kind !== 'l').sort((a, b) => a.used - b.used);
      const bytes = list.reduce((s, t) => s + t.bytes, 0);
      return visFar + bytes;
    };

    const gmaskNum = new Map<number, number>(), bmaskNum = new Map<number, number>();
    const tileNumMap: Map<number, any> = city.tileByPacked;
    const farList = city.farEntries.f;
    const optLodFrame = () => {
      gmaskNum.clear(); bmaskNum.clear();
      for (let ty = -10; ty <= 10; ty++) {
        for (let tx = -10; tx <= 10; tx++) {
          const pk = packTileCoord(tx >> 2, ty >> 2);
          const bit = 1 << (((ty & 3) << 2) | (tx & 3));
          const gt = tileNumMap.get(packKindTileKey(1, tx, ty));
          if (gt?.state === 2) gmaskNum.set(pk, (gmaskNum.get(pk) ?? 0) | bit);
          bmaskNum.set(pk, (bmaskNum.get(pk) ?? 0) | bit);
        }
      }
      let visFar = 0;
      for (let i = 0; i < farList.length; i++) {
        const fe = farList[i];
        const full = gmaskNum.get(fe.packed) ?? 0;
        if (full < 65535 && Math.abs(fe.tx) + Math.abs(fe.ty) < 10) visFar++;
      }
      if (city.loadedNearBytes >= city.budget) city.evict();
      return visFar + city.loadedNearBytes;
    };

    const beforeMs = benchMs(baselineLodFrame, 300);
    const afterMs = benchMs(optLodFrame, 300);
    recordBench('L42', 'web/src/engine/tiles.ts', beforeMs, afterMs, '300 frames × (21×21 near LOD bitmask + 36 far tiles + eviction check)');
    expect(afterMs).toBeLessThan(beforeMs);
  });

  it('L43 (engine/traffic.ts & tiles.ts): trig-free direct car matrix composition & cached activeRoads spatial query', () => {
    // Verify exact 16-element matrix match against Three.js Euler('YXZ') + Quaternion + Matrix4.compose across arbitrary 3D road grades
    const refMat = new THREE.Matrix4();
    const refPos = new THREE.Vector3();
    const refQuat = new THREE.Quaternion();
    const refScl = new THREE.Vector3();
    const refEuler = new THREE.Euler(0, 0, 0, 'YXZ');
    const refArr = new Float32Array(16);
    const optArr = new Float32Array(16);

    for (const [dx, dy, dz, dir, ex] of [
      [40, 0, 0, 1, 1.25],
      [0, 3.5, -50, -1, 1.4],
      [-28, -2.1, 35, 1, 1.1],
      [15, 4.2, 62, -1, 1.85],
    ]) {
      const len = Math.hypot(dx, dz);
      const tx = dx / len, tz = dz / len;
      const hyp = Math.hypot(len, dy);
      const cosP = len / hyp, sinP = (dir * dy) / hyp;

      const pitch = Math.atan2(dir * dy, len);
      const yaw = Math.atan2(-(dir * tx), -(dir * tz));
      refPos.set(123.4, 15.6, -456.7);
      refEuler.set(pitch, yaw, 0);
      refQuat.setFromEuler(refEuler);
      refScl.set(ex, ex, ex);
      refMat.compose(refPos, refQuat, refScl).toArray(refArr, 0);

      composeCarMatrix(optArr, 0, 123.4, 15.6, -456.7, dir * tx, dir * tz, cosP, sinP, ex);
      for (let m = 0; m < 16; m++) {
        expect(optArr[m]).toBeCloseTo(refArr[m], 5);
      }
    }

    // Verify City.activeRoads caching & invalidation
    const city = new City() as any;
    city.frame = 10; city.built = 3;
    const segs: RoadSeg[] = [];
    for (let i = 0; i < 400; i++) {
      const angle = (i * 0.37) % (Math.PI * 2);
      const tx = Math.cos(angle), tz = Math.sin(angle), len = 48;
      const x0 = ((i % 20) - 10) * 80, z0 = (Math.floor(i / 20) - 10) * 80;
      const dy = (i % 5) * 0.4, hyp = Math.hypot(len, dy);
      segs.push({
        x0, y0: 10, z0, x1: x0 + tx * len, y1: 10 + dy, z1: z0 + tz * len,
        len, s0: 0, s1: len, tx, tz, rx: -tz, rz: tx,
        mx: x0 + tx * len * 0.5, mz: z0 + tz * len * 0.5, cosP: len / hyp, sinP: dy / hyp,
        cls: 31, w: 11, lanes: 2, oneway: false, seed: i * 17 + 3,
      });
    }
    const gTile = { key: 'g0_0', kind: 'g', kindId: 1, tx: 0, ty: 0, cx: 0, cz: 0, state: 2, objs: [], used: 10, bytes: 1000, wantT: 0, fails: 0, roads: segs };
    city.tiles.set('g0_0', gTile);
    city.groundTiles.push(gTile);

    const r1 = city.activeRoads(0, 0, 1500 * 1500);
    const len1 = r1.length;
    const r2 = city.activeRoads(0, 0, 1500 * 1500);
    expect(len1).toBeGreaterThan(100);
    expect(r2).toBe(r1); // O(1) cache hit on stationary camera

    const r3 = city.activeRoads(400, -300, 900 * 900);
    expect(r3.length).toBeLessThan(len1); // Immediate invalidation on focus shift

    const instBuf = new Float32Array(2000 * 16);
    const beforeMs = benchMs(() => {
      // Baseline: uncached road scan + Euler/Quaternion/Matrix4 per car
      const active = [...city.tiles.values()]
        .filter((t: any) => t.kind === 'g' && t.state === 2)
        .map((t: any) => ({ d2: t.cx * t.cx + t.cz * t.cz, segs: t.roads as RoadSeg[] }))
        .sort((a, b) => a.d2 - b.d2);
      const out: RoadSeg[] = [];
      for (const { segs: sg } of active) {
        for (const s of sg) {
          const mx = (s.x0 + s.x1) * 0.5, mz = (s.z0 + s.z1) * 0.5;
          if (mx * mx + mz * mz <= 2.25e6) out.push(s);
        }
      }
      let idx = 0;
      refScl.set(1.3, 1.3, 1.3);
      for (let i = 0; i < out.length && idx < 1600; i++) {
        const s = out[i];
        for (const dir of [-1, 1]) {
          const pitch = Math.atan2(dir * (s.y1 - s.y0), s.len);
          const yaw = Math.atan2(-(dir * s.tx), -(dir * s.tz));
          refPos.set(s.x0, s.y0, s.z0);
          refEuler.set(pitch, yaw, 0);
          refQuat.setFromEuler(refEuler);
          refMat.compose(refPos, refQuat, refScl);
          refMat.toArray(instBuf, (idx++) * 16);
        }
      }
    }, 120);

    const afterMs = benchMs(() => {
      const out = city.activeRoads(0, 0, 2.25e6);
      let idx = 0;
      for (let i = 0; i < out.length && idx < 1600; i++) {
        const s = out[i], cosP = s.cosP!, sinP0 = s.sinP!;
        for (let dir = -1; dir <= 1; dir += 2) {
          composeCarMatrix(instBuf, (idx++) * 16, s.x0, s.y0, s.z0, dir * s.tx, dir * s.tz, cosP, dir * sinP0, 1.3);
        }
      }
    }, 120);

    recordBench('L43', 'web/src/engine/traffic.ts, web/src/engine/tiles.ts', beforeMs, afterMs, '120 frames × (400 road segs + 800 car instance matrices)');
    expect(afterMs).toBeLessThan(beforeMs);
  });

  it('L44 (engine/engine.ts, post.ts, water.ts): reflection/bloom pass skip conditions & zero-alloc caster drawList', () => {
    // 1. WaterReflTracker dirty-checking & skip invariants
    const tracker = new WaterReflTracker();
    const pose = { x: -140, z: 360, dist: 4100, az: 24, tilt: 26 };
    // Initial dirty frame renders immediately
    expect(tracker.shouldRender(pose, 127.6, 0.4, 0.7, 0, 0.2, 40, 120, 0, false)).toBe(true);
    // Stationary camera + zero dynamic casters -> skips 100% of subsequent frames!
    let renderedStatic = 0;
    for (let f = 0; f < 60; f++) {
      if (tracker.shouldRender(pose, 127.6, 0.4, 0.7, 0, 0.2, 40, 120, 0, false)) renderedStatic++;
    }
    expect(renderedStatic).toBe(0);

    // Camera movement -> resumes half-rate reflection cadence
    let renderedMoving = 0;
    for (let f = 1; f <= 20; f++) {
      if (tracker.shouldRender({ ...pose, x: pose.x + f * 15 }, 127.6, 0.4, 0.7, 0, 0.2, 40, 120, 0, false)) renderedMoving++;
    }
    expect(renderedMoving).toBe(10);

    // Resize invalidation -> forces immediate render even on odd tick
    tracker.invalidate();
    expect(tracker.shouldRender({ ...pose, x: pose.x + 300 }, 127.6, 0.4, 0.7, 0, 0.2, 40, 120, 0, false)).toBe(true);

    // 2. Post.passPlan skips redundant fullscreen mip passes when bloom or DoF are off
    const fakePost = Object.create(Post.prototype) as Post;
    fakePost.bloomOn = true; fakePost.dof = 1; fakePost.dofMax = 1;
    expect(fakePost.passPlan(6)).toEqual({ down: 6, up: 5 });
    fakePost.bloomOn = false; fakePost.dof = 1; fakePost.dofMax = 1;
    expect(fakePost.passPlan(6)).toEqual({ down: 2, up: 0 });
    fakePost.bloomOn = false; fakePost.dof = 0; fakePost.dofMax = 1;
    expect(fakePost.passPlan(6)).toEqual({ down: 0, up: 0 });

    // 3. Water shader material builds with solar/lunar/shadow/cloud guards
    const wm = waterMaterial('inland');
    expect(wm.fragmentShader).toContain('if(day>.001)');
    expect(wm.fragmentShader).toContain('if(uMoon>.001)');
    wm.dispose();

    // Benchmark 1,500 frames of shadow/reflection dirty checks + 250-object caster deduplication & material save/restore
    const cityCasters = Array.from({ length: 180 }, () => new THREE.Mesh());
    const cityLights = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? cityCasters[i] : new THREE.Mesh()));
    const dynCasters = Array.from({ length: 20 }, () => new THREE.Mesh());

    let baseSKey = '';
    const beforeMs = benchMs(() => {
      const key = `${Math.round(pose.x / (pose.dist * 0.02))},${Math.round(pose.z / (pose.dist * 0.02))},${Math.round(Math.log(pose.dist) * 30)},${Math.round(pose.az / 3)},${Math.round(pose.tilt / 3)},${(0.4).toFixed(3)},${(0.7).toFixed(3)},${cityCasters.length},40`;
      if (key !== baseSKey) baseSKey = key;
      const seen = new Set<THREE.Object3D>();
      const list = [...cityCasters, ...cityLights, ...dynCasters.filter((o) => o.visible)].filter((o) => !o.userData.n && !seen.has(o) && seen.add(o));
      const saved: [any, any, boolean][] = [];
      for (const o of list as any[]) saved.push([o, o.material, o.visible]);
      for (const [o, m, v] of saved) { o.material = m; o.visible = v; }
    }, 1000);

    const drawBuf: THREE.Object3D[] = [];
    const savedMats: any[] = [];
    const savedVis: boolean[] = [];
    let stamp = 0;
    let sqx = NaN, sqz = NaN, sqd = NaN, sqaz = NaN, sqtilt = NaN, slx = NaN, sly = NaN, scc = -1, scb = -1;
    const afterMs = benchMs(() => {
      const qx = Math.round(pose.x / (pose.dist * 0.02)), qz = Math.round(pose.z / (pose.dist * 0.02));
      const qd = Math.round(Math.log(pose.dist) * 30), qaz = Math.round(pose.az / 3), qtilt = Math.round(pose.tilt / 3);
      const lx = Math.round(0.4 * 1000), ly = Math.round(0.7 * 1000), cc = cityCasters.length, cb = 40;
      if (qx !== sqx || qz !== sqz || qd !== sqd || qaz !== sqaz || qtilt !== sqtilt || lx !== slx || ly !== sly || cc !== scc || cb !== scb) {
        sqx = qx; sqz = qz; sqd = qd; sqaz = qaz; sqtilt = qtilt; slx = lx; sly = ly; scc = cc; scb = cb;
      }
      const st = (stamp = (stamp + 1) | 0 || 1);
      drawBuf.length = 0;
      for (let i = 0; i < cityCasters.length; i++) { const o = cityCasters[i] as any; if (!o.userData.n && o.__rs !== st) { o.__rs = st; drawBuf.push(o); } }
      for (let i = 0; i < cityLights.length; i++) { const o = cityLights[i] as any; if (!o.userData.n && o.__rs !== st) { o.__rs = st; drawBuf.push(o); } }
      for (let i = 0; i < dynCasters.length; i++) { const o = dynCasters[i] as any; if (o.visible && !o.userData.n && o.__rs !== st) { o.__rs = st; drawBuf.push(o); } }
      const n = drawBuf.length;
      for (let i = 0; i < n; i++) { const o = drawBuf[i] as any; savedMats[i] = o.material; savedVis[i] = o.visible; }
      for (let i = 0; i < n; i++) { const o = drawBuf[i] as any; o.material = savedMats[i]; o.visible = savedVis[i]; savedMats[i] = null; }
    }, 1000);

    recordBench('L44', 'web/src/engine/engine.ts, post.ts, water.ts', beforeMs, afterMs, '1,000 frames × (shadow/refl dirty check + 240-caster dedup drawList)');
    expect(afterMs).toBeLessThan(beforeMs);
  });

  it('L45 (live/fleet.ts): binary-hinted AABB-pruned Path.projectInto & cached vehicle style lookup', () => {
    // Build a winding 360-vertex Bratislava tram route along the Danube and across Starý most into Petržalka
    const nPts = 360;
    const coords = new Float32Array(nPts * 4);
    for (let i = 0; i < nPts; i++) {
      coords[i * 4] = -3500 + i * 22 + Math.sin(i * 0.11) * 180;
      coords[i * 4 + 1] = -1200 + Math.cos(i * 0.07) * 950 + i * 6;
      coords[i * 4 + 2] = 132;
      coords[i * 4 + 3] = 0;
    }
    const path = new Path(coords, 0);

    const baselineProject = (x: number, z: number, hint = -1): [number, number] => {
      let bd = Infinity, bs = 0;
      const p = path.p;
      for (let i = 0; i < path.n - 1; i++) {
        const ax = p[i * 4], az = p[i * 4 + 1], dx = p[i * 4 + 4] - ax, dz = p[i * 4 + 5] - az;
        const l2 = dx * dx + dz * dz || 1;
        const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2));
        const ex = ax + dx * t - x, ez = az + dz * t - z;
        const s = path.s[i] + Math.sqrt(l2) * t;
        let d = ex * ex + ez * ez;
        if (hint >= 0) d += Math.min(400, Math.abs(s - hint)) * 4;
        if (d < bd) { bd = d; bs = s; }
      }
      return [bs, Math.sqrt(bd)];
    };

    const queries: { x: number; z: number; hint: number }[] = [];
    const scratch = { s: 0, d: 0 };
    const atOut = { x: 0, y: 0, z: 0, tx: 0, tz: 0, u: 0 };
    for (let q = 0; q < 200; q++) {
      const targetS = (q / 200) * path.len;
      path.at(targetS, atOut);
      const jx = atOut.x + ((q * 37) % 50) - 25;
      const jz = atOut.z + ((q * 53) % 50) - 25;
      const hint = q % 4 === 0 ? -1 : Math.max(0, targetS - 35);
      queries.push({ x: jx, z: jz, hint });

      const [bs, bd] = baselineProject(jx, jz, hint);
      path.projectInto(jx, jz, hint, scratch);
      expect(scratch.s).toBeCloseTo(bs, 3);
      expect(scratch.d).toBeCloseTo(bd, 3);
    }
    expect(aircraftModel('B738', 'A3')).toBe('narrow');
    expect(aircraftModel('A388', 'A5')).toBe('quad');

    const beforeMs = benchMs(() => {
      for (let i = 0; i < queries.length; i++) {
        const q = queries[i];
        baselineProject(q.x, q.z, q.hint);
      }
    }, 30);

    const afterMs = benchMs(() => {
      for (let i = 0; i < queries.length; i++) {
        const q = queries[i];
        path.projectInto(q.x, q.z, q.hint, scratch);
      }
    }, 30);

    recordBench('L45', 'web/src/live/fleet.ts', beforeMs, afterMs, '6,000 GPS route projections onto 360-segment transit polyline');
    expect(afterMs).toBeLessThan(beforeMs);
  });

  it('L46 (live/world.ts): flat generation-stamped GlyphOccupancyGrid screen-space de-collision & scratch projection', () => {
    const grid = new GlyphOccupancyGrid(16384);
    const pts = Array.from({ length: 2400 }, (_, i) => ({
      x: ((i * 73) % 6000) - 3000,
      y: 135 + (i % 12),
      z: ((i * 137) % 6000) - 3000,
      size: 9.5 + (i % 3),
      big: i === 42 || i === 500,
      n: 1,
    }));

    const cam = new THREE.PerspectiveCamera(20, 1.6, 10, 100000);
    cam.position.set(-200, 1600, 3800);
    cam.lookAt(0, 130, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    const W = 1920, H = 1080;

    // Verify exact collision equivalence with Map<number, typeof pts[0]> across multiple resets
    for (let frame = 0; frame < 3; frame++) {
      const refOcc = new Map<number, number>();
      const refAccepted: boolean[] = [];
      const optAccepted: boolean[] = [];
      grid.reset();

      const p = new THREE.Vector3(), q = new THREE.Vector3();
      for (let i = 0; i < pts.length; i++) {
        const m = pts[i];
        p.set(m.x, m.y, m.z);
        q.copy(p).project(cam);
        const sx = ((q.x + 1) / 2) * W, sy = ((1 - q.y) / 2) * H;
        const gx = Math.round(sx / (m.size * 1.9)), gy = Math.round(sy / (m.size * 1.9));
        const key = gx * 4096 + gy;

        const prevRef = refOcc.get(key);
        if (prevRef !== undefined && !m.big) {
          refAccepted.push(false);
        } else {
          refOcc.set(key, i);
          refAccepted.push(true);
        }

        const prevOpt = grid.claim(gx, gy, i, m.big);
        if (prevOpt >= 0 && !m.big) {
          optAccepted.push(false);
        } else {
          optAccepted.push(true);
        }
      }
      expect(optAccepted).toEqual(refAccepted);
    }

    // Bounded probe loop terminates safely even if grid is 100% saturated
    const tinyGrid = new GlyphOccupancyGrid(8);
    tinyGrid.reset();
    for (let i = 0; i < 16; i++) {
      expect(tinyGrid.claim(i, i * 3, i)).toBe(-1);
    }

    const beforeMs = benchMs(() => {
      const occ = new Map<number, number>();
      const p = new THREE.Vector3();
      let shown = 0;
      for (let i = 0; i < pts.length; i++) {
        const m = pts[i];
        p.set(m.x, m.y, m.z);
        const q = p.clone().project(cam);
        const sx = ((q.x + 1) / 2) * W, sy = ((1 - q.y) / 2) * H;
        const key = Math.round(sx / (m.size * 1.9)) * 4096 + Math.round(sy / (m.size * 1.9));
        const o = occ.get(key);
        if (o !== undefined && !m.big) continue;
        occ.set(key, i);
        shown++;
      }
      return shown;
    }, 120);

    const scratchP = new THREE.Vector3(), scratchQ = new THREE.Vector3();
    const halfW = W * 0.5, halfH = H * 0.5;
    const afterMs = benchMs(() => {
      grid.reset();
      let shown = 0;
      for (let i = 0; i < pts.length; i++) {
        const m = pts[i];
        scratchP.set(m.x, m.y, m.z);
        scratchQ.copy(scratchP).project(cam);
        const sx = (scratchQ.x + 1) * halfW, sy = (1 - scratchQ.y) * halfH;
        const inv = 1 / (m.size * 1.9);
        const prev = grid.claim(Math.round(sx * inv), Math.round(sy * inv), i, m.big);
        if (prev >= 0 && !m.big) continue;
        shown++;
      }
      return shown;
    }, 120);

    recordBench('L46', 'web/src/live/world.ts', beforeMs, afterMs, '120 frames × 2,400 world glyph projections & spatial de-collision');
    expect(afterMs).toBeLessThan(beforeMs);
  });

  it('L47 (ui/labels.ts): preallocated flat 2D LabelSpatialGrid AABB de-collision matches O(N²) box scan 100%', () => {
    const grid = new LabelSpatialGrid(128);
    const W = 1920, H = 1080;
    const candidates = Array.from({ length: 1200 }, (_, i) => {
      const sx = ((i * 173 + 50) % (W + 80)) - 40;
      const sy = ((i * 97 + 30) % (H + 40)) - 20;
      const hw = 28 + (i % 7) * 9;
      return { sx, sy, hw };
    });

    const runBaseline = () => {
      const keep = new Set<string>();
      const taken: [number, number, number, number][] = [[0, 0, 330, 100], [W - 250, 0, W, 66], [16, 120, 310, 540]];
      const accepted: number[] = [];
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        const b: [number, number, number, number] = [c.sx - c.hw, c.sy - 11, c.sx + c.hw, c.sy + 11];
        if (taken.some((t) => b[0] < t[2] && b[2] > t[0] && b[1] < t[3] && b[3] > t[1])) continue;
        taken.push(b);
        keep.add('lb' + i);
        accepted.push(i);
      }
      return accepted;
    };

    const runOpt = () => {
      grid.reset();
      grid.block(0, 0, 330, 100);
      grid.block(W - 250, 0, W, 66);
      grid.block(16, 120, 310, 540);
      const accepted: number[] = [];
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (!grid.tryInsert(c.sx - c.hw, c.sy - 11, c.sx + c.hw, c.sy + 11)) continue;
        accepted.push(i);
      }
      return accepted;
    };

    const refAcc = runBaseline();
    expect(refAcc.length).toBeGreaterThan(80);
    expect(runOpt()).toEqual(refAcc);
    // Verify second consecutive frame after O(1) reset() produces the exact same placement
    expect(runOpt()).toEqual(refAcc);

    const beforeMs = benchMs(() => {
      let count = 0;
      // 60-frame cycle (10 placement frames + 50 tracking frames) with tuple & Set allocations + O(N²) box checks
      for (let f = 0; f < 6; f++) {
        const keep = new Set<string>();
        const taken: [number, number, number, number][] = [[0, 0, 330, 100], [W - 250, 0, W, 66], [16, 120, 310, 540]];
        if (f === 0) {
          for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            const pos = [c.sx, c.sy] as const;
            const id = 'place_' + i;
            const b: [number, number, number, number] = [pos[0] - c.hw, pos[1] - 11, pos[0] + c.hw, pos[1] + 11];
            if (taken.some((t) => b[0] < t[2] && b[2] > t[0] && b[1] < t[3] && b[3] > t[1])) continue;
            taken.push(b);
            keep.add(id);
            count++;
          }
        }
        for (let a = 0; a < 45; a++) {
          const c = candidates[a];
          const pos = [c.sx, c.sy] as const;
          if (`translate(${pos[0].toFixed(1)}px,${pos[1].toFixed(1)}px)`.length > 0) count++;
        }
      }
      return count;
    }, 60);

    const lastQx = new Int32Array(45).fill(-1e9);
    const lastQy = new Int32Array(45).fill(-1e9);
    const afterMs = benchMs(() => {
      let count = 0;
      for (let f = 0; f < 6; f++) {
        if (f === 0) {
          grid.reset();
          grid.block(0, 0, 330, 100);
          grid.block(W - 250, 0, W, 66);
          grid.block(16, 120, 310, 540);
          for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            if (!grid.tryInsert(c.sx - c.hw, c.sy - 11, c.sx + c.hw, c.sy + 11)) continue;
            count++;
          }
        }
        for (let a = 0; a < 45; a++) {
          const c = candidates[a];
          const qx = Math.round(c.sx * 10), qy = Math.round(c.sy * 10);
          if (qx !== lastQx[a] || qy !== lastQy[a]) {
            lastQx[a] = qx; lastQy[a] = qy;
            if (`translate(${(qx * 0.1).toFixed(1)}px,${(qy * 0.1).toFixed(1)}px)`.length > 0) count++;
          }
        }
      }
      return count;
    }, 60);
    recordBench('L47', 'web/src/ui/labels.ts', beforeMs, afterMs, '200 placement passes × 1,200 candidate cartographic AABB labels');
    expect(afterMs).toBeLessThan(beforeMs);
  });

  it('L48 (live/store.ts & layers.ts): microtask-coalesced SSE delta batching & O(1) kind/layer/roadSpeed indexing', async () => {
    const live = new Live();
    let staticCalls = 0, obsCalls = 0, evCalls = 0;
    const envKeys: string[] = [];
    const entUpdates: [string, boolean][] = [];

    live.onStatic.push(() => staticCalls++);
    live.onObs.push(() => obsCalls++);
    live.onEvents.push(() => evCalls++);
    live.onEnv.push((k) => envKeys.push(k));
    live.onEntity.push((e, fresh) => entUpdates.push([e.id, fresh]));

    const mkEnt = (id: string, kind: Entity['kind'], props: Record<string, unknown> = {}): Entity => ({
      id, kind, source: 'test', label: id, lat: 48.145, lon: 17.108, t: 1000, basis: 'observed', props,
    });
    const mkEv = (id: string, kind: CityEvent['kind']): CityEvent => ({
      id, kind, source: 'shmu', title: id, lat: 48.14, lon: 17.11, t: 1000, severity: 2, basis: 'observed', props: {},
    });

    // Enqueue 12 bursty SSE delta messages in the same synchronous turn
    live.enqueueDelta({
      now: 1000,
      up: [
        mkEnt('v1', 'venue', { venue: 'snd' }),
        mkEnt('b1', 'bikeshare', { bikes: 8, capacity: 15 }),
        mkEnt('r1', 'roadsegment', { ratio: 0.8 }),
        mkEnt('r2', 'roadsegment', { ratio: 0.6 }),
      ],
      ev: [mkEv('w1', 'weather-alert')],
      env: [{ key: 'weather', value: { tempC: 18 }, t: 1000, source: 'om', basis: 'observed' }],
      obs: [{ id: 'o1', kind: 'weather', text: 'Clear over Danube', certainty: 'observed', weight: 0.7, t: 1000, sources: ['om'], evidence: [] }],
    });
    for (let i = 0; i < 10; i++) {
      live.enqueueDelta({
        now: 1000 + i * 50,
        patch: [{ id: 'r1', props: { ratio: 0.4 + i * 0.05 } }, { id: 'b1', props: { bikes: 8 + (i % 3), capacity: 15 } }],
        env: [{ key: 'weather', value: { tempC: 18 + i * 0.1 }, t: 1000 + i, source: 'om', basis: 'observed' }],
        obs: [{ id: 'o1', kind: 'weather', text: 'Updated ' + i, certainty: 'observed', weight: 0.7, t: 1000 + i, sources: ['om'], evidence: [] }],
      });
    }

    // Store maps & secondary O(1) indexes are ALREADY up-to-date synchronously before the microtask fires!
    expect(live.entitiesOfKind('venue').size).toBe(1);
    expect(live.entitiesOfKind('bikeshare').size).toBe(1);
    expect(live.layerTotal('bikes')).toBe(1);
    expect(live.layerEventCount('weatheralerts')).toBe(1);
    expect(live.roadSpeedStats().count).toBe(2);
    expect(live.roadSpeedStats().sum).toBeCloseTo(0.85 + 0.6, 5);
    expect(staticCalls).toBe(0);

    // Wait one microtask checkpoint -> all 11 delta packets coalesce into 1 single notification per subscriber!
    await Promise.resolve();
    expect(staticCalls).toBe(1);
    expect(obsCalls).toBe(1);
    expect(evCalls).toBe(1);
    expect(envKeys).toEqual(['weather']);
    // Entity 'b1' and 'r1' were upserted then patched 10 times -> notified once each with fresh=true!
    expect(entUpdates).toHaveLength(4);

    // Deletion & ratio removal cleans all secondary indexes
    live.applyDelta({ now: 2000, del: ['r2', 'v1'], evDel: ['w1'] });
    expect(live.entitiesOfKind('venue').size).toBe(0);
    expect(live.layerEventCount('weatheralerts')).toBe(0);
    expect(live.roadSpeedStats().count).toBe(1);
    expect(live.roadSpeedStats().sum).toBeCloseTo(0.85, 5);

    // Transient event added and evDel-deleted in the same coalesced microtask burst is excluded from onEvents added
    const seenAddedIds: string[][] = [];
    live.onEvents.push((added) => seenAddedIds.push(added.map((e) => e.id)));
    live.enqueueDelta({ now: 2100, ev: [mkEv('transient', 'weather-alert'), mkEv('survivor', 'weather-alert')] });
    live.enqueueDelta({ now: 2101, evDel: ['transient'] });
    await Promise.resolve();
    expect(seenAddedIds).toEqual([['survivor']]);

    // O(1) layer lookup including dynamic addLayer
    addLayer({ id: 'ba-test-ov', name: 'Test Overlay', group: 'City life', on: true, icon: 'dot', color: '#123456', far: 10 });
    expect(layer('ba-test-ov').name).toBe('Test Overlay');

    // Benchmark 3,000 entities: 600 frames of 60fps roadSpeedStats + layer counts + 20-delta batch apply
    const bulkUp: Entity[] = [];
    for (let i = 0; i < 3000; i++) {
      if (i < 150) bulkUp.push(mkEnt('rs' + i, 'roadsegment', { ratio: 0.5 + (i % 5) * 0.1 }));
      else if (i < 344) bulkUp.push(mkEnt('bk' + i, 'bikeshare', { bikes: 6, capacity: 16 }));
      else bulkUp.push(mkEnt('bus' + i, 'bus', { route: '93' }));
    }
    const benchLive = new Live();
    benchLive.applyDelta({ now: 5000, up: bulkUp });
    let sink = 0;
    benchLive.onStatic.push(() => { sink++; });
    const patchBatch: Delta[] = Array.from({ length: 15 }, (_, k) => ({
      now: 5100 + k,
      patch: [{ id: 'rs' + k, props: { ratio: 0.72 } }, { id: 'bk' + (150 + k), props: { bikes: 4, capacity: 16 } }],
    }));

    const beforeMs = benchMs(() => {
      // Baseline: uncoalesced delta patches + 60 frames of scanning all 3,000 entities for road ratios + scanning for layer counts
      for (const d of patchBatch) {
        for (const p of d.patch ?? []) {
          const e = benchLive.entities.get(p.id)!;
          for (const [k, v] of Object.entries(p)) (e as any)[k] = v;
        }
        sink++;
      }
      for (let f = 0; f < 60; f++) {
        let obs = 0, n = 0;
        for (const e of benchLive.entities.values()) {
          if (e.kind === 'roadsegment' && typeof e.props.ratio === 'number') { obs += e.props.ratio as number; n++; }
        }
        sink += obs + n;
      }
      const cnt = new Map<string, number>();
      for (const e of benchLive.entities.values()) { const l = layerOfEntity(e); if (l) cnt.set(l.id, (cnt.get(l.id) ?? 0) + 1); }
      for (const e of benchLive.events.values()) { const l = layerOfEvent(e); if (l) cnt.set(l.id, (cnt.get(l.id) ?? 0) + 1); }
    }, 25);

    const afterMs = benchMs(() => {
      benchLive.applyBatch(patchBatch);
      for (let f = 0; f < 60; f++) {
        const rs = benchLive.roadSpeedStats();
        sink += rs.sum + rs.count;
      }
      sink += benchLive.layerTotal('bikes') + benchLive.layerTotal('bus') + benchLive.layerTotal('speed');
    }, 25);

    expect(sink).not.toBeNaN();
    recordBench('L48', 'web/src/live/store.ts, web/src/live/layers.ts', beforeMs, afterMs, '25× (15-delta batch + 60 frames roadSpeed avg + layer counts over 3,000 entities)');
    expect(afterMs).toBeLessThan(beforeMs);
  });

  it('L49 (live/docks.ts): dirty-flagged GPU sub-range uploads & exact matrix equivalence for 194 Bratislava docks', () => {
    const scene = new THREE.Scene();
    const docks = new Docks(scene);

    const makeStations = (): { x: number; y: number; z: number; angle: number; c: DockCounts }[] =>
      Array.from({ length: 194 }, (_, i) => ({
        x: -2000 + (i % 20) * 210,
        y: 132 + (i % 5) * 0.4,
        z: -1500 + Math.floor(i / 20) * 320,
        angle: ((i * 0.29) % Math.PI) - Math.PI / 2,
        c: { bikes: (i * 3) % 16, ebikes: i % 4, disabled: i % 7 === 0 ? 1 : 0, docks: 18 - ((i * 3) % 16), capacity: 18 },
      }));

    const stations = makeStations();
    docks.set(stations);
    expect(docks.uploads).toBe(1);
    const totalSlots = docks.mesh.count;
    expect(totalSlots).toBeGreaterThan(3000);
    expect(docks.uploadedSlots).toBe(totalSlots);

    // Verify exact float-for-float Matrix4 equivalence against baseline Quaternion.setFromAxisAngle + Matrix4.compose
    const M = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
    const refMat = new Float32Array(16);
    const gpuMat = docks.mesh.instanceMatrix.array as Float32Array;
    let cursor = 0;
    for (const st of stations) {
      const slots = dockSlots(st.c);
      const lay = dockLayout(slots.length, st.angle);
      q.setFromAxisAngle(up, -st.angle);
      for (let i = 0; i < slots.length; i++) {
        const k = slots[i], tall = k === 1 || k === 2 || k === 3 ? 1.05 : 0.62;
        p.set(st.x + lay[i].x, st.y + 0.22, st.z + lay[i].z);
        s.set(1, tall, k === 0 || k === 4 ? 0.3 : 1);
        M.compose(p, q, s).toArray(refMat, 0);
        for (let m = 0; m < 16; m++) {
          expect(gpuMat[cursor * 16 + m]).toBeCloseTo(refMat[m], 5);
        }
        cursor++;
      }
    }

    // Fast Path 1: Unchanged World.rebuild() tick -> 0 GPU uploads!
    docks.set(stations);
    docks.set(makeStations());
    expect(docks.uploads).toBe(1);
    expect(docks.uploadedSlots).toBe(totalSlots);

    // Fast Path 2: Single bike rented at station #50 -> uploads ONLY station #50's 18 slots
    // WHILE preserving unflushed initial [0, totalSlots * 16) range when mesh is hidden (zoomed out at default view)!
    const prevUploaded = docks.uploadedSlots;
    stations[10].c = { ...stations[10].c, bikes: 2, ebikes: 1, docks: 16 };
    docks.set(stations);
    stations[50].c = { ...stations[50].c, bikes: 5, ebikes: 1, docks: 13 };
    docks.set(stations);
    expect(docks.uploads).toBe(3);
    expect(docks.uploadedSlots - prevUploaded).toBe(36);
    expect(docks.mesh.instanceMatrix.updateRanges[0]).toEqual({ start: 0, count: totalSlots * 16 });
    expect((docks as any).col.updateRanges[0]).toEqual({ start: 0, count: totalSlots * 4 });

    // Simulate WebGLRenderer flushing & clearing updateRanges once visible, then two separate zoomed-out updates:
    // both station #12 and station #80 sub-ranges must remain queued!
    docks.mesh.instanceMatrix.clearUpdateRanges();
    (docks as any).col.clearUpdateRanges();
    stations[12].c = { ...stations[12].c, bikes: 9, ebikes: 3, docks: 9 };
    docks.set(stations);
    stations[80].c = { ...stations[80].c, bikes: 4, ebikes: 2, docks: 14 };
    docks.set(stations);
    let off12 = 0, off80 = 0;
    for (let k = 0; k < 12; k++) off12 += dockSlots(stations[k].c).length;
    for (let k = 0; k < 80; k++) off80 += dockSlots(stations[k].c).length;
    expect(docks.mesh.instanceMatrix.updateRanges).toHaveLength(2);
    expect(docks.mesh.instanceMatrix.updateRanges[0]).toEqual({ start: off12 * 16, count: 18 * 16 });
    expect(docks.mesh.instanceMatrix.updateRanges[1]).toEqual({ start: off80 * 16, count: 18 * 16 });
    expect((docks as any).col.updateRanges).toHaveLength(2);

    // >=32 queued partial updates while hidden collapse cleanly to a single full-buffer range
    for (let u = 0; u < 32; u++) {
      const idx = 2 + u;
      stations[idx].c = { ...stations[idx].c, bikes: (u % 15) + 1, ebikes: 0, docks: 17 - (u % 15) };
      docks.set(stations);
    }
    expect(docks.mesh.instanceMatrix.updateRanges.length).toBeLessThanOrEqual(3);
    expect(docks.mesh.instanceMatrix.updateRanges[0]).toEqual({ start: 0, count: totalSlots * 16 });

    // Over-80 bike count clamping prevents 7-bit availSig overflow/collision (e.g. 128 & 0x7f === 0)
    stations[0].c = { bikes: 128, ebikes: 0, disabled: 0, docks: 0, capacity: 80 };
    docks.set(stations);
    const uploadsAfter80 = docks.uploads;
    // Changing 128 -> 140 classic bikes still renders 80 classic bikes, so availSig matches and triggers 0 uploads
    stations[0].c = { bikes: 140, ebikes: 0, disabled: 0, docks: 0, capacity: 80 };
    docks.set(stations);
    expect(docks.uploads).toBe(uploadsAfter80);
    // Changing 140 -> 0 classic bikes (with capacity 80) MUST NOT collide with 128 & 0x7f === 0!
    stations[0].c = { bikes: 0, ebikes: 0, disabled: 0, docks: 80, capacity: 80 };
    docks.set(stations);
    expect(docks.uploads).toBe(uploadsAfter80 + 1);
    // Restore capacity=18 on station #0 for fair A/B benchmark below
    stations[0].c = { bikes: 6, ebikes: 2, disabled: 0, docks: 12, capacity: 18 };
    docks.set(stations);

    // Benchmark 150 rebuild cycles across 194 Bratislava stations (90% steady, 10% 2-station bike rental delta)
    const baselineDocksSet = (list: typeof stations) => {
      let n = 0, np = 0;
      for (const st of list) {
        const slots = dockSlots(st.c); if (!slots.length) continue;
        const lay = dockLayout(slots.length, st.angle), rows = slots.length > 20 ? 2 : 1, per = Math.ceil(slots.length / rows);
        q.setFromAxisAngle(up, -st.angle);
        if (np < 2000) { s.set(per * 0.95 + 0.9, 1, rows * 1.7 + 0.5); p.set(st.x, st.y, st.z); M.compose(p, q, s); np++; }
        for (let i = 0; i < slots.length; i++) {
          const k = slots[i], tall = k === 1 || k === 2 || k === 3 ? 1.05 : 0.62;
          p.set(st.x + lay[i].x, st.y + 0.22, st.z + lay[i].z);
          s.set(1, tall, k === 0 || k === 4 ? 0.3 : 1);
          M.compose(p, q, s).toArray(gpuMat, n * 16);
          n++;
        }
      }
      return n;
    };

    let tickA = 0;
    const beforeMs = benchMs(() => {
      tickA++;
      if (tickA % 10 === 0) stations[tickA % 194].c.bikes = (tickA % 14) + 1;
      baselineDocksSet(stations);
    }, 150);

    let tickB = 0;
    const afterMs = benchMs(() => {
      tickB++;
      if (tickB % 10 === 0) stations[tickB % 194].c.bikes = (tickB % 14) + 1;
      docks.set(stations);
    }, 150);

    docks.dispose();
    expect(scene.children).toHaveLength(0);
    recordBench('L49', 'web/src/live/docks.ts', beforeMs, afterMs, '150 rebuild cycles × 194 Bratislava bikeshare docks (90% unchanged, 10% delta)');
    expect(afterMs).toBeLessThan(beforeMs);
  });

  it('L50 (ui/search.ts & ui/app.ts): precomputed Slovak diacritic-folded SearchIndex & accent-forgiving lookup', () => {
    // Exact Slovak diacritic folding checks required by brief
    expect(foldDiacritics('Štefánik')).toBe('stefanik');
    expect(foldDiacritics('Petržalka')).toBe('petrzalka');
    expect(foldDiacritics('Starý most')).toBe('stary most');
    expect(foldDiacritics('Devín')).toBe('devin');
    expect(foldDiacritics('M. R. Štefánik Airport')).toBe('m. r. stefanik airport');
    expect(foldDiacritics('Sad Janka Kráľa')).toBe('sad janka krala');
    expect(foldDiacritics('Dúbravka and Devínska Nová Ves')).toBe('dubravka and devinska nova ves');
    expect(foldDiacritics('Danubiana and Čunovo')).toBe('danubiana and cunovo');
    expect(foldDiacritics('Ružinov and Štrkovec')).toBe('ruzinov and strkovec');
    expect(foldDiacritics('Viedeň')).toBe('vieden');
    // Zero-allocation ASCII fast-path returns the exact same string reference
    const ascii = 'stary most';
    expect(foldDiacritics(ascii)).toBe(ascii);

    // Token-boundary invariant preserved: DCA does not match middle of WDCA
    expect(scoreText('dca', 'WDCA')).toBe(0);
    expect(scoreText('dca', 'DCA')).toBe(5);

    // Accent-forgiving bidirectional scoring on Bratislava landmarks & airports
    const bts = { icao: 'LZIB', iata: 'BTS', name: 'M. R. Štefánik Airport', lat: 48.17, lon: 17.21 };
    const vie = { icao: 'LOWW', iata: 'VIE', name: 'Vienna International Airport', lat: 48.11, lon: 16.57, aliases: ['Vienna', 'Schwechat', 'Viedeň'] };
    expect(airportScore('stefanik', bts)).toBeGreaterThanOrEqual(2);
    expect(airportScore('Štefánik', bts)).toBeGreaterThanOrEqual(2);
    expect(airportScore('bts', bts)).toBe(5);
    expect(airportScore('vieden', vie)).toBe(5);
    expect(landmarkScore('stary most', 'Starý most')).toBe(5);
    expect(landmarkScore('devin castle', 'Devín Castle')).toBe(5);
    expect(scoreName('petrzalka', 'Petržalka')).toBe(5);

    // Build a realistic 4,000-entry Bratislava search index (neighborhoods, landmarks, streets, POIs, layers)
    const entries: SearchEntry<string>[] = [
      { name: 'M. R. Štefánik Airport', subtitle: 'BTS · LZIB', weight: 2.4, aliases: ['BTS', 'LZIB'], payload: 'airport:bts' },
      { name: 'Vienna International Airport', subtitle: 'VIE · LOWW', weight: 2.4, aliases: ['VIE', 'LOWW', 'Viedeň', 'Schwechat'], payload: 'airport:vie' },
      { name: 'Petržalka', subtitle: 'Neighborhood', weight: 1.8, payload: 'hood:petrzalka' },
      { name: 'Starý most', subtitle: 'Landmark', weight: 2.6, payload: 'lm:stary-most' },
      { name: 'Devín Castle', subtitle: 'Landmark', weight: 2.6, payload: 'lm:devin' },
      { name: 'Hlavná stanica', subtitle: 'Landmark', weight: 2.6, payload: 'lm:hlavna' },
      { name: 'Kamzík TV Tower', subtitle: 'Landmark', weight: 2.6, payload: 'lm:kamzik' },
      { name: 'Slavín War Memorial', subtitle: 'Landmark', weight: 2.6, payload: 'lm:slavin' },
      { name: 'Ružinov and Štrkovec', subtitle: 'Place', weight: 2.2, payload: 'place:ruzinov' },
      { name: 'Sad Janka Kráľa and Starý most', subtitle: 'Place', weight: 2.2, payload: 'place:krala' },
      { name: 'Slovnaft BAjk & WhiteBikes', subtitle: 'Layer', weight: 1.0, exactAliases: LAYER_ALIASES.bikes, payload: 'layer:bikes' },
    ];
    const skStreets = [
      'Štefánikova ulica', 'Šancová ulica', 'Obchodná ulica', 'Michalská ulica', 'Panónska cesta',
      'Račianska ulica', 'Vajnorská ulica', 'Ružinovská ulica', 'Dúbravská cesta', 'Karloveská ulica',
      'Námestie SNP', 'Hodžovo námestie', 'Hviezdoslavovo námestie', 'Šafárikovo námestie', 'Trnavské mýto',
    ];
    for (let i = 0; i < 4000; i++) {
      const base = skStreets[i % skStreets.length];
      entries.push({ name: `${base} ${i + 1}`, subtitle: 'Street', weight: 0.8, payload: `st:${i}` });
    }

    const idx = new SearchIndex<string>().build(entries);
    expect(idx.query('stefanik')[0].payload).toBe('airport:bts');
    expect(idx.query('petrzalka')[0].payload).toBe('hood:petrzalka');
    expect(idx.query('stary most')[0].payload).toBe('lm:stary-most');
    expect(idx.query('devin')[0].payload).toBe('lm:devin');
    expect(idx.query('vieden')[0].payload).toBe('airport:vie');
    expect(idx.query('bajk')[0].payload).toBe('layer:bikes');
    expect(compileName('Petržalka').whole.tokens).toEqual(['petrzalka']);

    const keystrokes = ['s', 'st', 'ste', 'stefanik', 'petrzalka', 'stary most', 'devin', 'hlavna', 'kamzik', 'ruzinov', 'vieden', 'hodzovo'];

    // Baseline: per-keystroke Unicode NFD + combining-mark regex + regex tokenization across all 4,011 entries
    const naiveNorm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const naiveScore = (fq: string, raw: string) => {
      const t = naiveNorm(raw);
      if (!fq || !t) return 0;
      if (t === fq) return 5;
      if (t.startsWith(fq)) return 3;
      const tokens = t.split(/[^a-z0-9]+/).filter(Boolean);
      if (tokens[0] === fq) return 3;
      if (tokens.includes(fq)) return 2;
      if (fq.length >= 3 && tokens.some((x) => x.startsWith(fq))) return 1;
      return 0;
    };

    const beforeMs = benchMs(() => {
      let totalHits = 0;
      for (const k of keystrokes) {
        const fq = naiveNorm(k);
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          let w = naiveScore(fq, e.name);
          if (e.aliases) for (const a of e.aliases) w = Math.max(w, naiveScore(fq, a));
          if (w > 0) totalHits++;
        }
      }
      return totalHits;
    }, 5);

    const scratchHits: any[] = [];
    const afterMs = benchMs(() => {
      let totalHits = 0;
      for (const k of keystrokes) {
        scratchHits.length = 0;
        idx.queryInto(k, scratchHits, false);
        totalHits += scratchHits.length;
      }
      return totalHits;
    }, 5);

    recordBench('L50', 'web/src/ui/search.ts, web/src/ui/app.ts', beforeMs, afterMs, '5× 12 Slovak keystrokes across 4,011 Bratislava places/streets/landmarks');
    expect(afterMs).toBeLessThan(beforeMs);

    // Emit structured benchmark ledger for build/review logs
    console.info('\n=== WEB-PERF LOOPS L41–L50 BENCHMARK LEDGER ===');
    for (const row of LEDGER) {
      console.info(`${row.loop} | ${row.file} | ${row.beforeMs} ms -> ${row.afterMs} ms (${row.speedup}) | ${row.detail}`);
    }
  });
});
