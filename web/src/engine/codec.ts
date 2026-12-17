/** Inverse of tools/bake/codec.py: byte planes -> zigzag deltas -> values. */
export type Sections = Record<string, any>;

const TEXT_DECODER = new TextDecoder();
const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export const unI2 = (src: Uint8Array, o: number, n: number, c: number): Int16Array => {
  const out = new Int16Array(n * c);
  const buf = src.buffer, base = src.byteOffset + o;
  if (c === 1) {
    const lo = new Uint8Array(buf, base, n), hi = new Uint8Array(buf, base + n, n);
    let v = 0;
    for (let i = 0; i < n; i++) {
      const z = lo[i] | (hi[i] << 8);
      v = (v + ((z >>> 1) ^ -(z & 1))) | 0;
      out[i] = v;
    }
    return out;
  }
  if (c === 4 && IS_LE) {
    // Single sequential L1-friendly write pass packing 2×Int16 per 32-bit store (4× less output cache traffic)
    const out32 = new Int32Array(out.buffer);
    const lo0 = new Uint8Array(buf, base, n), hi0 = new Uint8Array(buf, base + n, n);
    const lo1 = new Uint8Array(buf, base + 2 * n, n), hi1 = new Uint8Array(buf, base + 3 * n, n);
    const lo2 = new Uint8Array(buf, base + 4 * n, n), hi2 = new Uint8Array(buf, base + 5 * n, n);
    const lo3 = new Uint8Array(buf, base + 6 * n, n), hi3 = new Uint8Array(buf, base + 7 * n, n);
    let v0 = 0, v1 = 0, v2 = 0, v3 = 0;
    for (let i = 0, w = 0; i < n; i++, w += 2) {
      let z = lo0[i] | (hi0[i] << 8);
      v0 = (v0 + ((z >>> 1) ^ -(z & 1))) | 0;
      z = lo1[i] | (hi1[i] << 8);
      v1 = (v1 + ((z >>> 1) ^ -(z & 1))) | 0;
      out32[w] = (v0 & 0xffff) | (v1 << 16);
      z = lo2[i] | (hi2[i] << 8);
      v2 = (v2 + ((z >>> 1) ^ -(z & 1))) | 0;
      z = lo3[i] | (hi3[i] << 8);
      v3 = (v3 + ((z >>> 1) ^ -(z & 1))) | 0;
      out32[w + 1] = (v2 & 0xffff) | (v3 << 16);
    }
    return out;
  }
  for (let j = 0; j < c; j++) {
    const lo = new Uint8Array(buf, base + j * 2 * n, n);
    const hi = new Uint8Array(buf, base + (j * 2 + 1) * n, n);
    let v = 0;
    for (let i = 0, k = j; i < n; i++, k += c) {
      const z = lo[i] | (hi[i] << 8);
      v = (v + ((z >>> 1) ^ -(z & 1))) | 0;
      out[k] = v;
    }
  }
  return out;
};

export const unU1 = (src: Uint8Array, o: number, n: number, c: number): Uint8Array => {
  const out = new Uint8Array(n * c);
  const buf = src.buffer, base = src.byteOffset + o;
  if (c === 4 && IS_LE) {
    // Single sequential 32-bit store per 4-byte vertex attribute (eliminates 4 strided L1-cache-missing passes)
    const out32 = new Uint32Array(out.buffer);
    const p0 = new Uint8Array(buf, base, n);
    const p1 = new Uint8Array(buf, base + n, n);
    const p2 = new Uint8Array(buf, base + 2 * n, n);
    const p3 = new Uint8Array(buf, base + 3 * n, n);
    let v0 = 0, v1 = 0, v2 = 0, v3 = 0;
    for (let i = 0; i < n; i++) {
      v0 = (v0 + p0[i]) & 255;
      v1 = (v1 + p1[i]) & 255;
      v2 = (v2 + p2[i]) & 255;
      v3 = (v3 + p3[i]) & 255;
      out32[i] = v0 | (v1 << 8) | (v2 << 16) | (v3 << 24);
    }
    return out;
  }
  if (c === 1) {
    const p0 = new Uint8Array(buf, base, n);
    let v = 0;
    for (let i = 0; i < n; i++) {
      v = (v + p0[i]) & 255;
      out[i] = v;
    }
    return out;
  }
  for (let j = 0; j < c; j++) {
    const pj = new Uint8Array(buf, base + j * n, n);
    let v = 0;
    for (let i = 0, k = j; i < n; i++, k += c) {
      v = (v + pj[i]) & 255;
      out[k] = v;
    }
  }
  return out;
};

export const unU2 = (src: Uint8Array, o: number, n: number): Uint16Array => {
  const out = new Uint16Array(n);
  const buf = src.buffer, base = src.byteOffset + o;
  const b0 = new Uint8Array(buf, base, n), b1 = new Uint8Array(buf, base + n, n);
  let v = 0;
  for (let i = 0; i < n; i++) {
    const z = b0[i] | (b1[i] << 8);
    v = (v + ((z >>> 1) ^ -(z & 1))) & 65535;
    out[i] = v;
  }
  return out;
};

export const unU4 = (src: Uint8Array, o: number, n: number): Uint32Array => {
  const out = new Uint32Array(n);
  const buf = src.buffer, base = src.byteOffset + o;
  const b0 = new Uint8Array(buf, base, n);
  const b1 = new Uint8Array(buf, base + n, n);
  const b2 = new Uint8Array(buf, base + 2 * n, n);
  const b3 = new Uint8Array(buf, base + 3 * n, n);
  let v = 0;
  for (let i = 0; i < n; i++) {
    const z = (b0[i] | (b1[i] << 8) | (b2[i] << 16) | (b3[i] << 24)) >>> 0;
    v = (v + ((z >>> 1) ^ -(z & 1))) | 0;
    out[i] = v;
  }
  return out;
};

export function decodeTile(buf: ArrayBuffer): { head: any; s: Sections } {
  const dv = new DataView(buf);
  if (dv.getUint32(0) !== 0x4c425432) throw new Error('unknown tile format'); // "LBT2"
  const hl = dv.getUint32(4, true);
  const head = JSON.parse(TEXT_DECODER.decode(new Uint8Array(buf, 8, hl)));
  const src = new Uint8Array(buf), o = 8 + hl, s: Sections = {};
  const sec = head.s;
  for (const k in sec) {
    const entry = sec[k];
    const off = entry[0], n = entry[1], t = entry[2], c = entry[3];
    s[k] = t === 'i2' ? unI2(src, o + off, n / c, c) : t === 'u1' ? unU1(src, o + off, n / c, c) : t === 'u2' ? unU2(src, o + off, n) : unU4(src, o + off, n);
  }
  delete head.s;
  return { head, s };
}

/** Deduplicated zero-copy ArrayBuffer extraction for worker->main postMessage transfer lists. */
export function extractTileTransferables(s: Sections): { transfer: ArrayBuffer[]; bytes: number } {
  const transfer: ArrayBuffer[] = [];
  let bytes = 0;
  for (const k in s) {
    const a = s[k];
    if (!a || !ArrayBuffer.isView(a)) continue;
    bytes += a.byteLength;
    const buf = a.buffer as ArrayBuffer;
    let dup = false;
    for (let i = 0; i < transfer.length; i++) {
      if (transfer[i] === buf) { dup = true; break; }
    }
    if (!dup) transfer.push(buf);
  }
  return { transfer, bytes };
}

export function decodeHeight(buf: ArrayBuffer, w: number, h: number): Int16Array {
  if (buf.byteLength < 4 || new DataView(buf).getUint32(0) !== 0x4c424832) return new Int16Array(buf); // "LBH2"
  const total = w * h, out = new Int16Array(total);
  const lo = new Uint8Array(buf, 4, total), hi = new Uint8Array(buf, 4 + total, total);
  let vCol = 0, idx = 0;
  for (let r = 0; r < h; r++) {
    let vRow = 0;
    const end = idx + w;
    for (; idx < end; idx++) {
      const z = lo[idx] | (hi[idx] << 8);
      vCol = ((vCol + ((z >>> 1) ^ -(z & 1))) << 16) >> 16;
      vRow = (vRow + vCol) | 0;
      out[idx] = vRow;
    }
  }
  return out;
}
