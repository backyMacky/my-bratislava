import { Tours } from './live/tours.ts';
import { Future } from './live/future.ts';
import { PastMaps } from './live/pastmaps.ts';
import { Overlays } from './live/overlays.ts';
import './style.css';
import * as THREE from 'three';
import { Engine, SoftwareOnly } from './engine/engine.ts';
import { isPhone } from './engine/device.ts';
import { U } from './engine/env.ts';
import { applySky, phenology } from './engine/sky.ts';
import { Weather } from './engine/weather.ts';
import { airportLights } from './engine/airport.ts';
import { buildMonuments } from './engine/monuments.ts';
import { Traffic } from './engine/traffic.ts';
import { Live } from './live/store.ts';
import { Fleet } from './live/fleet.ts';
import { World } from './live/world.ts';
import { layer, layerOfEntity } from './live/layers.ts';
import { App, VIEWS, type Poi } from './ui/app.ts';
import { Clock } from './ui/clock.ts';
import { Labels, type Place } from './ui/labels.ts';
import { toX, toZ } from '../../shared/geo.ts';
import { h, hourIn } from './ui/dom.ts';
import { Showcase } from './ui/showcase.ts';
import { CITY } from '../../shared/city.ts';
import { landmarkBlocksOverlay, landmarkGround, landmarkHeight, landmarkModelAt, routeLandmarkPick } from './engine/landmarks.ts';
const SQUARES = CITY.labels?.squares ? new RegExp(CITY.labels.squares) : null;
/** True when this city ships cities/<id>/static/media/preview.mp4. Vite replaces it; a city without the film must not request it. */
declare const __HAS_PREVIEW__: boolean;

const boot = document.querySelector('.boot') as HTMLElement, ink = boot.querySelector('.ink') as SVGPathElement;
const prog = (s: string, k: number) => { boot.querySelector('p')!.textContent = s; ink.style.strokeDashoffset = String(1 - Math.min(1, k)); };
prog('Laying out the streets', 0.06);
/** Shown when the city cannot run here: the still (and the film, when this city ships one), and a way to try anyway. */
function fallback(why: string, retry: boolean): never {
  const line = __HAS_PREVIEW__ ? why : why.replaceAll('a short film of the city', 'a still of the city').replaceAll('a short film of it', 'a still of it');
  const picture = __HAS_PREVIEW__
    ? h('video', { src: '/media/preview.mp4', poster: '/media/poster.jpg', autoplay: true, muted: true, loop: true, playsInline: true })
    : h('img', { src: '/media/poster.jpg', alt: CITY.title });
  const f = h('div', { class: 'fall' }, picture, h('div', {}, h('h1', {}, CITY.title), h('p', {}, line), retry ? h('button', { onclick: () => { try { sessionStorage.setItem('lb.force', '1'); sessionStorage.removeItem('lb.lost'); } catch { /* ignore */ } location.reload(); } }, 'Try it anyway') : null));
  const video = f.querySelector('video'); if (video) video.muted = true; document.body.append(f); boot.remove(); (window as any).lb = { fallback: line }; throw new Error(line);
}
const sess = (k: string) => { try { return sessionStorage.getItem('lb.' + k); } catch { return null; } };
if (+(sess('lost') ?? 0) >= 2 && !sess('force')) fallback('This device ran out of graphics memory. Here is a short film of the city instead.', true);
const pref = (k: string, d: any) => { try { return JSON.parse(localStorage.getItem('lb.' + k) ?? 'null') ?? d; } catch { return d; } };
const canvas = document.getElementById('city') as HTMLCanvasElement;
let en!: Engine;
try { en = new Engine(canvas, !!sess('force')); } catch (e) { fallback(e instanceof SoftwareOnly ? 'This browser is drawing without a graphics card, so the live city would crawl. Here is a short film of it.' : 'The live city needs WebGL 2, which this browser does not offer. Here is a short film of it.', e instanceof SoftwareOnly); }
en.setQuality(sess('lost') ? 'mini' : pref('quality', 'auto')); en.post.dof = pref('dof', true) ? 1 : 0; U.uPlain.value = pref('plain', false) ? 1 : 0;
// first view: the city's own choice, with a wider one for a phone if it gives one
const OPENING = isPhone() ? CITY.view.openPhone ?? CITY.view.open : CITY.view.open, OPEN_FROM = { dist: OPENING.dist * 1.22, az: OPENING.az - 16, tilt: OPENING.tilt + 5 };
// shareable camera in the URL hash
const hash = /^#([-\d.]+),([-\d.]+),([\d.]+),([-\d.]+),([\d.]+)/.exec(location.hash); en.rig.snap(hash ? { x: +hash[1], z: +hash[2], dist: +hash[3], az: +hash[4], tilt: +hash[5] } : { ...OPENING, ...OPEN_FROM });
try { await en.city.init((s) => prog(s === 'terrain' ? 'Raising the land' : s, 0.3)); } catch (e) { prog('The city files could not be loaded. Retrying shortly.', 0.06); setTimeout(() => location.reload(), 12000); throw e; }
prog('Finding everyone', 0.5);
// airfield lighting from city.json runway thresholds; it comes on with the street lamps, and the river reflects it
const field = airportLights(CITY.airport?.runways, (x, z) => en.city.height(x, z));
if (field) { en.scene.add(field); en.onFrame.push(() => { field.visible = U.uLamps.value > 0.02; if (field.visible) en.city.lights.push(field); }); }
// procedural architectural 3D monuments (cast shadows and reflect in the river)
const monuments = buildMonuments(CITY.monuments, (x, z) => en.city.height(x, z));
if (monuments) { en.scene.add(monuments); en.casters.push(...monuments.children); }
const live = new Live(), fleet = new Fleet(en), world = new World(en, live, fleet), weather = new Weather(en), labels = new Labels(en), clock = new Clock(live, fleet, world), traffic = new Traffic(en); world.time = () => clock.now();
document.body.insertBefore(labels.el, document.getElementById('ui')); labels.on = pref('labels', true);
// radar drape
const radar = () => { const on = layer('radar').on, r: any = live.get('radar'), m = weather.radar, u = r?.url, b = r?.bounds; m.visible = false; if (!on || !u || !b || u.includes('{')) return; const [w, s, e, n] = Array.isArray(b) ? b : [b.west, b.south, b.east, b.north]; new THREE.TextureLoader().load('/api/img?u=' + encodeURIComponent(u), (t) => { (m.material as THREE.ShaderMaterial).uniforms.t.value?.dispose?.(); (m.material as THREE.ShaderMaterial).uniforms.t.value = t; const x0 = toX(w), x1 = toX(e), z0 = toZ(n), z1 = toZ(s); m.position.set((x0 + x1) / 2, 900, (z0 + z1) / 2); m.scale.set(x1 - x0, 1, z1 - z0); m.visible = layer('radar').on; }); };
// neighbourhood outline
const hoodLine = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xe9c98c, transparent: true, opacity: 0.9, depthTest: false })); hoodLine.renderOrder = 46; hoodLine.frustumCulled = false; hoodLine.visible = false; en.scene.add(hoodLine);
const drawHood = (r: [number, number][] | null) => { hoodLine.visible = !!r; if (!r) return; const P: number[] = []; for (let i = 0; i + 1 < r.length; i++) { const n = Math.max(1, Math.ceil(Math.hypot(r[i + 1][0] - r[i][0], r[i + 1][1] - r[i][1]) / 40)); for (let k = 0; k < n; k++) for (const f of [k / n, (k + 1) / n]) { const x = r[i][0] + (r[i + 1][0] - r[i][0]) * f, z = -(r[i][1] + (r[i + 1][1] - r[i][1]) * f); P.push(x, en.city.height(x, z) + 3, z); } } hoodLine.geometry.dispose(); hoodLine.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); };
const future = new Future(en.scene); void future.load().then((any) => { if (any && app.wantsFuture()) void future.show(true); });
const tours = new Tours(en.scene, (x, z) => en.city.height(x, z)); void tours.load();
const past = new PastMaps(en.scene, (x, z) => en.city.height(x, z), () => ({ x: en.rig.pose.x, z: en.rig.pose.z, mpp: en.mpp })); void past.load(); setInterval(() => { if (past.current) past.update(); }, 400);
const overlays = new Overlays(en.scene, (x, z) => en.city.height(x, z)); void overlays.load().then((any) => { if (any) overlays.sync(); });
const app = new App(en, live, fleet, world, clock, { radar, drawHood, plain: (v) => (U.uPlain.value = v ? 1 : 0), overlays: () => overlays.sync(), past, future, tours }); world.onWard = (id) => app.select({ t: 'event', id }); app.learnYears();
/** A city that names its neighborhoods uses those, framed on the baked coordinates, instead of the one area the tiles recorded. */
app.hoods = (CITY.neighborhoods ?? []).length ? CITY.neighborhoods!.map(([n, x, y]) => { const half = 420; return { n, x, y, a: 700000, r: [[x - half, y - half], [x + half, y - half], [x + half, y + half], [x - half, y + half], [x - half, y - half]] }; }) : en.city.meta.hoods;
app.labelsOn = () => labels.on; app.setLabels = (v) => { labels.on = v; try { localStorage.setItem('lb.labels', JSON.stringify(v)); } catch { /* ignore */ } };
fetch('/api/sources', { priority: 'low' }).then((r) => r.json()).then((l) => app.setNames(l)).catch(() => {});
fetch('/city/places.json?v=' + en.city.version, { priority: 'low' }).then((r) => r.json()).then((d) => {
  const L: Place[] = [], K: Record<string, string> = { museum: 'Museum', attraction: 'Attraction', theatre: 'Theater', library: 'Library', university: 'University', college: 'College', hospital: 'Hospital', stadium: 'Stadium', park: 'Park', station: 'Station', lighthouse: 'Lighthouse', peak: 'Hill', bay: 'Water', monument: 'Monument', memorial: 'Memorial', fort: 'Fort', aerodrome: 'Airport', terminal: 'Airport terminal', place_of_worship: 'Place of worship', hotel: 'Hotel', artwork: 'Public art', townhall: 'City or town hall', courthouse: 'Courthouse' };
  app.poi = d.poi.map((p: any): Poi => ({ n: p.n, k: K[p.k.split('=')[1]] ?? p.k.split('=')[1].replace(/_/g, ' ').replace(/^./, (c: string) => c.toUpperCase()), x: p.x, z: -p.y, w: p.w })); for (const p of d.places) app.poi.push({ n: p.n, k: p.k[0].toUpperCase() + p.k.slice(1), x: p.x, z: -p.y, w: p.k === 'city' || p.k === 'town' ? 2 : 1 }); app.streets = d.streets.map((s: any) => [s[0], s[1], -s[2]]);
  for (const q of en.city.meta.hoods) L.push({ n: q.n, x: q.x, z: -q.y, rank: 20 - Math.min(9, q.a / 1.2e6), cls: 'hood', lo: 0.9, hi: 13, pad: 20 });
  const names = new Set(en.city.meta.hoods.map((q) => q.n)); for (const p of d.places) { if (p.n === CITY.name) L.push({ n: CITY.name, x: p.x, z: -p.y, rank: 0, cls: 'city', lo: 13, hi: 400 }); else if (p.k === 'city' || p.k === 'town') L.push({ n: p.n, x: p.x, z: -p.y, rank: p.k === 'city' ? 4 : 8, cls: p.k === 'city' ? 'city' : 'town', lo: 3, hi: p.k === 'city' ? 90 : 46 }); else if (p.k === 'island' || p.k === 'islet') L.push({ n: p.n, x: p.x, z: -p.y, rank: 26, cls: 'isl', lo: 0.6, hi: 11 }); else if (!names.has(p.n) && (p.k !== 'square' || SQUARES?.test(p.n)) && ['suburb', 'neighbourhood', 'village', 'quarter', 'square'].includes(p.k)) L.push({ n: p.n, x: p.x, z: -p.y, rank: p.k === 'suburb' ? 24 : 34, cls: 'sub', lo: 0.6, hi: p.k === 'suburb' ? 9 : 4.2 }); }
  for (const [n, x, z, hi] of CITY.labels?.water ?? []) L.push({ n, x, z, rank: 12, cls: 'water', lo: 0.8, hi });
  // Match the value after '=', not a substring: "ship" used to match inside "worship",
  // so the National Cathedral (a place of worship) was labeled. A large relation's
  // representative point can also fall on the Mall; a city model with the same name is the right anchor.
  const mark = /^(museum|attraction|stadium|university|library|monument|lighthouse|theatre|park|fort|ship|castle|terminal|zoo|aquarium|college)$/;
  const top = d.poi.filter((p: any) => p.w && mark.test(String(p.k).split('=')[1] ?? '')).sort((a: any, b: any) => b.a - a.a); const seen = new Set<string>(); let i = 0; for (const p of top) { if (seen.has(p.n) || p.n.length > 34) continue; seen.add(p.n); let x = p.x, z = -p.y; const home = (CITY.models ?? []).find((m) => m.name === p.n) ?? (CITY.places ?? []).find(([n]) => n === p.n)?.[1]; if (home && typeof home.x === 'number' && typeof home.z === 'number' && Math.hypot(home.x - x, home.z - z) > 400) { x = home.x; z = home.z; } L.push({ n: p.n, x, z, rank: 40 + i++ * 0.01, cls: 'mark', lo: 0, hi: p.a > 60000 ? 4 : p.a > 6000 ? 2.2 : 1.1, pad: 14 }); if (i > 1400) break; }
  for (const s of d.streets) if (s[0].length < 26) L.push({ n: s[0], x: s[1], z: -s[2], rank: 70, cls: 'st', lo: 0, hi: 0.75 }); labels.set(L);
}).catch(() => {});
live.onEntity.push((e) => { if (clock.isLive) fleet.set(e); }); live.onDrop.push((id) => { if (clock.isLive) fleet.drop(id); }); live.onEnv.push((k) => { if (k === 'radar') radar(); });
fleet.show = (t) => { const l = layerOfEntity(t.e); return !l || l.on || t.e.id === fleet.selected; };
live.start(); void fleet.load().catch(() => {});

// -------------------------------------------------------------- the world follows the data
const S = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }; const cur = { snow: 0, wet: 0, cloud: 0.3, precip: 0, snowf: 0, vis: 16000 };
const PREV: Record<string, any> = { snow: { wx: 'snow', snowMmH: 3, precipMmH: 2, cloud: 0.72, visibilityM: 11000, snowDepthM: 0.15, tempC: -3, windMps: 5 }, rain: { wx: 'rain', precipMmH: 5, rainMmH: 5, cloud: 1, visibilityM: 8000, tempC: 11, windMps: 7 }, fog: { wx: 'fog', visibilityM: 700, cloud: 1, tempC: 8, windMps: 1 }, spring: { cloud: 0.25 }, summer: { cloud: 0.2 }, autumn: { cloud: 0.2 } };
let typical = 0.5; const TRAFFIC = [0.10, 0.06, 0.05, 0.05, 0.08, 0.2, 0.46, 0.78, 0.84, 0.66, 0.58, 0.6, 0.64, 0.64, 0.7, 0.8, 0.9, 0.92, 0.76, 0.58, 0.46, 0.38, 0.28, 0.18];
const SEASON: Record<string, { leaf: number; autumn: number; spring: number; grass: number }> = { spring: { leaf: 0.7, autumn: 0, spring: 1, grass: 0.9 }, summer: { leaf: 1, autumn: 0, spring: 0, grass: 1 }, autumn: { leaf: 0.95, autumn: 1, spring: 0, grass: 0.8 }, snow: { leaf: 0, autumn: 1, spring: 0, grass: 0.2 } };
/** the Tour's summer-to-winter blend, 0..1, or null; and the season it set for this frame */
let seasonK: number | null = null, season0: { leaf: number; autumn: number; spring: number; grass: number } | null = null, summerOn = false;
/** While the Tour shows summer, the sun is a late-June sun at the same hour: high, with short shadows. */
const summerSun = (t: number) => { if (!summerOn) return t; const d = new Date(t), y = d.getUTCFullYear(), june = Date.UTC(y, 5, 21) + (t - Date.UTC(y, d.getUTCMonth(), d.getUTCDate())); return june; };
let skyT = 0; function sky(dt: number) {
  const w: any = { ...(clock.weather() ?? {}), ...(clock.preview ? PREV[clock.preview] : {}) }, f: any = clock.env('forecast'), t = summerSun(clock.lightTime()), k = 1 - Math.exp(-dt * 1.2); const ph = phenology(t), recent = (f?.historyDays ?? []).slice(-5).reduce((s: number, d: any) => s + (d.snowMm ?? d.snow ?? 0), 0); const depth = w.snowDepthM ?? 0, snowing = (w.snowMmH ?? 0) > 0 || w.wx === 'snow'; let snow = clock.preview && clock.preview !== 'snow' ? 0 : Math.max(S(0.0, 0.07, depth), snowing && (w.tempC ?? 5) < 1 ? 0.35 : 0, depth > 0 ? Math.min(0.5, recent / 80) : 0); const pr = w.precipMmH ?? 0, wet = snowing ? 0.25 : Math.min(1, pr > 0 ? 0.55 + pr * 0.15 : w.wx === 'rain' || w.wx === 'thunder' ? 0.5 : 0);
  if (seasonK != null) { const a = SEASON[CITY.showcase?.preview ?? 'summer'] ?? SEASON.summer, b = SEASON.snow, q = seasonK; snow = S(0.45, 1, q) * 0.9; season0 = { leaf: a.leaf + (b.leaf - a.leaf) * S(0, 0.7, q), autumn: a.autumn + (b.autumn - a.autumn) * S(0, 0.35, q), spring: 0, grass: a.grass + (b.grass - a.grass) * S(0.2, 0.9, q) }; }
  cur.snow += (snow - cur.snow) * k; cur.wet += (wet - cur.wet) * (wet > cur.wet ? k : k * 0.15); cur.cloud += ((w.cloud ?? 0.3) - cur.cloud) * k; cur.vis += ((w.visibilityM ?? 16000) - cur.vis) * k; const season = season0 ?? (clock.preview ? SEASON[clock.preview] ?? ph : ph); season0 = null;
  const s = applySky(t, { ...w, cloud: cur.cloud, visibilityM: cur.vis }, { ...season, snow: cur.snow, wet: cur.wet }); en.night = s.night; en.soft = 1 - S(-1, 9, s.alt); en.exposure = 1.16 + 0.55 * (1 - S(2, 30, s.alt)) + 0.2 * S(0, -10, s.alt) + 0.3 * S(-6, 1, s.alt) * (1 - S(6, 18, s.alt)); U.uHour.value = hourIn(t); weather.rain = snowing ? 0 : Math.min(1, pr > 0 ? 0.25 + pr * 0.11 : w.wx === 'rain' || w.wx === 'thunder' ? 0.22 : 0); weather.snow = snowing ? Math.min(1, 0.25 + (w.snowMmH ?? 0.5) * 0.2) : 0; const lt: any = clock.env('lightning'); weather.lightning = clock.preview ? 0 : w.wx === 'thunder' || lt?.active ? 1 : 0; const tide: any = clock.env('tide'); U.uTide.value += ((tide?.levelMsl ?? 0) - U.uTide.value) * k; U.uWaterY.value = CITY.waterLevelM ?? U.uTide.value; const sea: any = clock.env('sea'); if (sea?.waveM != null && !clock.preview) U.uWave.value = Math.min(1, U.uWave.value * 0.5 + sea.waveM * 0.2);
  // representative traffic volume: typical curve by hour, pulled toward observed road speeds when a feed provides them
  const hr = hourIn(clock.now()), i = Math.floor(hr), base = TRAFFIC[i % 24] + (TRAFFIC[(i + 1) % 24] - TRAFFIC[i % 24]) * (hr - i), dow = new Date(clock.now()).getDay(); typical += (base * (dow === 0 || dow === 6 ? 0.78 : 1) - typical) * k; let obs = 0, n = 0; for (const e of live.entities.values()) if (e.kind === 'roadsegment' && typeof e.props.ratio === 'number') { obs += e.props.ratio as number; n++; } U.uTraffic.value = n > 5 ? typical * 0.5 + (1.15 - obs / n) * 0.6 : typical; U.uTrafficOn.value = layer('traffic').on ? 1 : 0; U.uXray.value += (fleet.xray - U.uXray.value) * (1 - Math.exp(-dt * 4)); weather.update(dt, w);
}
en.onFrame.push((dt, now) => { clock.tick(dt); sky(dt); traffic.update(en.time); fleet.update(now, dt, live.skew); world.update(dt); labels.update(); app.tick(now); if ((en.city.loadedOnce || (now > 6500 && en.city.stats().tiles >= 45)) && !boot.classList.contains('out')) openUp(7); else if (!boot.classList.contains('out')) prog(live.connected ? 'Building the city' : 'Finding everyone', 0.5 + 0.5 * Math.min(1, en.city.stats().tiles / 70)); if (now - skyT > 1500) { skyT = now; const p = en.rig.goal, n = `#${p.x.toFixed(0)},${p.z.toFixed(0)},${p.dist.toFixed(0)},${(((p.az % 360) + 360) % 360).toFixed(0)},${p.tilt.toFixed(0)}`; if (n !== location.hash && !app.ambient && boot.classList.contains('out')) history.replaceState(null, '', n); } });
// Dismissing the loading screen and landing the opening view are one step. When tiles are slow, the 15 s
// fallback used to drop the screen alone, leaving the camera at its pulled-back start and the welcome unshown.
function openUp(flySeconds: number) {
  boot.classList.add('out'); setTimeout(() => boot.remove(), 1400);
  if (!hash) en.rig.flyTo(OPENING, flySeconds);
  // The card used to wait out the opening flight (5.2 s, 2.5 s on a shared view). WebKit showed nothing until that timer fired.
  app.welcome();
}
setTimeout(() => { if (!boot.classList.contains('out')) openUp(2.5); }, 15000);

// -------------------------------------------------------------- pointing at things
const at = (e: PointerEvent | MouseEvent) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top] as const; }; let hov = 0;
canvas.addEventListener('pointermove', (e) => { if (e.buttons || performance.now() - hov < 40) return; hov = performance.now(); const [x, y] = at(e), m = world.pick(x, y), t = m ? null : fleet.pick(x, y, en.rig.cam, canvas.clientWidth, canvas.clientHeight); world.hover = m?.id ?? null; fleet.hover = t?.e.id ?? null; canvas.classList.toggle('hit', !!(m || t)); canvas.title = m ? (m.ev?.title ?? m.e?.label ?? '') : t ? t.e.label : ''; });
const genericName = (n: string) => !n || n.startsWith('i3s-') || /^[a-z0-9]+(-[a-z0-9]+)*$/.test(n);
canvas.addEventListener('click', (e) => {
  if (en.rig.wasDrag) return;
  const [x, y] = at(e);
  const ray = en.mpp < 5 ? en.rig.ray(e.clientX, e.clientY) : null;
  const b = ray ? en.city.pick(ray) : null;
  const g = ray ? en.city.ground(ray) : null;
  const models = CITY.models ?? [];
  const m = landmarkBlocksOverlay(b, g, models, genericName) ? null : world.pick(x, y);
  if (m) { app.select({ t: m.ev ? 'event' : 'entity', id: m.id }, true); return; }
  const t = fleet.pick(x, y, en.rig.cam, canvas.clientWidth, canvas.clientHeight);
  if (t) { app.select({ t: 'entity', id: t.e.id }, true); return; }
  const f = ray ? future.pick(ray) : null;
  if (f && (!b || f.dist <= ray!.origin.distanceTo(b.point))) { app.select({ t: 'building', name: f.m.n, x: (f.m.b[0] + f.m.b[2]) / 2, z: (f.m.b[1] + f.m.b[3]) / 2, top: f.m.b[5], base: f.m.b[4], kick: f.m.s ? 'Under construction' : 'Approved, not yet built', prov: future.credit ? `Form: ${future.credit}` : undefined, rec: { d: f.m.p } }); return; }
  const modelRec = (name: string) => {
    const m = (CITY.models ?? []).find((q) => q.name === name);
    if (!m?.wk && !m?.hist) return undefined;
    const h = m.hist;
    return {
      ...(h?.y ? { y: h.y } : {}),
      ...(h ? { h: [m.name, h.y ?? null, h.style ?? null, h.by ?? null, m.wk?.[0] ?? '', h.listed ?? null] as [string | null, number | null, string | null, string | null, string, string | null] } : {}),
      ...(m.wk ? { wk: m.wk } : {}),
    };
  };
  const routed = routeLandmarkPick(b, g, models, genericName);
  if (routed) {
    const terrain = en.city.height(routed.x, routed.z), base = landmarkGround(routed.meshBase, routed.hit, terrain);
    const hgt = landmarkHeight(routed.title, routed.meshBase, routed.meshTop, routed.modelH);
    const rec = modelRec(routed.title);
    app.select({ t: 'building', id: routed.id, name: routed.title, x: routed.x, z: routed.z, top: base + hgt, base, kick: 'Landmark', prov: `Model: © ${routed.credit}`, ...(rec ? { rec } : {}) }, true);
    return;
  }
  // A shaded ward wins over a slug shell. A named building still opens its own card. Ward tags do the same.
  const ward = world.pickFill(ray ?? en.rig.ray(e.clientX, e.clientY));
  if (ward && (!b || genericName(b.name)) && !(g && landmarkModelAt(models, g.x, g.z))) { app.select({ t: 'event', id: ward }, true); return; }
  if (b) { app.select({ t: 'building', id: b.id, name: b.name, x: b.x, z: b.z, top: b.top, base: b.base }, true); return; }
  if (ward) app.select({ t: 'event', id: ward }, true); else app.select(null);
});
canvas.addEventListener('dblclick', (e) => { const p = en.city.ground(en.rig.ray(e.clientX, e.clientY)); const [x, y] = at(e), t = fleet.pick(x, y, en.rig.cam, canvas.clientWidth, canvas.clientHeight); if (t) { app.select({ t: 'entity', id: t.e.id }); app.follow(); } else if (p) en.rig.flyTo({ x: p.x, z: p.z, dist: Math.max(400, en.rig.goal.dist * 0.5) }); });
canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); try { sessionStorage.setItem('lb.lost', String(+(sess('lost') ?? 0) + 1)); sessionStorage.removeItem('lb.force'); } catch { /* ignore */ } setTimeout(() => location.reload(), 1200); });
// -------------------------------------------------------------- the Tour (city.json "showcase")
const showcase = new Showcase({
  rig: en.rig, tracks: () => fleet.tracks.values(), pos: (id) => fleet.pos(id), height: (x, z) => en.city.height(x, z), root: app.root,
  selectLandmark: (name) => { const m = (CITY.models ?? []).find((q) => q.name === name); if (!m) return; const base = en.city.height(m.x, m.z); const h = m.hist; const rec = m.wk || h ? { ...(h?.y ? { y: h.y } : {}), ...(h ? { h: [m.name, h.y ?? null, h.style ?? null, h.by ?? null, m.wk?.[0] ?? '', h.listed ?? null] as [string | null, number | null, string | null, string | null, string, string | null] } : {}), ...(m.wk ? { wk: m.wk } : {}) } : undefined; app.select({ t: 'building', name: m.name, x: m.x, z: m.z, top: base + landmarkHeight(m.name, null, null, m.h), base, kick: 'Landmark', prov: `Model: © ${m.credit}`, ...(rec ? { rec } : {}) }); },
  selectEntity: (id) => app.select({ t: 'entity', id }), clearSelection: () => app.select(null),
  light: (h) => { if (clock.lightOffset !== h) { clock.lightOffset = h; } }, preview: (p) => { if (clock.preview !== p) { clock.preview = p as any; clock.fire(); } },
  seasonBlend: (k) => { seasonK = k; },
  onEnd: () => { summerOn = false; seasonK = null; clock.fire(); document.body.classList.remove('touring'); },
});
en.onFrame.push((dt) => { if (showcase.on) showcase.tick(dt); });
app.onTour = showcase.available ? () => { if (showcase.on) { showcase.stop(); return; } app.close(); app.setAmbient(false); document.querySelector('.card:not(.sc)')?.remove(); summerOn = (CITY.showcase?.preview ?? null) === 'summer'; document.body.classList.add('touring'); showcase.start(); } : null;
en.start(); (window as any).lb = { e: en, U, live, fleet, world, app, clock, labels, weather, showcase };
