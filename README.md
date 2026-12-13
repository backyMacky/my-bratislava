# Living Bratislava

![Living Bratislava at night over the Danube](cities/bratislava/static/media/social.jpg)

Not affiliated with or endorsed by the City of Bratislava, DPB, SHMÚ, or Slovnaft BAjk. Not for navigation.

**A live 3D miniature of Bratislava on the Danube that runs on the real city's open data.** Built as a fun experiment exploring how fast modern AI can build a real-time 3D city twin. Forked from [Living DC](https://github.com/asbadatala/living-dc) by Ankit Badatala and built on [Living Boston](https://github.com/RealMithrandir/living-boston) by Philip Anderson. Part of [Living World](https://world.pja.fyi).

| Daytime: Castle, Most SNP UFO, Incheba & 3D Traffic | Downtown: Eurovea 168 m, Sky Park & Most Apollo |
|---|---|
| ![Living Bratislava daytime](cities/bratislava/static/media/poster.jpg) | ![Eurovea and Sky Park](cities/bratislava/static/media/skyline.jpg) |

## What runs live

With **no API keys at all**, Living Bratislava renders:
- **3D Bratislava** baked from OpenStreetMap (Slovakia), Overture Maps buildings & water, AWS Terrarium elevation (Little Carpathians, Castle Hill, Devín, Danube basin), and official Bratislava Open Data / DPB GTFS tram, trolleybus, and bus lines.
- **Live aircraft** around M. R. Štefánik Airport (`LZIB` / `BTS`) and the Vienna corridor (`adsb.fi` / `adsb.lol`).
- **Live riverboats on the Danube** via Open Waters AIS.
- **Slovnaft BAjk** bikeshare stations (98 docks via CityBikes v2 API).
- **Danube & Little Danube river gauges** (Bratislava `5140-sk`, Devín `5127-sk`, Malé Pálenisko `5150-sk` — Slovakia Ministry of Environment / SHMÚ via Pegelalarm).
- **Weather, sky & SHMÚ warnings** via Open-Meteo and Meteoalarm Slovakia (CAP 1.2 Atom).
- **Air quality sensors, wildlife & local news** via Sensor.Community, iNaturalist, and Slovak RSS feeds.

## Run it

Needs Node 22.12 or newer (20.19+ also works).

```sh
git clone https://github.com/backyMacky/my-bratislava && cd my-bratislava
npm install
sh tools/get-city.sh           # download pre-baked 35 MB Bratislava 3D tiles (pinned in cities/bratislava/tiles.conf)
npm run dev                    # http://localhost:5173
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
| `cities/bratislava/adapters/` | Live feeds: Slovnaft BAjk, Danube river gauges, SHMÚ Meteoalarm warnings, Slovak RSS news |
| `cities/bratislava/rules.ts` | Bratislava observations (BTS/VIE aircraft, Danube flood stages, weather, bikeshare) |
| `cities/bratislava/venues.json` | 32 curated Bratislava venues (SND, Reduta, Tehelné pole, TIPOS Aréna, Incheba, etc.) |
| `cities/bratislava/boot.svg` | Loading-screen skyline (Kamzík, Castle, St. Martin's, Most SNP UFO, Slovak Radio, Eurovea) |
| `cities/bratislava/registry/sources.json` | Source records for all Bratislava feeds |
| `cities/bratislava/DATA_SOURCES.md` | Summary of baked and live Bratislava sources |

## Provenance & history

The Forgejo mirror keeps a clean single-commit snapshot of the current codebase. For the full commit history (starting from the initial Bratislava plug-in commit `7c9ccae`) and upstream lineage:
- **GitHub fork (full Bratislava commit history)**: [`backyMacky/my-bratislava`](https://github.com/backyMacky/my-bratislava)
- **Upstream engine**: [`asbadatala/living-dc`](https://github.com/asbadatala/living-dc)

## Licence

MIT — see [LICENSE](LICENSE) (Living Boston contributors, Ankit Badatala, and Living Bratislava contributors).
