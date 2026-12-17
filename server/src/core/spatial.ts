import { distM } from './adapter.ts';

interface GridEntry<T> {
  cell: number;
  lat: number;
  lon: number;
  v: T;
}

const CELL_SCALE = 100;
const MAX_Y = 18000;
const MAX_X = 36000;
// Max packed cell key: 18000 * 36001 + 36000 = 648_054_000 (< 2^30 - 1, always an unboxed 31-bit V8 SMI).
const STRIDE = 36001;
const DEG_TO_RAD = Math.PI / 180;
// Strict lower bound on 6371008.8 * (Math.PI / 180) = 111195.07973463214 so AABB pre-filtering never drops a border match.
const M_PER_DEG = 111195;

function clampCell(val: number, offset: number, max: number): number {
  const c = Math.floor((val + offset) * CELL_SCALE);
  return c < 0 ? 0 : c > max ? max : c;
}

/** Uniform lat/lon hash grid (~1.1 km cells). Packed V8 SMI cell keys, in-place entry mutation, exact on query. */
export class GridIndex<T> {
  private cells = new Map<number, Set<GridEntry<T>>>();
  private entries = new Map<string, GridEntry<T>>();

  private key(lat: number, lon: number): number {
    return clampCell(lat, 90, MAX_Y) * STRIDE + clampCell(lon, 180, MAX_X);
  }

  get size() { return this.entries.size; }

  put(id: string, lat: number, lon: number, v: T) {
    const k = this.key(lat, lon), existing = this.entries.get(id);
    if (existing !== undefined) {
      existing.lat = lat;
      existing.lon = lon;
      existing.v = v;
      if (existing.cell === k) return;
      this.remove(existing, existing.cell);
      existing.cell = k;
      let c = this.cells.get(k);
      if (!c) this.cells.set(k, (c = new Set()));
      c.add(existing);
      return;
    }
    const entry: GridEntry<T> = { cell: k, lat, lon, v };
    this.entries.set(id, entry);
    let c = this.cells.get(k);
    if (!c) this.cells.set(k, (c = new Set()));
    c.add(entry);
  }

  del(id: string) {
    const existing = this.entries.get(id);
    if (existing !== undefined) {
      this.remove(existing, existing.cell);
      this.entries.delete(id);
    }
  }

  private remove(entry: GridEntry<T>, k: number) {
    const c = this.cells.get(k);
    if (c) {
      c.delete(entry);
      if (!c.size) this.cells.delete(k);
    }
  }

  near(lat: number, lon: number, radiusM: number): { v: T; d: number }[] {
    if (radiusM < 0 || !this.entries.size) return [];
    const dLat = radiusM / M_PER_DEG;
    const maxAbsMidLat = Math.min(90, Math.abs(lat) + 0.5 * dLat);
    const minCos = Math.cos(maxAbsMidLat * DEG_TO_RAD);
    const hasLonBound = minCos > 0.05;
    const dLon = radiusM / (M_PER_DEG * (hasLonBound ? minCos : 0.05));
    const y0 = clampCell(lat - dLat, 90, MAX_Y), y1 = clampCell(lat + dLat, 90, MAX_Y);
    const x0 = clampCell(lon - dLon, 180, MAX_X), x1 = clampCell(lon + dLon, 180, MAX_X);
    const out: { v: T; d: number }[] = [];
    for (let y = y0; y <= y1; y++) {
      const rowBase = y * STRIDE;
      for (let x = x0; x <= x1; x++) {
        const c = this.cells.get(rowBase + x);
        if (!c) continue;
        for (const p of c) {
          if (Math.abs(p.lat - lat) > dLat) continue;
          if (hasLonBound && Math.abs(p.lon - lon) > dLon) continue;
          const d = distM(lat, lon, p.lat, p.lon);
          if (d <= radiusM) out.push({ v: p.v, d });
        }
      }
    }
    return out.length > 1 ? out.sort((a, b) => a.d - b.d) : out;
  }
}
