# Improvement loops (L01–L50)

This is the engineering ledger for the 50 improvement loops landed on `main` in December 2026. Each loop is one hypothesis-driven change: a measured baseline or defect, one change, and a verified metric or live probe. An independent verifier reviewed every slice before it was integrated. `verifier-data` reviewed the data tracks and `verifier-perf` reviewed the performance tracks.

| Track | Loops | Author | Scope | Verifier | Landed commit |
|---|---|---|---|---|---|
| A. Bratislava environment, hydrology, weather & civic feeds | L01–L10 | `ba-feeds-a` | `cities/bratislava/adapters/{env,culture/news.ts,civic}` | verifier-data | `76fd0a9` |
| B. Bratislava transit, mobility, venues & intelligence rules | L11–L20 | `ba-feeds-b` | `cities/bratislava/adapters/{transit,roads,culture/events-*}`, `rules.ts`, `venues.json` | verifier-data | _pending_ |
| C. Shared engine data adapters | L21–L30 | `shared-feeds` | `server/src/adapters/**` | verifier-data | _pending_ |
| D. Server core & intelligence engine performance | L31–L40 | `server-perf` | `server/src/core/**`, `server/src/intel/engine.ts` | verifier-perf | _pending_ |
| E. Web client rendering & UI performance | L41–L50 | `web-perf` | `web/src/**` | verifier-perf | _pending_ |

Shared metadata (`cities/bratislava/registry/sources.json`, `cities/bratislava/DATA_SOURCES.md`, `cities/bratislava/tests/bratislava.test.ts`, and this file) is maintained by the integrator.

---

## Track A: Bratislava environment, hydrology, weather & civic feeds (L01–L10)

Commit `76fd0a946b60187a74104ed95f4f36f69e4ca0c7`. Tests: `cities/bratislava/tests/feeds-env-civic.test.ts` (15 tests). The verifier ran every adapter live through a stub context, and every one answered HTTP 200 with Bratislava data. Review found two defects (L02 used ASCII-only `\b` boundaries around Slovak letters and missed Slovak declensions, and the L03 stage rate flickered between polls), and both were fixed before approval.

| Loop | Track | Target file(s) | Baseline / problem | Change implemented | Verified metric / probe result |
|---|---|---|---|---|---|
| **L01** | A | `cities/bratislava/adapters/culture/news.ts` | 4 RSS outlets polled independently, with no fault isolation, no cross-outlet de-duplication of wire stories, no hex entity decoding, and tracking parameters left in links. | Coalesced `Promise.allSettled` batch fetch (10 s timeout, 10-min coalescing over the 4 feed keys), single-pass CDATA/hex/decimal/named entity decoder, UTM/fbclid URL canonicalization, Jaccard wire-story de-duplication across outlets. | All 4 feeds HTTP 200 in **296 ms** parallel wall time, and the other 3 outlets' polls cost **0 ms** (coalesced). 53 de-duplicated headlines. |
| **L02** | A | `cities/bratislava/adapters/culture/news.ts` | News events carried no `lat`/`lon`/`place`, so clearly local stories never appeared on the map. | Conservative Slovak/English gazetteer (`geoTagBratislavaHeadline`) for 16 landmarks and 17 boroughs, with Unicode-aware boundaries `(?<![\p{L}\p{N}])…(?![\p{L}\p{N}])`, Slovak declensions (including the shortened forms *Devínska Nová Ves* and *Devínsku Novú Ves*), and multi-borough stories left untagged. | Tests pin Čunovo, Železná studnička, a bare trailing "Lamač", and the nominative, accusative and locative forms of Devínska Nová Ves. *Lamačská cesta*, *Devínska cesta* and *Račianske mýto* produce no false tag. |
| **L03** | A | `cities/bratislava/adapters/env/danube.ts` | Only 3 stations, no NaN/spike/staleness guards, no 3rd flood degree, no stage rate of change. | 10 in-bounds SHMÚ gauges (adds Devín-Lom, Rusovce, Čunovo, Hamuliakovo, Mosoni Danube, Vydrica, Račiansky potok), 1st/2nd/3rd flood degree (650/750/850 cm at Bratislava), `rateCmPerHr` taken from the last two distinct samples so it persists across polls, outlier guard (−150..1500 cm) and 48 h staleness guard. | Live HTTP 200 in **210 ms**: **10/10 gauges** active. Danube at Bratislava 361 cm (falling, `floodDegree: 0`). Repeated-payload test keeps `rateCmPerHr` at 12 cm/h. |
| **L04** | A | `cities/bratislava/adapters/env/air-quality.ts` | 5 boroughs. `Number(null)` turned missing values into 0. No SO₂/CO/dust/AOD/pollen. Store was rewritten even when the CAMS hour hadn't changed. | 8 boroughs (adds Devínska Nová Ves, Podunajské Biskupice, Rusovce), null-safe parser, SO₂, CO, dust, AOD, 5-species pollen and dominant pollutant, memoized hourly run signature. | Live HTTP 200 in **183 ms**: **8/8 boroughs**, EAQI 50 (Moderate), dominant PM2.5. An unchanged repeat poll makes **0 store writes**. |
| **L05** | A | `cities/bratislava/adapters/env/alerts.ts` | Multi-pass backtracking regexes over the 287 KB national CAP feed. `end === now` warnings lingered. Bilingual duplicates. Every alert stacked on the city centre. | Zero-backtracking `indexOf` CAP 1.2 scanner that skips non-Bratislava districts early, strict `end <= now` and 48 h onset window, bilingual `cap:identifier` de-duplication preferring English, lightning/flood/weather-alert classification, district coordinates for SK101–SK108. | 287,392 B / 189 entries parsed in **1.16 ms** (**1.5× faster**). **8 active/upcoming Bratislava Region alerts**, each placed at its district. |
| **L06** | A | `cities/bratislava/adapters/env/shmu-aladin.ts` | 4 stations polled serially (4 × RTT). No wind direction, snow, elevation or feels-like. A station was dropped on a transient 429. | Parallel `Promise.allSettled`, physical-range and stale-model validation, WMO wind-chill `feelsLikeC`, 8-point wind cardinal, 1 h snow, station elevation, and a bounded 4-station 2 h fallback cache (`staleFallback`). | **4/4 stations** in **252 ms** in parallel (vs ~900 ms serially). A simulated HTTP 429 keeps the station's last reading. |
| **L07** | A | `cities/bratislava/adapters/env/radar.ts` | The same 10-min RainViewer frame was re-emitted on every 5-min poll. The code assumed `radar.past` was ordered and had no host/path allowlist. | `selectRadarFrame` picks the newest valid frame, strict HTTPS `*.rainviewer.com` origin and safe-path guard, optional `nowcastUrl`, Web Mercator bounds containment check, `frameKey` memoization. | Live HTTP 200 in **98 ms**. The z8/140/88 tile covers the Bratislava bounds. A repeat poll on an unchanged frame makes **0 env writes**. |
| **L08** | A | `cities/bratislava/adapters/env/ba-danube-discharge.ts` *(new)* | Pegelalarm's Slovak gauges give stage only: no discharge (m³/s) and no multi-day flood-wave outlook. | New zero-key Copernicus GloFAS v4 adapter `bratislava-danube-discharge` (CC BY 4.0) covering the Danube (Devín Gate, Bratislava, Čunovo) and the Morava at Devín: % of seasonal median, 5-day forecast peak, `danubeDischarge` env reading. | Live HTTP 200 in **97 ms**: **4/4 points**. Danube at Bratislava **2,196.9 m³/s** (100% of median). Morava **95.6 m³/s**. |
| **L09** | A | `cities/bratislava/adapters/env/ba-microclimate.ts` *(new)* | No soil moisture, soil temperature, irradiance, VPD, or urban-vs-hilltop heat gradient across Bratislava's relief. | New zero-key Open-Meteo adapter `bratislava-microclimate` (CC BY 4.0) with 6 zones from Kamzík Forest to the Rusovce floodplain, `urbanHeatDeltaC`, and 15-min memoization. | Live HTTP 200 in **103 ms**: **6/6 zones**. Staré Mesto 2.2 °C vs Kamzík 0.3 °C (**+1.9 °C** urban delta). Soil moisture 0.292 m³/m³. |
| **L10** | A | `cities/bratislava/adapters/civic/borough-notices.ts` *(new)* | No municipal or borough civic notices on the map. | New zero-key RSS adapter `bratislava-borough-civic` covering 6 Miestne úrady (Staré Mesto, Petržalka, Nové Mesto, Karlova Ves, Lamač, Vajnory), fetched in parallel, with GDPR filtering of personal *úradná tabuľa* mail notices, filing-code stripping, `redact()`, and town-hall pins. | All 6 feeds HTTP 200 in **449 ms**. **29 geo-tagged civic announcements**, **0** personal notices leaked. |

---

## Track B: Bratislava transit, mobility, venues & intelligence rules (L11–L20)

_Pending verifier approval._

---

## Track C: Shared engine data adapters (L21–L30)

_Pending verifier approval._

---

## Track D: Server core & intelligence engine performance (L31–L40)

_Pending verifier approval._

---

## Track E: Web client rendering & UI performance (L41–L50)

_Pending verifier approval._

---

## Registry & documentation changes made by the integrator

- **New sources registered** in `cities/bratislava/registry/sources.json`: `bratislava-danube-discharge` (L08), `bratislava-microclimate` (L09), `bratislava-borough-civic` (L10).
- **Upgraded source metadata**: `danube-gauges` (L03), `bratislava-air-quality` (L04), `meteoalarm-sk` (L05), `shmu-aladin` (L06), `radar` (L07), and the 4 news feeds (L01/L02).
- **City-level assertions** added to `cities/bratislava/tests/bratislava.test.ts`: every Bratislava adapter record must be zero-key, integrated, HTTP-200-tested and point at an existing file, the loop-added sources must be registered and loadable, and every local feed must poll no faster than every 4 s.
