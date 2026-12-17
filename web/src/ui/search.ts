/**
 * Precomputed Latin-Extended diacritic folding table (U+0000..U+024F) + ASCII fast path.
 * Converts Slovak, Czech, German, Hungarian, and Central European diacritics in O(len) table lookups
 * (`Štefánik` -> `stefanik`, `Petržalka` -> `petrzalka`, `Starý most` -> `stary most`, `Devín` -> `devin`)
 * without per-keystroke Unicode `.normalize('NFD')` or regex replacements.
 */
const SPECIAL_FOLD: Record<string, string> = {
  ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', đ: 'd', ð: 'd', ł: 'l', þ: 'th', ħ: 'h', ı: 'i', ĸ: 'k', ŋ: 'n', ŧ: 't',
};
const LATIN_LIMIT = 0x0250;
const LATIN_TABLE: string[] = new Array(LATIN_LIMIT);
for (let c = 0; c < LATIN_LIMIT; c++) {
  const ch = String.fromCharCode(c).toLowerCase();
  LATIN_TABLE[c] = SPECIAL_FOLD[ch] ?? ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** Fold diacritics and lowercase in one pass, with zero allocation when input is already lowercase ASCII. */
export function foldDiacritics(s: string): string {
  const len = s.length;
  if (len === 0) return '';
  let diffAt = -1;
  for (let i = 0; i < len; i++) {
    const code = s.charCodeAt(i);
    if (code >= 128 || (code >= 65 && code <= 90)) {
      diffAt = i;
      break;
    }
  }
  if (diffAt < 0) return s;

  let out = diffAt > 0 ? s.slice(0, diffAt) : '';
  for (let i = diffAt; i < len; i++) {
    const code = s.charCodeAt(i);
    if (code < 128) {
      out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : s[i];
    } else if (code < LATIN_LIMIT) {
      out += LATIN_TABLE[code];
    } else if (code >= 0x0300 && code <= 0x036f) {
      // strip standalone combining diacritical marks from NFD inputs
      continue;
    } else {
      out += s[i].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    }
  }
  return out;
}

/** Fast non-regex ASCII alphanumeric tokenizer over an already-folded string. */
export function tokenizeFolded(folded: string): string[] {
  const out: string[] = [];
  const len = folded.length;
  let start = -1;
  for (let i = 0; i < len; i++) {
    const c = folded.charCodeAt(i);
    const alnum = (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    if (alnum) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      out.push(folded.slice(start, i));
      start = -1;
    }
  }
  if (start >= 0) out.push(folded.slice(start));
  return out;
}

export interface CompiledPart {
  full: string;
  tokens: string[];
}

export interface CompiledName {
  whole: CompiledPart;
  parts: CompiledPart[];
}

function buildPart(raw: string): CompiledPart {
  const full = foldDiacritics(raw);
  return { full, tokens: full ? tokenizeFolded(full) : [] };
}

const COMPILED_CACHE = new Map<string, CompiledName>();
const MAX_COMPILED_CACHE = 16384;

/** Precompile and memoize a label (including semicolon-joined labels) into folded text and tokens. */
export function compileName(name: string): CompiledName {
  if (!name) return EMPTY_COMPILED;
  let c = COMPILED_CACHE.get(name);
  if (c) return c;
  if (COMPILED_CACHE.size >= MAX_COMPILED_CACHE) COMPILED_CACHE.clear();
  const whole = buildPart(name.trim());
  const parts: CompiledPart[] = [];
  if (name.indexOf(';') >= 0) {
    const rawParts = name.split(';');
    for (let i = 0; i < rawParts.length; i++) {
      const t = rawParts[i].trim();
      if (t) parts.push(buildPart(t));
    }
  }
  c = { whole, parts };
  COMPILED_CACHE.set(name, c);
  return c;
}

const EMPTY_PART: CompiledPart = { full: '', tokens: [] };
const EMPTY_COMPILED: CompiledName = { whole: EMPTY_PART, parts: [] };

/** Score an already-folded query `fq` against a precompiled part. */
export function scoreCompiledPart(fq: string, p: CompiledPart): number {
  const t = p.full;
  if (!fq || !t) return 0;
  if (t === fq) return 5;
  if (t.startsWith(fq)) return 3;
  const tokens = p.tokens, n = tokens.length;
  if (n === 0) return 0;
  if (tokens[0] === fq) return 3;
  for (let i = 1; i < n; i++) {
    if (tokens[i] === fq) return 2;
  }
  if (fq.length >= 3) {
    for (let i = 0; i < n; i++) {
      if (tokens[i].startsWith(fq)) return 1;
    }
  }
  return 0;
}

/** Score an already-folded query `fq` against a precompiled semicolon-aware name. */
export function scoreCompiled(fq: string, c: CompiledName): number {
  if (!fq) return 0;
  let best = scoreCompiledPart(fq, c.whole);
  if (best === 5) return 5;
  const parts = c.parts;
  for (let i = 0; i < parts.length; i++) {
    const w = scoreCompiledPart(fq, parts[i]);
    if (w > best) {
      best = w;
      if (best === 5) return 5;
    }
  }
  return best;
}

/** Score an already-folded query `fq` against a raw name string using the bounded compiled cache. */
export function scoreFoldedName(fq: string, name: string): number {
  if (!fq || !name) return 0;
  return scoreCompiled(fq, compileName(name));
}

/** Token-boundary match (diacritic-folded). A query does not hit the middle of another word (DCA is not WDCA). */
export function scoreText(q: string, s: string): number {
  if (!q || !s) return 0;
  const fq = foldDiacritics(q.trim());
  if (!fq) return 0;
  return scoreCompiledPart(fq, compileName(s).whole);
}

/** Score a name that may be several labels joined with semicolons (diacritic-folded). */
export function scoreName(q: string, name: string): number {
  if (!q || !name) return 0;
  const fq = foldDiacritics(q.trim());
  if (!fq) return 0;
  return scoreCompiled(fq, compileName(name));
}

/** A long broadcast string becomes a short list, with a subtitle the caller can use. */
export function presentName(name: string): { n: string; s?: string } {
  if (name.indexOf(';') < 0) return { n: name };
  const parts = name.split(/\s*;\s*/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 3) return { n: name };
  const more = parts.length - 3;
  return { n: more ? `${parts.slice(0, 3).join(', ')} and ${more} more` : parts.slice(0, 3).join(', '), s: 'Broadcast stations' };
}

export const LAYER_ALIASES: Record<string, string[]> = {
  '311': ['311'],
  safety: ['crime', 'safety', 'police'],
  crashes: ['crash', 'crashes'],
  rail: ['metro', 'metrorail', 'subway', 'streetcar', 'tram', 'trams', 'elektrizka', 'elektricka'],
  stations: ['station', 'stations', 'metro', 'stanica'],
  commuter: ['amtrak', 'marc', 'vre', 'commuter', 'zssk', 'vlak'],
  bus: ['bus', 'buses', 'metrobus', 'trolleybus', 'trolejbus', 'mhd', 'dpb'],
  sea: ['boat', 'boats', 'vessel', 'vessels', 'potomac', 'danube', 'dunaj', 'lod'],
  bikes: ['bikeshare', 'bike', 'docks', 'capital bikeshare', 'slovnaft bajk', 'bajk', 'whitebikes', 'nextbike'],
  buoys: ['tide', 'tides', 'gauge', 'river', 'potomac', 'danube', 'dunaj', 'vodomer'],
};

const COMPILED_LAYER_ALIASES: Record<string, { raw: string; compiled: CompiledPart }[]> = Object.fromEntries(
  Object.entries(LAYER_ALIASES).map(([id, list]) => [
    id,
    list.map((a) => {
      const f = foldDiacritics(a);
      return { raw: f, compiled: { full: f, tokens: tokenizeFolded(f) } };
    }),
  ]),
);

export function layerScore(q: string, id: string, name: string): number {
  const fq = foldDiacritics(q.trim());
  if (!fq) return 0;
  return layerScoreFolded(fq, id, name);
}

export function layerScoreFolded(fq: string, id: string, name: string): number {
  let w = scoreFoldedName(fq, name);
  const aliases = COMPILED_LAYER_ALIASES[id];
  if (aliases) {
    for (let i = 0; i < aliases.length; i++) {
      const a = aliases[i];
      const s = a.raw === fq ? 9 : scoreCompiledPart(fq, a.compiled);
      if (s > w) w = s;
    }
  }
  return w;
}

export interface IndexedAirport {
  icao: string;
  iata: string;
  name: string;
  lat: number;
  lon: number;
  /** extra names a query can hit, such as "Dulles" or "Viedeň" for the full airport name */
  aliases?: string[];
}

/** The city's main airport, then any others it lists for search. One record per ICAO. */
export function listedAirports(city: { airport?: IndexedAirport; airports?: IndexedAirport[] }): IndexedAirport[] {
  const all = [...(city.airport ? [city.airport] : []), ...(city.airports ?? [])];
  const seen = new Set<string>();
  return all.filter((a) => {
    const k = (a.icao || a.iata || a.name).toUpperCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** How well a query names this airport: the code, the published name, or an alias. */
export function airportScore(q: string, ap: IndexedAirport): number {
  const fq = foldDiacritics(q.trim());
  if (!fq) return 0;
  let w = Math.max(
    scoreCompiledPart(fq, compileName(ap.iata).whole),
    scoreCompiledPart(fq, compileName(ap.icao).whole),
    scoreFoldedName(fq, ap.name),
  );
  for (const a of ap.aliases ?? []) w = Math.max(w, scoreFoldedName(fq, a));
  return w;
}

/** Injected landmark models and their search aliases. */
export function landmarkScore(q: string, name: string, aliases: string[] = []): number {
  const fq = foldDiacritics(q.trim());
  if (!fq) return 0;
  let w = scoreFoldedName(fq, name);
  for (let i = 0; i < aliases.length; i++) w = Math.max(w, scoreFoldedName(fq, aliases[i]));
  return w;
}

/** The tide gauge outranks a park whose name merely starts with Tide. */
export function gaugeScore(q: string, label: string, kind: string): number {
  const fq = foldDiacritics(q.trim());
  return gaugeScoreFolded(fq, label, kind);
}

export function gaugeScoreFolded(fq: string, label: string, kind: string): number {
  const w = scoreFoldedName(fq, label);
  if ((fq === 'tide' || fq === 'tides') && kind === 'gauge' && compileName(label).whole.full.includes('tide')) return Math.max(w, 12);
  return w;
}

export interface SearchEntry<TPayload = () => void> {
  name: string;
  subtitle: string | (() => string);
  weight: number;
  aliases?: string[];
  exactAliases?: string[];
  payload: TPayload;
}

interface IndexedRecord<TPayload> {
  displayName: string;
  presentSub?: string;
  subtitle: string | (() => string);
  weight: number;
  targets: CompiledName[];
  exactBoost?: Set<string>;
  payload: TPayload;
}

export interface SearchHit<TPayload = () => void> {
  n: string;
  s: string;
  w: number;
  payload: TPayload;
}

/**
 * Precomputed diacritic-folded search index with first-character token inverted posting lists.
 * Eliminates per-keystroke Unicode normalization, regex tokenization, and full-corpus scans over static places/streets/landmarks.
 */
export class SearchIndex<TPayload = () => void> {
  private records: IndexedRecord<TPayload>[] = [];
  // Bucketed by first ASCII char code (48..122) of every folded token & string start -> record indices
  private buckets: Int32Array[] = new Array(128);
  private fallbackBucket: Int32Array = new Int32Array(0);
  private stamp = new Uint32Array(0);
  private gen = 1;

  get size(): number { return this.records.length; }

  build(entries: SearchEntry<TPayload>[]): this {
    const n = entries.length;
    this.records = new Array(n);
    const tempBuckets: number[][] = Array.from({ length: 128 }, () => []);
    const tempFallback: number[] = [];

    for (let i = 0; i < n; i++) {
      const e = entries[i];
      const pres = presentName(e.name);
      const targets: CompiledName[] = [compileName(e.name)];
      if (e.aliases) {
        for (let j = 0; j < e.aliases.length; j++) {
          if (e.aliases[j]) targets.push(compileName(e.aliases[j]));
        }
      }
      let exactBoost: Set<string> | undefined;
      if (e.exactAliases?.length) {
        exactBoost = new Set();
        for (let j = 0; j < e.exactAliases.length; j++) {
          const fa = foldDiacritics(e.exactAliases[j].trim());
          if (fa) {
            exactBoost.add(fa);
            targets.push(compileName(fa));
          }
        }
      }

      this.records[i] = {
        displayName: pres.n,
        presentSub: pres.s,
        subtitle: e.subtitle,
        weight: e.weight,
        targets,
        exactBoost,
        payload: e.payload,
      };

      // Register record in every first-character bucket that any token or full prefix can start with
      let m0 = 0, m1 = 0, m2 = 0, m3 = 0, anyNonAscii = false;
      const addFirstChar = (s: string) => {
        if (!s) return;
        const code = s.charCodeAt(0);
        if (code < 32) m0 |= 1 << code;
        else if (code < 64) m1 |= 1 << (code - 32);
        else if (code < 96) m2 |= 1 << (code - 64);
        else if (code < 128) m3 |= 1 << (code - 96);
        else anyNonAscii = true;
      };
      for (let ti = 0; ti < targets.length; ti++) {
        const tg = targets[ti];
        addFirstChar(tg.whole.full);
        for (let k = 0; k < tg.whole.tokens.length; k++) addFirstChar(tg.whole.tokens[k]);
        for (let pi = 0; pi < tg.parts.length; pi++) {
          addFirstChar(tg.parts[pi].full);
          for (let k = 0; k < tg.parts[pi].tokens.length; k++) addFirstChar(tg.parts[pi].tokens[k]);
        }
      }
      if (m0) for (let c = 0; c < 32; c++) if (m0 & (1 << c)) tempBuckets[c].push(i);
      if (m1) for (let c = 32; c < 64; c++) if (m1 & (1 << (c - 32))) tempBuckets[c].push(i);
      if (m2) for (let c = 64; c < 96; c++) if (m2 & (1 << (c - 64))) tempBuckets[c].push(i);
      if (m3) for (let c = 96; c < 128; c++) if (m3 & (1 << (c - 96))) tempBuckets[c].push(i);
      if (anyNonAscii) tempFallback.push(i);
    }

    for (let c = 0; c < 128; c++) this.buckets[c] = Int32Array.from(tempBuckets[c]);
    this.fallbackBucket = Int32Array.from(tempFallback);
    this.stamp = new Uint32Array(n);
    this.gen = 1;
    return this;
  }

  /** Query the precomputed index using a raw or folded query string, appending matches to `out`. */
  queryInto(rawQuery: string, out: SearchHit<TPayload>[], alreadyFolded = false): void {
    const fq = alreadyFolded ? rawQuery : foldDiacritics(rawQuery.trim());
    if (!fq) return;

    let firstCode = fq.charCodeAt(0);
    // If query begins with punctuation before an alphanumeric token, also check first token's leading character
    let bucketA = firstCode < 128 ? this.buckets[firstCode] : this.fallbackBucket;
    let bucketB: Int32Array | null = null;
    const isAlnum = (firstCode >= 97 && firstCode <= 122) || (firstCode >= 48 && firstCode <= 57);
    if (!isAlnum) {
      for (let i = 1; i < fq.length; i++) {
        const c = fq.charCodeAt(i);
        if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
          bucketB = this.buckets[c];
          break;
        }
      }
    }

    let g = (this.gen + 1) >>> 0;
    if (g === 0) { this.stamp.fill(0); g = 1; }
    this.gen = g;
    const st = this.stamp, recs = this.records;

    const scan = (posting: Int32Array | undefined | null) => {
      if (!posting) return;
      for (let p = 0; p < posting.length; p++) {
        const idx = posting[p];
        if (st[idx] === g) continue;
        st[idx] = g;
        const r = recs[idx];
        let best = r.exactBoost?.has(fq) ? 9 : 0;
        const targets = r.targets;
        for (let t = 0; t < targets.length; t++) {
          const s = scoreCompiled(fq, targets[t]);
          if (s > best) best = s;
        }
        if (best > 0) {
          const sub = r.presentSub ?? (typeof r.subtitle === 'function' ? r.subtitle() : r.subtitle);
          out.push({ n: r.displayName, s: sub, w: best * r.weight, payload: r.payload });
        }
      }
    };

    scan(bucketA);
    scan(bucketB);
  }

  query(rawQuery: string, limit = 14): SearchHit<TPayload>[] {
    const hits: SearchHit<TPayload>[] = [];
    this.queryInto(rawQuery, hits, false);
    hits.sort((a, b) => b.w - a.w);
    return limit > 0 ? hits.slice(0, limit) : hits;
  }
}
