<p align="center"><img src="docs/assets/logo.svg" alt="Living Bratislava mark" width="88" height="88"></p>

<h1 align="center">Living Bratislava</h1>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/badge/node-22.12%2B-0f766e?style=flat-square&amp;logo=node.js&amp;logoColor=white" alt="Node 22.12+"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Three.js-0.187%20WebGL%202-0a193c?style=flat-square&amp;logo=threedotjs&amp;logoColor=white" alt="Three.js 0.187 WebGL 2"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/TypeScript-7.0-2e4d86?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript 7.0"></a>
  <a href="cities/bratislava/DATA_SOURCES.md"><img src="https://img.shields.io/badge/open%20data-zero%20API%20keys-15803d?style=flat-square" alt="Zero API keys required"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0ea5e9?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <b>A live 3D miniature of Bratislava on the Danube that runs on the real city's open data.</b><br>
  Baked 35 MB Slovakia 3D tile pack + 19 keyless Bratislava feeds (ADS-B, Danube AIS, DPB transit, 640 bikeshare docks, 23 bridge counters, SHMÚ &amp; CAMS) over 1 Hz SSE.
</p>

<p align="center">
  <a href="#what-runs-live">What Runs Live</a> &#183;
  <a href="#architecture">Architecture</a> &#183;
  <a href="#run-it">Run It</a> &#183;
  <a href="#bratislava-plug-in">Bratislava Plug-in</a> &#183;
  <a href="ARCHITECTURE.md">Engine Docs</a> &#183;
  <a href="cities/bratislava/DATA_SOURCES.md">Data Sources</a> &#183;
  <a href="docs/IMPROVEMENT_LOOPS.md">50 Improvement Loops</a> &#183;
  <a href="cities/bratislava/DEPLOY.md">Deploy</a>
</p>

<p align="center"><img src="docs/assets/architecture.svg" alt="Living Bratislava architecture: Slovakia OSM, Overture, Terrarium DEM, and DPB GTFS feed the offline Python tile baker (35 MB binary tiles), while keyless live Bratislava feeds flow into the Node server, SQLite store, and city rules, streaming 1 Hz SSE deltas to the Three.js WebGL 2 3D twin" width="880"></p>

---

![Living Bratislava at night over the Danube](cities/bratislava/static/media/social.jpg)

Not affiliated with or endorsed by the City of Bratislava, DPB, SHMÚ, Slovnaft BAjk, WhiteBikes, or nextbike. Not for navigation.

**A live 3D miniature of Bratislava on the Danube that runs on the real city's open data.** Built as an experiment exploring how fast modern AI can build and optimize a real-time 3D city twin. Forked from [Living DC](https://github.com/asbadatala/living-dc) by Ankit Badatala and built on [Living Boston](https://github.com/RealMithrandir/living-boston) by Philip Anderson. Part of [Living World](https://world.pja.fyi).

| Daytime: Castle, Most SNP UFO, Incheba & 3D Traffic | Downtown: Eurovea 168 m, Sky Park & Most Apollo |
|---|---|
| ![Living Bratislava daytime](cities/bratislava/static/media/poster.jpg) | ![Eurovea and Sky Park](cities/bratislava/static/media/skyline.jpg) |

## What runs live

<p align="center"><img src="docs/assets/features.svg" alt="Living Bratislava feature cards: 35 MB baked 3D Bratislava tiles, live BTS airspace and Danube AIS vessels, DPB transit and 640 bikeshare docks with 23 bridge counters, 10 SHMU Danube gauges and CAP weather warnings, custom Three.js WebGL 2 shaders with Danube water reflection, and pluggable multi-city architecture" width="880"></p>

With **no API keys at all**, Living Bratislava renders:
- **3D Bratislava** baked from OpenStreetMap (Slovakia), Overture Maps buildings & water, AWS Terrarium elevation (Little Carpathians, Castle Hill, Devín, Danube basin), custom procedural/baked landmarks (Bratislava Castle, Most SNP UFO, Most Apollo, Slovak Radio pyramid, Sky Park, SND, Kamzík, Slavín, Devín, Danubiana, Port Cranes), and official Bratislava Open Data / DPB GTFS tram, trolleybus, and bus lines.
- **Live aircraft** around M. R. Štefánik Airport (`LZIB` / `BTS`) and the Vienna (`LOWW` / `VIE`) corridor (`adsb.fi` / `adsb.lol`).
- **Live riverboats on the Danube** via Open Waters AIS with European inland waterway & MID flag classification.
- **640 bikeshare stations & 23 multimodal counters** across **Slovnaft BAjk** (`98` docks), **WhiteBikes** (`96` stands), **nextbike Bratislava** (`446` stations), and `data.bratislava.sk` ArcGIS cycling, pedestrian, and motor-vehicle counters, plus PAAS EV charging and 2024–2025 barrier-free street reconstructions.
- **Danube, Morava & Little Danube hydrology** — `10` SHMÚ river gauges via Pegelalarm with stage rate-of-change and 1st–3rd flood degrees, paired with `4` Copernicus GloFAS v4 river discharge points (`m³/s` and 5-day peak outlook).
- **Weather, microclimate, radar & SHMÚ warnings** via SHMÚ ALADIN (`4.5 km` model), Open-Meteo (including 6-zone Carpathian-vs-Old Town urban heat & soil microclimate), RainViewer European radar, and Meteoalarm Slovakia (CAP 1.2 Atom).
- **Air quality, seismology, wildlife, civic notices & cultural events** via 8-borough Copernicus CAMS EAQI/pollen, Sensor.Community, Euro-Med EMSC + USGS earthquakes, GFZ GEOFON (`SK-ZST` Železná Studnička), iNaturalist, 4 Slovak news RSS feeds, 6 Bratislava borough civic RSS feeds, and Visit Bratislava / BKIS events snapped to **60 curated venues**.

## Architecture

The plug-in city architecture separates the generic WebGL 2 + Node SSE engine (`shared/`, `server/`, `web/`, `tools/`) from city-specific geodata, feed adapters, observation rules, and venues (`cities/bratislava/`). Pre-baked binary tiles (`SNORM16×4` + `UNORM8×4`, 12-byte vertices compressed with delta, zigzag, and byte-plane gzip) decode in a Web Worker in ~0.2 ms per tile, while `server/` polls live feeds into `better-sqlite3` and streams `1 Hz` delta frames over Server-Sent Events. See [`ARCHITECTURE.md`](ARCHITECTURE.md) for shader, tile-format, and LOD details, and [`docs/IMPROVEMENT_LOOPS.md`](docs/IMPROVEMENT_LOOPS.md) for the 50 benchmarked data & performance loops (`L01`–`L50`).

## Run it

<p align="center"><img src="docs/assets/flow.svg" alt="Living Bratislava runtime flow: bake or fetch the 35 MB Slovakia 3D tile pack, poll keyless Bratislava feeds, correlate observations in SQLite and rules.ts, stream 1 Hz SSE deltas, and render the live Three.js WebGL 2 city twin" width="880"></p>

Needs Node 22.12 or newer (20.19+ also works).

```sh
git clone https://github.com/backyMacky/my-bratislava && cd my-bratislava
npm install
sh tools/get-city.sh           # download pre-baked 35 MB Bratislava 3D tiles (pinned in cities/bratislava/tiles.conf)
npm run dev                    # http://127.0.0.1:5173
```

To rebuild the tile pack yourself from Slovakia OSM + Overture + Terrarium + DPB GTFS, run `CITY=bratislava npm run bake`. For one-command cloud deployment (Fly.io, Railway/Render, Docker/Hetzner), see [`cities/bratislava/DEPLOY.md`](cities/bratislava/DEPLOY.md).

Bratislava is the default city. Click **Tour** at the left of the toolbar for the guided flight over Bratislava Castle, Most SNP (UFO Tower), Eurovea & Sky Park, Slovak Radio, BTS airport, and the Danube.

DC and Boston remain in the tree:

```sh
CITY=dc npm run dev
CITY=boston npm run dev
```

### API keys (optional)

Copy `.env.example` to `.env` to turn on extra feeds:

| Key | What it adds | Get one |
|---|---|---|
| `TOMTOM_API_KEY` | Live traffic speeds on Bratislava roads | [developer.tomtom.com](https://developer.tomtom.com/) |
| `HERE_API_KEY` | Alternative live traffic speeds | [developer.here.com](https://developer.here.com/) |
| `OPENWATERS_TOKEN` | Higher AIS limits on the Danube | [openwaters.io](https://openwaters.io/) |
| `EBIRD_API_KEY` | Recent bird sightings | [ebird.org/api/keygen](https://ebird.org/api/keygen) |

Every source is documented in [`cities/bratislava/DATA_SOURCES.md`](cities/bratislava/DATA_SOURCES.md).

## Bratislava plug-in

| Path | Purpose |
|------|---------|
| `cities/bratislava/city.json` | Centre (Hlavné námestie), bounds, `LZIB` airport, views, landmarks, neighbourhoods, and Tour (`showcase`) |
| `cities/bratislava/bake.json` | Slovakia Geofabrik OSM extract, DPB static GTFS, material mix, and landmark heights |
| `cities/bratislava/adapters/` | 15 live Bratislava adapter modules across `env/`, `transit/`, `roads/`, `civic/`, and `culture/` |
| `cities/bratislava/rules.ts` | Single-source and cross-source Bratislava intelligence rules (hydrology, inversion, bikeshare, BTS ops, venues) |
| `cities/bratislava/venues.json` | 60 curated Bratislava cultural, civic, academic, and sport venues with Slovak diacritic stem matching |
| `cities/bratislava/boot.svg` | Loading-screen skyline (Kamzík, Castle, St. Martin's, Most SNP UFO, Slovak Radio, Eurovea) |
| `cities/bratislava/registry/sources.json` | Machine-checked registry records for all 19 Bratislava data sources |
| `cities/bratislava/DATA_SOURCES.md` | Human-readable summary of baked and live Bratislava sources |
| `docs/IMPROVEMENT_LOOPS.md` | Engineering ledger for Improvement Loops `L01`–`L50` |

## Provenance & history

The Forgejo mirror keeps clean snapshots and PR updates of the codebase. For the full upstream lineage and commit history:
- **GitHub fork (full Bratislava commit history)**: [`backyMacky/my-bratislava`](https://github.com/backyMacky/my-bratislava)
- **Upstream engine**: [`asbadatala/living-dc`](https://github.com/asbadatala/living-dc)

## Licence

MIT — see [LICENSE](LICENSE) (Living Boston contributors, Ankit Badatala, and Living Bratislava contributors).
