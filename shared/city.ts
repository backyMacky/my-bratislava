/**
 * The place this build shows. Everything that names it lives in cities/<id>/; the engine reads it here.
 * CITY=<id> picks the folder (dc when unset). The browser bundle and the tests get the file inlined by
 * Vite (`__CITY__`); the server reads it from disk.
 */
export interface Pose { x: number; z: number; dist: number; az: number; tilt: number }
/** One step of the Tour. Exactly one move: `pose` (fly there and hold), `orbit` [x, z], or `ride` (follow a real vehicle). */
export interface ShowcaseStep {
  title: string; text: string; seconds: number;
  /** seconds to arrive (default min(seconds, 4)) */ ease?: number;
  pose?: Partial<Pose>; /** degrees turned while holding */ spin?: number; /** distance factor reached by the end */ push?: number;
  /** open this model's Landmark card on arrival (a name in "models") */ landmark?: string;
  orbit?: [x: number, z: number]; az?: number; /** open the card of the nearest vehicle of `kinds` */ click?: boolean;
  ride?: boolean; kinds?: string[]; near?: [x: number, z: number]; within?: number; label?: string; toward?: string; minAlt?: number; maxAlt?: number; minSpeed?: number; surface?: boolean;
  /** camera offset from the vehicle's heading, and a slow swing across the step, degrees */ side?: number; swing?: number;
  dist?: [number, number?]; tilt?: [number, number?];
  /** lighting hour, eased to `lightTo` across the step */ light?: number; lightTo?: number;
  preview?: 'spring' | 'summer' | 'autumn' | 'snow' | 'rain' | 'fog';
  /** blend from the tour's season into this one across the step */ season?: 'snow' | 'autumn';
}
export type RunwayPair = [a: string, alat: number, alon: number, b: string, blat: number, blon: number];
export interface City {
  /** format of this file; the engine refuses one it does not know */
  v: 1;
  /** folder name: lowercase letters, digits and hyphens */
  id: string;
  /** "Boston" */
  name: string;
  /** "Living Boston" */
  title: string;
  /** the wider area in words, "Greater Boston" */
  region: string;
  description: string;
  /** IANA time zone the city keeps */
  tz: string;
  /** origin of the local metric frame: x east and z south of here, in metres */
  center: { lat: number; lon: number };
  /** what is baked and what feeds are clipped to */
  bounds: { south: number; west: number; north: number; east: number };
  /** where ships are followed: [south, west, north, east]. Left out, the bounds are used. */
  sea?: [number, number, number, number];
  /** where aircraft are asked for: a point and a radius in nautical miles. Left out, the centre and 40. */
  air?: { lat: number; lon: number; nm: number };
  /** the main airport, for runway use and for telling an arrival from an overflight */
  airport?: {
    icao: string; iata: string; name: string; lat: number; lon: number;
    /** height drawn for aircraft on the ground here, metres */
    groundM?: number;
    /** GPS height minus sea-level height here (geoid undulation), metres */
    geoidM?: number;
    /** threshold coordinates of each runway's two ends (OurAirports publishes them) */
    runways?: RunwayPair[];
  };
  /**
   * Other airports search should find. The primary `airport` stays the one used for runway use.
   * A field may sit outside `bounds` when the published tiles do not reach it; choosing it still flies that way.
   */
  airports?: { icao: string; iata: string; name: string; lat: number; lon: number; aliases?: string[] }[];
  /**
   * Transit agencies that publish GTFS-realtime vehicle positions. Each becomes a feed named transit-<id>, with no code:
   * the engine reads `vehicles` every 15 seconds and `gtfs` (the agency's static GTFS zip) once a day for route names.
   * `trips` is that agency's GTFS-realtime trip updates, polled on the same cadence. `join` is how positions meet
   * those updates: `trip` (the default) or `vehicle`. `positions` is a JSON feed of headsigns used when a realtime
   * trip id is not in the static GTFS. `names` is a stop directory whose ids match the realtime feed. `keyEnv` names
   * an env var whose value is sent as `keyHeader` (default `api_key`) on the server only. A missing var skips that
   * feed. Each needs a source record of that name.
   */
  transit?: { id: string; name: string; vehicles: string; trips?: string; gtfs?: string; positions?: string; names?: string; keyEnv?: string; keyHeader?: string; join?: 'trip' | 'vehicle'; url?: string }[];
  view: { open: Pose; openPhone?: Pose };
  /** saved views offered under Places */
  places?: [string, Partial<Pose>][];
  /**
   * Neighborhoods for the Places panel, in the bake frame (x east, y north, metres).
   * When set, they replace the single baked area in that panel. Each name is a place in the published tiles.
   */
  neighborhoods?: [name: string, x: number, y: number][];
  /**
   * Named models a click should open even when the baked shell under them is a generic box.
   * `r` is metres from (x, z). `credit` is the model maker, shown on the card.
   * Optional `wk` ([Qid, name, hasArticle, hasPhoto]) and `hist` populate Wikipedia & historical facts on the card.
   */
  models?: { name: string; x: number; z: number; r: number; h: number; credit: string; wk?: [string, string, number, number]; hist?: { y?: number; style?: string; by?: string; listed?: string } }[];
  /**
   * Ground kept clear of trees, as [west, north, east, south] boxes in the bake frame (metres east and north of the
   * centre). For a landmark's drive or forecourt the tree scatter filled with trees that stand nowhere near it.
   */
  noTrees?: [w: number, n: number, e: number, s: number][];
  /**
   * The Tour button: a narrated flight through the city (web/src/ui/showcase.ts). `preview` is the season the tour is
   * shown in. Each step has a card (`title`, `text`) and lasts `seconds`; see ShowcaseStep for the moves.
   */
  showcase?: { preview?: 'spring' | 'summer' | 'autumn'; /** lighting hour for steps that set none */ light?: number; steps: ShowcaseStep[] };
  labels?: {
    /** names drawn on water and other open ground: [name, x, z, most kilometres of camera distance it shows at] */
    water?: [string, number, number, number][];
    /** squares worth a label, as a regular expression on the name */
    squares?: string;
  };
  text?: {
    /** what the picture shown with a shared link (static/media/social.jpg, 1200 by 630) is of */
    picture?: string;
    searchHint?: string;
    /** where building shapes come from, inside the core model and outside it */
    buildingCore?: string; buildingRest?: string;
    form?: string;
    /** the Sources paragraph: strings, and [label, address] pairs for links */
    credits?: (string | [string, string])[];
    /** who runs this, and what it is not */
    standing?: string;
    /** the local name of the bike share, and of any layer in the Layers panel by its id */
    bikeshare?: string; layers?: Record<string, string>;
    /** rename a Layers group, keyed by the engine's group name */
    groups?: Record<string, string>;
    /** layer ids this city does not offer */
    omitLayers?: string[];
    /** registry source ids omitted from the data sources panel for this city */
    omitSources?: string[];
    /** a short note after a layer name, by layer id */
    layerNotes?: Record<string, string>;
    /** first sentence of the welcome card, ending with a space; the Tap/Click sentence stays after it */
    welcome?: string;
    /** replaces "{tap} one to ride along."; `{tap}` becomes Tap or Click */
    welcomeCoda?: string;
    /** replaces "Street cars are simulated." An empty string hides that sentence. */
    simulated?: string;
    /** replaces "street cars simulated" on the status line while ambient traffic is on */
    trafficNote?: string;
    /** replaces "street cars, lit windows, some street lamps" on the About legend */
    legendSim?: string;
    /** opening paragraph of About, in place of the engine's default */
    about?: string;
    /** short paragraphs for About, on what else this city has to find */
    more?: string[];
  };
  /** where the code is, for the About panel */
  repo?: string;
  /** who made this city's site: shown as "by <name>" under the title and in About, linked when there is a `url` */
  by?: { name: string; url?: string };
  /** the address this city is published at. The signup form is shown only there (and on localhost), so a copy elsewhere does not carry it. */
  home?: string;
  /**
   * An email signup, shown in About and at the end of a tour. It is a plain form posted to `action` in a new tab, with one
   * field named `email` and, when `tag` is given, a hidden field named `tag`. `label` is the field's label, `note` a line
   * under it, and `credit` a [text, address] link to the service that sends the mail.
   */
  newsletter?: { action: string; label: string; tag?: string; note?: string; credit?: [string, string] };
  /** false takes away the engine's own credit in About: "Built on Living Boston" and "Part of Living World" */
  credit?: boolean;
  /** Entity `source` ids never written to moving-frame history (e.g. bikeshare, WMATA when enabled). */
  noHistory?: string[];
  /**
   * How this city is painted. Every field is optional; what is left out keeps the engine's look, so a city
   * without `look` renders as it always has.
   */
  look?: {
    /** ground colours by material name (park, grass, wood, water, footpath, sidewalk, ...), as #rrggbb */
    ground?: Record<string, string>;
    /** the water body: shallows, open water and deep water, as #rrggbb */
    water?: [shallow: string, open: string, deep: string];
    /** the colour grade: `warm` is the daylight tint (red, green, blue gains), `sat` scales saturation, `haze` scales distance fog */
    grade?: { warm?: [number, number, number]; sat?: number; haze?: number };
  };
  /**
   * Where national feeds should look: alert states and counties in frame. Feeds that ask by state or county
   * (NWS civil alerts, FEMA IPAWS, ORNL ODIN outages) stay quiet for a city without it.
   */
  areas?: {
    /** two-letter state or territory codes for the NWS alerts API, e.g. ["DC", "VA"] */
    states: string[];
    /** counties in frame: six-digit state+county FIPS, the county name, and the state's full name as ODIN spells it */
    counties: { fips: string; name: string; state: string }[];
    /** other words a regional bulletin uses for this coast, e.g. ["New England", "Maine"] */
    coast?: string[];
    /** the NWS climate-record area at RCC-ACIS, e.g. "BOSthr 9" (Boston since 1872), "DCAthr 9" (Washington since 1871) */
    climate?: string;
    /** the EPA AirNow reporting area, [name, state], e.g. ["Boston Metro", "MA"] */
    airnow?: [string, string];
  };
  /** Where national event feeds look: miles about the centre for ticketing, and NPS park codes for the parks calendar. */
  events?: { radiusMi?: number; npsParks?: string[] };
  /** Base elevation (m) for inland river/lake reflections when there is no ocean at sea level. */
  waterLevelM?: number;
  /** Display units for weather in the masthead ('imperial' default, or 'metric' for °C and km/h). */
  units?: 'imperial' | 'metric';
  /** Procedural architectural 3D landmarks seated on terrain with full PBR lighting, shadows, and reflections. */
  monuments?: { kind: 'castle' | 'devin-castle' | 'ufo-bridge' | 'arch-bridge' | 'tv-tower' | 'pyramid' | 'cathedral-spire' | 'obelisk' | 'skypark' | 'theatre' | 'danubiana' | 'port-cranes'; name: string; x: number; z: number; rot?: number; scale?: number }[];
  /**
   * Optional products baked beside the tiles. Each is fetched only when true.
   * A city that does not bake them leaves the flag false so the page does not 404.
   */
  products?: Partial<Record<Product, boolean>>;
}

/** Baked products a city may ship next to its tiles. Absent or false: do not fetch. */
export const PRODUCTS = ['future', 'tours', 'past', 'overlays', 'years'] as const;
export type Product = (typeof PRODUCTS)[number];

/** Whether this city baked that optional product. */
export function hasProduct(name: Product, c: City = CITY): boolean {
  return c.products?.[name] === true;
}

/** Whether replay history must omit entities from this source. */
export function historyExcluded(source: string, c: City = CITY): boolean {
  return (c.noHistory ?? []).includes(source);
}

/** The engine's own credit, which every city shows in About unless its file says `"credit": false`. */
export const ENGINE = { title: 'Living Boston', repo: 'https://github.com/RealMithrandir/living-boston', world: ['Living World', 'https://world.pja.fyi'] as [string, string] };

declare const __CITY__: City | undefined;
// held in a name so the bundler does not take the paths below for assets to ship
const HERE = import.meta.url;

function read(): City {
  if (typeof __CITY__ !== 'undefined') return __CITY__;
  const p = (globalThis as any).process, fs = p?.getBuiltinModule?.('node:fs'), url = p?.getBuiltinModule?.('node:url');
  if (!fs || !url) throw new Error('The city file could not be read: this needs Node 20.19 or newer, or a Vite build.');
  const id = cityId(), f = url.fileURLToPath(new URL(`../cities/${id}/city.json`, HERE));
  if (!fs.existsSync(f)) throw new Error(`No city "${id}": ${f} is missing. Set CITY to a folder under cities/.`);
  return check(JSON.parse(fs.readFileSync(f, 'utf8')), id);
}

/** The folder under cities/ in use. */
export function cityId(): string {
  if (typeof __CITY__ !== 'undefined') return __CITY__.id;
  const p = (globalThis as any).process; let id = p?.env?.CITY;
  // the .env file is read later than this module, so look there for this one name
  if (!id) try { const fs = p?.getBuiltinModule?.('node:fs'), url = p?.getBuiltinModule?.('node:url'); id = /^\s*CITY\s*=\s*['"]?([a-z0-9-]+)/m.exec(fs.readFileSync(url.fileURLToPath(new URL('../.env', HERE)), 'utf8'))?.[1]; } catch { /* no .env */ }
  id ||= 'bratislava';
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) throw new Error(`CITY must be lowercase letters, digits and hyphens, not "${id}"`);
  return id;
}

/** Say plainly what is wrong with a city file. */
export function check(c: any, id: string): City {
  const bad = (m: string): never => { throw new Error(`cities/${id}/city.json: ${m}`); };
  if (!c || typeof c !== 'object') bad('must hold one JSON object');
  if (c.v !== 1) bad(`"v" is ${JSON.stringify(c.v)}; this engine reads version 1`);
  if (c.id !== id) bad(`"id" is ${JSON.stringify(c.id)} but the folder is "${id}"`);
  for (const k of ['name', 'title', 'region', 'description', 'tz']) if (typeof c[k] !== 'string' || !c[k]) bad(`"${k}" is required`);
  const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && v >= lo && v <= hi;
  if (!num(c.center?.lat, -90, 90) || !num(c.center?.lon, -180, 180)) bad('"center" needs lat and lon');
  const b = c.bounds ?? {};
  if (!num(b.south, -90, 90) || !num(b.north, -90, 90) || !num(b.west, -180, 180) || !num(b.east, -180, 180) || b.south >= b.north || b.west >= b.east) bad('"bounds" needs south < north and west < east');
  if (c.center.lat < b.south || c.center.lat > b.north || c.center.lon < b.west || c.center.lon > b.east) bad('"center" must lie inside "bounds"');
  try { new Intl.DateTimeFormat('en', { timeZone: c.tz }); } catch { bad(`"tz" is not a time zone name: ${c.tz}`); }
  if (!c.view?.open || !['x', 'z', 'dist', 'az', 'tilt'].every((k) => typeof c.view.open[k] === 'number')) bad('"view.open" needs x, z, dist, az and tilt');
  const web = (v: unknown) => { try { return typeof v === 'string' && new URL(v).protocol === 'https:'; } catch { return false; } };
  if (c.by !== undefined && (typeof c.by?.name !== 'string' || !c.by.name || (c.by.url !== undefined && !web(c.by.url)))) bad('"by" needs a name, and its "url" must be an https address');
  if (c.home !== undefined && !web(c.home)) bad('"home" must be an https address');
  if (c.repo !== undefined && !web(c.repo)) bad('"repo" must be an https address');
  const n = c.newsletter;
  if (n !== undefined && (!web(n?.action) || typeof n.label !== 'string' || !n.label || (n.tag !== undefined && !/^[a-z0-9-]+$/.test(n.tag)) || (n.credit !== undefined && !(Array.isArray(n.credit) && typeof n.credit[0] === 'string' && web(n.credit[1]))))) bad('"newsletter" needs an https "action" and a "label"; "tag" is lowercase letters, digits and hyphens; "credit" is [text, https address]');
  if (c.credit !== undefined && typeof c.credit !== 'boolean') bad('"credit" is true or false');
  const words = (v: unknown, label: string) => {
    if (v === undefined) return;
    if (!v || typeof v !== 'object' || Array.isArray(v)) bad(`"${label}" is a map of strings`);
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (typeof x !== 'string' || !x) bad(`"${label}.${k}" must be text`);
  };
  words(c.text?.layers, 'text.layers');
  words(c.text?.groups, 'text.groups');
  words(c.text?.layerNotes, 'text.layerNotes');
  if (c.text?.omitLayers !== undefined && (!Array.isArray(c.text.omitLayers) || c.text.omitLayers.some((x: unknown) => typeof x !== 'string' || !/^[a-z0-9-]+$/.test(x)))) bad('"text.omitLayers" is a list of layer ids');
  if (c.text?.omitSources !== undefined && (!Array.isArray(c.text.omitSources) || c.text.omitSources.some((x: unknown) => typeof x !== 'string' || !/^[a-z0-9-]+$/.test(x)))) bad('"text.omitSources" is a list of registry source ids');
  if (c.noHistory !== undefined && (!Array.isArray(c.noHistory) || c.noHistory.some((x: unknown) => typeof x !== 'string' || !x))) bad('"noHistory" is a list of source id strings');
  if (c.look !== undefined) {
    const L = c.look, hex = (v: unknown) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
    if (!L || typeof L !== 'object' || Array.isArray(L)) bad('"look" is an object');
    if (L.ground !== undefined) {
      if (!L.ground || typeof L.ground !== 'object' || Array.isArray(L.ground)) bad('"look.ground" is a map of material name to #rrggbb');
      for (const [k, v] of Object.entries(L.ground)) if (!/^[a-z]+$/.test(k) || !hex(v)) bad(`"look.ground.${k}" must be #rrggbb`);
    }
    if (L.water !== undefined && !(Array.isArray(L.water) && L.water.length === 3 && L.water.every(hex))) bad('"look.water" is three #rrggbb colours: shallows, open, deep');
    const g = L.grade;
    if (g !== undefined) {
      if (!g || typeof g !== 'object' || Array.isArray(g)) bad('"look.grade" is an object');
      if (g.warm !== undefined && !(Array.isArray(g.warm) && g.warm.length === 3 && g.warm.every((x: unknown) => num(x, 0.8, 1.2)))) bad('"look.grade.warm" is three gains between 0.8 and 1.2');
      if (g.sat !== undefined && !num(g.sat, 0.5, 1.5)) bad('"look.grade.sat" is between 0.5 and 1.5');
      if (g.haze !== undefined && !num(g.haze, 0.2, 2)) bad('"look.grade.haze" is between 0.2 and 2');
    }
  }
  if (c.transit !== undefined) {
    if (!Array.isArray(c.transit)) bad('"transit" is a list of agencies');
    for (const f of c.transit) {
      if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !/^[a-z0-9-]+$/.test(f.id)) bad('"transit" entries need an id of lowercase letters, digits and hyphens');
      if (typeof f.name !== 'string' || !f.name) bad(`"transit" ${f.id} needs a name`);
      if (!web(f.vehicles)) bad(`"transit" ${f.id} needs an https "vehicles" address`);
      if (f.trips !== undefined && !web(f.trips)) bad(`"transit" ${f.id} "trips" must be an https address`);
      if (f.gtfs !== undefined && !web(f.gtfs)) bad(`"transit" ${f.id} "gtfs" must be an https address`);
      if (f.positions !== undefined && !web(f.positions)) bad(`"transit" ${f.id} "positions" must be an https address`);
      if (f.names !== undefined && !web(f.names)) bad(`"transit" ${f.id} "names" must be an https address`);
      if (f.url !== undefined && !web(f.url)) bad(`"transit" ${f.id} "url" must be an https address`);
      if (f.keyEnv !== undefined && (typeof f.keyEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(f.keyEnv))) bad(`"transit" ${f.id} "keyEnv" is an env var name`);
      if (f.keyHeader !== undefined && (typeof f.keyHeader !== 'string' || !f.keyHeader || /[\r\n:]/.test(f.keyHeader))) bad(`"transit" ${f.id} "keyHeader" is an HTTP header name`);
      if (f.join !== undefined && f.join !== 'trip' && f.join !== 'vehicle') bad(`"transit" ${f.id} "join" is "trip" or "vehicle"`);
    }
  }
  if (c.areas !== undefined) {
    const A = c.areas;
    if (!A || !Array.isArray(A.states) || !A.states.length || A.states.some((x: unknown) => typeof x !== 'string' || !/^[A-Z]{2}$/.test(x))) bad('"areas.states" is a list of two-letter state codes');
    if (!Array.isArray(A.counties) || A.counties.some((x: any) => !/^\d{6}$/.test(x?.fips ?? '') || typeof x.name !== 'string' || !x.name || typeof x.state !== 'string' || !x.state)) bad('"areas.counties" entries need a six-digit fips, a name and a state');
  }
  if (c.events !== undefined) {
    const v = c.events;
    if (!v || typeof v !== 'object' || Array.isArray(v)) bad('"events" is an object');
    if (v.radiusMi !== undefined && !num(v.radiusMi, 1, 100)) bad('"events.radiusMi" is between 1 and 100');
    if (v.npsParks !== undefined && (!Array.isArray(v.npsParks) || v.npsParks.some((x: unknown) => typeof x !== 'string' || !/^[a-z]{4}$/.test(x)))) bad('"events.npsParks" is a list of four-letter NPS park codes');
  }
  if (c.products !== undefined) {
    if (!c.products || typeof c.products !== 'object' || Array.isArray(c.products)) bad('"products" is an object of on/off flags');
    for (const [k, v] of Object.entries(c.products)) if (!PRODUCTS.includes(k as Product) || typeof v !== 'boolean') bad(`"products.${k}" is not a known on/off flag`);
  }
  if (c.neighborhoods !== undefined) {
    if (!Array.isArray(c.neighborhoods)) bad('"neighborhoods" is a list');
    for (const h of c.neighborhoods) if (!Array.isArray(h) || h.length < 3 || typeof h[0] !== 'string' || !h[0] || !num(h[1], -2e5, 2e5) || !num(h[2], -2e5, 2e5)) bad('"neighborhoods" entries are [name, x, y] in metres');
  }
  if (c.airports !== undefined) {
    if (!Array.isArray(c.airports)) bad('"airports" is a list');
    for (const a of c.airports) if (typeof a?.name !== 'string' || !a.name || typeof a.iata !== 'string' || !a.iata || typeof a.icao !== 'string' || !a.icao || !num(a.lat, -90, 90) || !num(a.lon, -180, 180) || (a.aliases !== undefined && (!Array.isArray(a.aliases) || a.aliases.some((x: unknown) => typeof x !== 'string' || !x)))) bad('"airports" entries need name, iata, icao, lat and lon');
  }
  if (c.noTrees !== undefined && (!Array.isArray(c.noTrees) || c.noTrees.length > 16 || c.noTrees.some((b: unknown) => !Array.isArray(b) || b.length !== 4 || !b.every((v) => num(v, -2e5, 2e5)) || !((b as number[])[0] < (b as number[])[2] && (b as number[])[3] < (b as number[])[1])))) bad('"noTrees" is at most 16 [west, north, east, south] boxes in metres, west < east and south < north');
  if (c.showcase !== undefined) {
    const sc = c.showcase; if (!sc || !Array.isArray(sc.steps) || !sc.steps.length || sc.steps.length > 24) bad('"showcase" needs 1 to 24 steps');
    for (const s of sc.steps) {
      if (typeof s?.title !== 'string' || !s.title || typeof s.text !== 'string' || !num(s.seconds, 2, 120)) bad('"showcase" steps need title, text and seconds (2 to 120)');
      if ([s.pose, s.orbit, s.ride].filter((x) => x !== undefined && x !== false).length !== 1) bad(`"showcase" step "${s.title}" needs exactly one of pose, orbit or ride`);
      if (s.ride && (!Array.isArray(s.kinds) || !s.kinds.length)) bad(`"showcase" ride "${s.title}" needs kinds`);
      if (s.landmark !== undefined && !(c.models ?? []).some((m: any) => m.name === s.landmark)) bad(`"showcase" landmark "${s.landmark}" is not in "models"`);
    }
  }
  if (c.models !== undefined) {
    if (!Array.isArray(c.models)) bad('"models" is a list');
    for (const m of c.models) if (typeof m?.name !== 'string' || !m.name || !num(m.x, -2e5, 2e5) || !num(m.z, -2e5, 2e5) || !num(m.r, 1, 500) || !num(m.h, 1, 500) || typeof m.credit !== 'string' || !m.credit) bad('"models" entries need name, x, z, r, h and credit');
  }
  return c as City;
}

export const CITY: City = read();
