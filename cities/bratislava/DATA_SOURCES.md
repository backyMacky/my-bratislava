# Data sources (Living Bratislava)

Every source that feeds the Bratislava map. Sources fall into two kinds:

- **Baked:** downloaded once by the bake (`npm run bake`) and frozen into the tile pack (`web/public/city`). These make the city itself: terrain, buildings, parks, Danube river, streets, trees, and DPB transit lines.
- **Live:** polled by the server while it runs and drawn over the city: aircraft around BTS/VIE, boats on the Danube, Slovnaft BAjk docks, Danube river gauges, weather, SHMÚ warnings, air sensors, wildlife, and local news.

## Baked into the map

| Source | Provider | What it provides | Licence |
|---|---|---|---|
| **OpenStreetMap: Slovakia** | Geofabrik (`europe/slovakia-latest.osm.pbf`) | Roads, rail, tramways, parks, land use, airport runways, trees, street lamps, place names, buildings | ODbL |
| **Overture Maps** | Overture Maps Foundation | Building footprints, heights, roof shapes, and water bodies (Danube & cross-border coverage) | ODbL / CDLA |
| **Terrarium elevation tiles** | Mapzen / AWS Open Data | 10 m ground elevation (Little Carpathians, Castle Hill, Devín, Danube basin) | Open, attribution |
| **DPB static GTFS** | City of Bratislava Open Data (`data.bratislava.sk`) | Tram, trolleybus, and bus route geometry | CC BY 4.0 |
| **Bratislava venue list** | Curated in `cities/bratislava/venues.json` | 32 Bratislava theatres, arenas, museums, and squares | ODbL (positions) |

## Live feeds (no API key required)

| Source | Provider | What it provides | Layer | Scope |
|---|---|---|---|---|
| **Live aircraft** | `adsb.fi` (default), `adsb.lol` fallback | Planes & helicopters around M. R. Štefánik Airport (BTS / `LZIB`) and Vienna corridor | Aircraft | Shared |
| **Boats on the Danube** | Open Waters AIS (`ais.openwaters.io`) | Riverboats, cruise vessels, and barges on the Danube | Boats on the Danube | Shared |
| **Slovnaft BAjk** | CityBikes v2 API (`slovnaft-bajk`) | 98 bikeshare stations with live free bikes, e-bikes, and empty slots | Slovnaft BAjk | Bratislava |
| **Danube river gauges** | Slovakia Ministry of Environment (SHMÚ) via Pegelalarm | Live water level (cm), trend, and flood thresholds at Bratislava (`5140-sk`), Devín (`5127-sk`), and Malý Dunaj (`5150-sk`) | Danube river gauges | Bratislava |
| **Current weather & 48h forecast** | Open-Meteo | Live temperature, cloud cover, wind, rain, snow, and visibility | Sky / weather | Shared |
| **SHMÚ weather warnings** | Meteoalarm Slovakia (CAP 1.2 Atom) | Official SHMÚ severe weather warnings filtered to Bratislava Region | Weather warnings (SHMÚ) | Bratislava |
| **Air & weather sensors** | Sensor.Community | Volunteer particulate and temperature monitors across Bratislava | Weather & environment sensors | Shared |
| **Wildlife sightings** | iNaturalist | Recent wildlife observations (rounded to 100 m) | Wildlife sightings | Shared |
| **Local news headlines** | The Slovak Spectator, Denník N, TASR / Teraz.sk, Aktuality.sk | Headlines and links from public RSS feeds | Local news & Bratislava | Bratislava |
| **Astronomy, satellites & earthquakes** | Computed (Meeus), CelesTrak, USGS | Sun, Moon, ISS/satellite passes, regional earthquakes | Sky & satellites / Sensors | Shared |

## Optional keyed feeds

Add any of these to `.env` to enable extra layers:
- `TOMTOM_API_KEY` or `HERE_API_KEY` — Live road speeds and traffic flow across Bratislava
- `OPENWATERS_TOKEN` — Higher AIS vessel rate limits on the Danube
- `ADSB_LOL_API_KEY` — Higher aircraft fallback rate limits
- `EBIRD_API_KEY` — Recent bird sightings at local hotspots
