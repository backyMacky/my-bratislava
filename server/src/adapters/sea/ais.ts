import WebSocket from 'ws';
import { defineAdapter, ts } from '../../core/adapter.ts';
import type { Entity } from '../../../../shared/model.ts';
import { claim, clean, getFleet, inSeaBounds, MAX_AIS_AGE_MS, normalizeMmsi, parseOpenWatersFeatures, SEA, type Fix } from './_ais.ts';

const [S, W, N, E] = SEA;
const dims = (d: any) => d ? { length: (d.A ?? 0) + (d.B ?? 0) || undefined, beam: (d.C ?? 0) + (d.D ?? 0) || undefined } : {};

/** Live AIS from volunteer shore stations over a websocket. */
const aisstream = defineAdapter({
  id: 'aisstream',
  intervalMs: 30e3,
  staleAfterMs: 5 * 60e3,
  requires: ['AISSTREAM_API_KEY'],
  stream: (ctx) => new Promise<void>((resolve, reject) => {
    const fleet = getFleet('aisstream', ctx), out = new Map<string, Entity>();
    let last = Date.now(), subscribed = false;
    const ws = new WebSocket('wss://stream.aisstream.io/v0/stream', { perMessageDeflate: true, handshakeTimeout: 15e3, maxPayload: 1 << 20 });
    const end = (e?: Error) => { clearInterval(tick); ctx.signal.removeEventListener('abort', stop); ws.removeAllListeners(); ws.on('error', () => {}); ws.terminate(); fleet.save(true); e ? reject(e) : resolve(); };
    const stop = () => end();
    const tick = setInterval(() => {
      if (out.size) { ctx.upsertEntities([...out.values()]); out.clear(); }
      fleet.save();
      if (Date.now() - last > 5 * 60e3) end(new Error('no AIS messages for 5 minutes'));
    }, 2000);
    ctx.signal.addEventListener('abort', stop);
    ws.on('open', () => ws.send(JSON.stringify({
      APIKey: ctx.secret('AISSTREAM_API_KEY'), BoundingBoxes: [[[S, W], [N, E]]],
      FilterMessageTypes: ['PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport', 'ShipStaticData', 'StaticDataReport'],
    })));
    ws.on('error', (e) => end(new Error('aisstream: ' + e.message)));
    ws.on('close', (code) => end(new Error(`aisstream closed (${code})${subscribed ? '' : ' before accepting the subscription'}`)));
    ws.on('message', (raw) => {
      let m: any; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.error) return end(new Error('aisstream: ' + String(m.error).slice(0, 120)));
      const now = Date.now();
      last = now; subscribed = true; ctx.alive();
      if (!m.MetaData || !m.Message) return;
      const meta = m.MetaData, b = m.Message[m.MessageType]; if (!b || b.Valid === false) return;
      const mmsi = normalizeMmsi(meta.MMSI ?? b.UserID); if (!mmsi) return;
      const t = Math.min(ts(String(meta.time_utc ?? '').replace(/^(\S+) (\d\d:\d\d:\d\d)(\.\d{1,3})?\d* .*$/, '$1T$2$3Z')) ?? now, now);
      if (m.MessageType === 'ShipStaticData') fleet.learn(mmsi, { name: clean(b.Name), type: b.Type, ...dims(b.Dimension), dest: clean(b.Destination), call: clean(b.CallSign), imo: b.ImoNumber, draught: b.MaximumStaticDraught }, now);
      else if (m.MessageType === 'StaticDataReport') {
        if (b.ReportA?.Valid) fleet.learn(mmsi, { name: clean(b.ReportA.Name) }, now);
        if (b.ReportB?.Valid) fleet.learn(mmsi, { type: b.ReportB.ShipType, call: clean(b.ReportB.CallSign), ...dims(b.ReportB.Dimension) }, now);
      } else {
        if (!inSeaBounds(b.Latitude, b.Longitude)) return;
        if (m.MessageType === 'ExtendedClassBPositionReport') fleet.learn(mmsi, { name: clean(b.Name), type: b.Type, ...dims(b.Dimension) }, now);
        else if (!fleet.statics.get(mmsi)?.name && clean(meta.ShipName)) fleet.learn(mmsi, { name: clean(meta.ShipName) }, now);
        const fix: Fix = { mmsi, lat: b.Latitude, lon: b.Longitude, sog: b.Sog, cog: b.Cog, hdg: b.TrueHeading, nav: m.MessageType === 'PositionReport' ? b.NavigationalStatus : undefined, t };
        const e = fleet.entity(fix);
        if (e && claim(mmsi, 'aisstream', t)) out.set(e.id, e);
      }
    });
  }),
});

/** AISHub: the pooled feed available to people who contribute a receiver. One request per minute at most. */
const aishub = defineAdapter({
  id: 'aishub',
  intervalMs: 90e3,
  requires: ['AISHUB_USERNAME'],
  async poll(ctx) {
    const q = new URLSearchParams({ username: ctx.secret('AISHUB_USERNAME')!, format: '1', output: 'json', compress: '0', interval: '30', latmin: String(S), latmax: String(N), lonmin: String(W), lonmax: String(E) });
    const d = await ctx.json('https://data.aishub.net/ws.php?' + q), head = d?.[0];
    if (!head || head.ERROR) throw new Error('AISHub: ' + String(head?.ERROR_MESSAGE ?? 'unexpected response').slice(0, 120));
    const fleet = getFleet('aishub', ctx), bestFixes = new Map<string, Fix>(), now = Date.now();
    for (const v of d[1] ?? []) {
      const lat = +v.LATITUDE, lon = +v.LONGITUDE;
      if (!inSeaBounds(lat, lon)) continue;
      const mmsi = normalizeMmsi(v.MMSI), rawT = ts(v.TIME);
      if (!mmsi || !rawT) continue;
      const t = Math.min(rawT, now);
      if (now - t > MAX_AIS_AGE_MS) continue;
      fleet.learn(mmsi, { name: clean(v.NAME), type: +v.TYPE || undefined, length: (+v.A + +v.B) || undefined, beam: (+v.C + +v.D) || undefined, dest: clean(v.DEST), call: clean(v.CALLSIGN), imo: +v.IMO || undefined, draught: +v.DRAUGHT || undefined }, now);
      const prev = bestFixes.get(mmsi);
      if (!prev || t >= prev.t) bestFixes.set(mmsi, { mmsi, lat, lon, sog: +v.SOG, cog: +v.COG, hdg: +v.HEADING, nav: v.NAVSTAT == null ? undefined : +v.NAVSTAT, t });
    }
    const list: Entity[] = [];
    for (const [mmsi, fix] of bestFixes) {
      const e = fleet.entity(fix);
      if (e && claim(mmsi, 'aishub', fix.t)) list.push(e);
    }
    fleet.save(true);
    ctx.setEntities(list);
  },
});

/** Open Waters AIS: a snapshot of every vessel heard by volunteer receivers, coastal authorities and partner networks.
 *  Free for personal use and readable without an account; a personal token (optional) raises the limits. */
const openwaters = defineAdapter({
  id: 'openwaters',
  intervalMs: 20e3,
  optional: ['OPENWATERS_TOKEN'],
  async poll(ctx) {
    const key = ctx.secret('OPENWATERS_TOKEN');
    const d = await ctx.json(`https://ais.openwaters.io/v1/vessels?bbox=${S},${W},${N},${E}&max_age=60m&kind=vessel`, key ? { headers: { authorization: 'Bearer ' + key } } : undefined);
    if (d?.type !== 'FeatureCollection' || !Array.isArray(d.features)) throw new Error('Open Waters: unexpected response');
    const fleet = getFleet('openwaters', ctx);
    const list = parseOpenWatersFeatures(d.features, fleet, Date.now());
    fleet.save();
    ctx.setEntities(list);
  },
});

export default [aisstream, aishub, openwaters];
