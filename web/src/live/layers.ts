import { CITY } from '../../../shared/city.ts';
import type { CityEvent, Entity, EntityKind, EventKind } from '../../../shared/model.ts';

/** What can be switched on and off. Anything not listed here still exists in search and the feed. */
export interface Layer { id: string; name: string; group: string; on: boolean; /** a baked overlay this layer shows, see overlays.ts */ overlay?: string; kinds?: EntityKind[]; events?: EventKind[]; icon: string; color: string; /** hide glyphs beyond this metres/pixel */ far: number; note?: string; sources?: RegExp; notSources?: RegExp }
export const LAYERS: Layer[] = [
  { id: 'rail', name: 'Subway & trolleys', group: 'Moving', on: true, kinds: ['subway', 'lightrail'], icon: 'train', color: '#c9574d', far: 99 },
  { id: 'commuter', name: 'Commuter rail & Amtrak', group: 'Moving', on: true, kinds: ['commuter', 'amtrak'], icon: 'train', color: '#80276C', far: 99 },
  { id: 'bus', name: 'Buses & shuttles', group: 'Moving', on: true, kinds: ['bus', 'silverline', 'shuttle'], icon: 'bus', color: '#e0a526', far: 99 },
  { id: 'air', name: 'Aircraft', group: 'Moving', on: true, kinds: ['aircraft', 'helicopter'], icon: 'plane', color: '#7d9db5', far: 99 },
  { id: 'sea', name: 'Ferries & vessels', group: 'Moving', on: true, kinds: ['ferry', 'vessel'], icon: 'boat', color: '#2f86a6', far: 99 },
  { id: 'traffic', name: 'Ambient traffic', group: 'Moving', on: true, icon: 'car', color: '#8d8a86', far: 99, note: 'simulated' },
  { id: 'stations', name: 'Stations', group: 'Moving', on: true, kinds: ['station'], icon: 'T', color: '#3a3f45', far: 5.5 },
  { id: 'transitalerts', name: 'Transit alerts', group: 'Moving', on: true, events: ['transit-alert', 'elevator-outage'], icon: 'alert', color: '#d98a2b', far: 4 },
  { id: 'groundwater', name: 'Groundwater wells', group: 'Under the city', on: false, kinds: ['gauge'], icon: 'drop', color: '#4d86a8', far: 3, sources: /^groundwater/ },
  { id: 'buoys', name: 'Buoys, tides & currents', group: 'Harbor & sky', on: true, kinds: ['buoy', 'gauge'], icon: 'wave', color: '#3f8fa8', far: 14 },
  { id: 'marine', name: 'Notices to mariners', group: 'Harbor & sky', on: true, events: ['marine', 'port-call', 'bridge'], icon: 'anchor', color: '#4d6f8f', far: 7 },
  { id: 'sky', name: 'Sky & satellites', group: 'Harbor & sky', on: true, events: ['astronomy', 'satellite-pass', 'launch'], icon: 'star', color: '#8f86c9', far: 99 },
  { id: 'weatheralerts', name: 'Weather alerts', group: 'Harbor & sky', on: true, events: ['weather-alert', 'flood', 'lightning', 'emergency-alert'], icon: 'alert', color: '#c9574d', far: 99 },
  { id: 'radar', name: 'Precipitation radar', group: 'Harbor & sky', on: false, icon: 'cloud', color: '#5b93c9', far: 99 },
  { id: 'cameras', name: 'Public webcams', group: 'Harbor & sky', on: true, kinds: ['camera'], icon: 'camera', color: '#4f5a63', far: 5 },
  { id: 'roads', name: 'Closures & incidents', group: 'Streets', on: true, events: ['traffic', 'road-closure', 'snow-emergency', 'flight-delay'], icon: 'cone', color: '#d9772b', far: 6 },
  { id: 'speed', name: 'Observed road speeds', group: 'Streets', on: true, kinds: ['roadsegment', 'sign'], icon: 'car', color: '#9a9a4d', far: 99 },
  { id: 'construction', name: 'Street work & construction', group: 'Streets', on: false, events: ['construction', 'public-works'], icon: 'cone', color: '#c9a23f', far: 3.2 },
  { id: 'bikes', name: 'Bike share docks', group: 'Streets', on: true, kinds: ['bikeshare'], icon: 'bike', color: '#2f7fc1', far: 1.4 },
  { id: 'ev', name: 'EV charging & parking', group: 'Streets', on: false, kinds: ['ev', 'parking'], events: ['parking', 'street-cleaning'], icon: 'bolt', color: '#4a9a6a', far: 3.5 },
  { id: 'crashes', name: 'Past crashes', group: 'Streets', on: false, events: ['crash'], icon: 'dot', color: '#a35b4d', far: 5, note: 'historical' },
  { id: 'counters', name: 'Bike & traffic counters', group: 'Streets', on: false, kinds: ['sensor'], icon: 'dot', color: '#7f8a5d', far: 5, sources: /count/ },
  { id: 'sports', name: 'Games & matches', group: 'City life', on: true, events: ['sports'], icon: 'ball', color: '#c9574d', far: 16 },
  { id: 'stage', name: 'Concerts, theater & film', group: 'City life', on: true, events: ['concert', 'theater', 'film', 'fireworks', 'parade', 'festival'], icon: 'note', color: '#b0568f', far: 6 },
  { id: 'culture', name: 'Museums, talks & campus', group: 'City life', on: false, events: ['museum', 'lecture', 'university'], icon: 'book', color: '#6f7fb8', far: 4 },
  { id: 'community', name: 'Neighborhood events & markets', group: 'City life', on: false, events: ['community', 'market', 'demonstration', 'news', 'other'], icon: 'flag', color: '#5f9a7a', far: 4, notSources: /osm|^court-/ },
  { id: 'venues', name: 'Venues', group: 'City life', on: true, kinds: ['venue'], icon: 'venue', color: '#8a6f5a', far: 1.5 },
  { id: 'art', name: 'Public art', group: 'City life', on: false, kinds: ['art'], icon: 'art', color: '#b88a4d', far: 3 },
  { id: '311', name: '311 requests', group: 'City life', on: false, events: ['311'], icon: 'dot', color: '#4f8fb8', far: 5 },
  { id: 'dev', name: 'Development & permits', group: 'City life', on: false, events: ['development', 'permit', 'business'], icon: 'crane', color: '#b8864d', far: 5 },
  { id: 'meetings', name: 'Public meetings', group: 'City life', on: false, events: ['public-meeting'], icon: 'gavel', color: '#6d6f7a', far: 8 },
  { id: 'courts', name: 'Court rulings', group: 'City life', on: false, events: ['news'], icon: 'gavel', color: '#7a6a8f', far: 8, sources: /^court-/ },
  { id: 'outages', name: 'Outages & water mains', group: 'City life', on: true, events: ['power-outage', 'water-main', 'internet-outage'], icon: 'bolt', color: '#d98a2b', far: 14 },
  { id: 'safety', name: 'Published safety reports', group: 'City life', on: false, events: ['crime-report', 'fire-report'], icon: 'dot', color: '#7a7f88', far: 30, note: 'historical' },
  { id: 'wildlife', name: 'Wildlife sightings', group: 'Nature', on: false, kinds: ['wildlife'], events: ['wildlife'], icon: 'bird', color: '#5f8f4d', far: 12 },
  { id: 'air-sensors', name: 'Weather & environment sensors', group: 'Nature', on: false, kinds: ['sensor'], events: ['water-quality', 'air-quality', 'earthquake'], icon: 'sensor', color: '#5f9a9a', far: 24, notSources: /count/ },
  { id: 'infra', name: 'Internet & radio', group: 'World', on: false, kinds: ['radio', 'satellite', 'place', 'other'], events: ['other'], icon: 'sensor', color: '#7a6fb0', far: 24, sources: /./ },
];
// a city may call a layer by its own name, move a group, add a note, or leave a layer out
for (const l of LAYERS) {
  const n = CITY.text?.layers?.[l.id]; if (n) l.name = n;
  const g = CITY.text?.groups?.[l.group]; if (g) l.group = g;
  const note = CITY.text?.layerNotes?.[l.id]; if (note) l.note = note;
}
const omit = new Set(CITY.text?.omitLayers ?? []);
if (omit.size) for (let i = LAYERS.length - 1; i >= 0; i--) if (omit.has(LAYERS[i].id)) LAYERS.splice(i, 1);

const LAYER_BY_ID = new Map<string, Layer>();
const eMap = new Map<string, Layer[]>(), vMap = new Map<string, Layer[]>();
const eDirect = new Map<string, Layer>(), vDirect = new Map<string, Layer>();

function rebuildLayerMaps() {
  LAYER_BY_ID.clear(); eMap.clear(); vMap.clear(); eDirect.clear(); vDirect.clear();
  for (let i = 0; i < LAYERS.length; i++) {
    const l = LAYERS[i];
    LAYER_BY_ID.set(l.id, l);
    if (l.kinds) {
      for (let j = 0; j < l.kinds.length; j++) {
        const k = l.kinds[j];
        let arr = eMap.get(k);
        if (!arr) eMap.set(k, (arr = []));
        arr.push(l);
      }
    }
    if (l.events) {
      for (let j = 0; j < l.events.length; j++) {
        const k = l.events[j];
        let arr = vMap.get(k);
        if (!arr) vMap.set(k, (arr = []));
        arr.push(l);
      }
    }
  }
  for (const [k, ls] of eMap) if (ls.length === 1 && !ls[0].sources && !ls[0].notSources) eDirect.set(k, ls[0]);
  for (const [k, ls] of vMap) if (ls.length === 1 && !ls[0].sources && !ls[0].notSources) vDirect.set(k, ls[0]);
}
rebuildLayerMaps();

function choose(ls: Layer[] | undefined, src: string): Layer | undefined {
  if (!ls) return undefined;
  for (let i = 0; i < ls.length; i++) {
    const l = ls[i];
    if ((!l.sources || l.sources.test(src)) && (!l.notSources || !l.notSources.test(src))) return l;
  }
  return undefined;
}
export const layerOfEntity = (e: Entity): Layer | undefined => eDirect.get(e.kind) ?? choose(eMap.get(e.kind), e.source);
export const layerOfEvent = (e: CityEvent): Layer | undefined => vDirect.get(e.kind) ?? choose(vMap.get(e.kind), e.source);
const KEY = 'lb.layers';
try { const s = JSON.parse(localStorage.getItem(KEY) ?? '{}'); for (const l of LAYERS) if (l.id in s) l.on = !!s[l.id]; } catch { /* private mode */ }
export const layer = (id: string): Layer => LAYER_BY_ID.get(id)!;
/** A layer that arrives after start (a baked overlay): placed before the last group, with the choice the visitor saved for it. */
export function addLayer(l: Layer) {
  if (LAYER_BY_ID.has(l.id)) return;
  try { const s = JSON.parse(localStorage.getItem(KEY) ?? '{}'); if (l.id in s) l.on = !!s[l.id]; } catch { /* private mode */ }
  const i = LAYERS.findIndex((x) => x.group === 'World');
  LAYERS.splice(i < 0 ? LAYERS.length : i, 0, l);
  rebuildLayerMaps();
}
export const saveLayers = () => { try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(LAYERS.map((l) => [l.id, l.on])))); } catch { /* ignore */ } };
