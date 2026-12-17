# Data sources (Living Bratislava)

Every source that feeds the Bratislava map. Sources fall into two kinds:

- **Baked:** downloaded once by the bake (`npm run bake`) and frozen into the tile pack (`web/public/city`). These make the city itself: terrain, buildings, parks, Danube river, streets, trees, and DPB transit lines.
- **Live:** polled by the server while it runs and drawn over the city: aircraft around BTS/VIE, boats on the Danube, 640 bikeshare stations (Slovnaft BAjk, WhiteBikes, nextbike), multimodal mobility counters, street works & PAAS EV hubs, Danube river gauges and discharge, weather, microclimate, SHMÚ warnings, air sensors, wildlife, cultural events, borough civic notices, and local news.

## Baked into the map

| Source | Provider | What it provides | Licence |
|---|---|---|---|
| **OpenStreetMap: Slovakia** | Geofabrik (`europe/slovakia-latest.osm.pbf`) | Roads, rail, tramways, parks, land use, airport runways, trees, street lamps, place names, buildings | ODbL |
| **Overture Maps** | Overture Maps Foundation | Building footprints, heights, roof shapes, and water bodies (Danube & cross-border coverage) | ODbL / CDLA |
| **Terrarium elevation tiles** | Mapzen / AWS Open Data | 10 m ground elevation (Little Carpathians, Castle Hill, Devín, Danube basin) | Open, attribution |
| **DPB static GTFS** | City of Bratislava Open Data (`data.bratislava.sk`) | Tram, trolleybus, and bus route geometry | CC BY 4.0 |
| **Bratislava venue list** | Curated in `cities/bratislava/venues.json` | 60 Bratislava theatres, arenas, museums, galleries, palaces, universities, and squares | ODbL (positions) |

## Live feeds (no API key required)

| Source | Provider | What it provides | Layer | Scope |
|---|---|---|---|---|
| **Live aircraft** | `adsb.fi` (default), `adsb.lol` fallback | Planes & helicopters around M. R. Štefánik Airport (BTS / `LZIB`) and Vienna corridor, with European carrier and aircraft-type names; `adsb.lol` is used within its keyless daily budget | Aircraft | Shared |
| **Boats on the Danube** | Open Waters AIS (`ais.openwaters.io`) | Riverboats, Danube river-cruise ships, Twin City Liner, pushed barge convoys, and flag state from MMSI | Boats on the Danube | Shared |
| **Slovnaft BAjk, WhiteBikes & nextbike** | CityBikes v2 (`slovnaft-bajk`) + WhiteBikes GBFS 2.3 + nextbike Slovakia GBFS 2.3 (`nextbike_bi`) | 640 bikeshare stations (98 Slovnaft BAjk + 96 WhiteBikes + 446 nextbike) with live bikes, classic/e-bikes, slots, and rental links | Slovnaft BAjk, WhiteBikes & nextbike | Bratislava |
| **Multimodal mobility counters** | City of Bratislava Open Data (`data.bratislava.sk` ArcGIS) | 23 bridge & corridor counters with 24 h cycling, pedestrian, and motor-vehicle totals | Bike & traffic counters | Bratislava |
| **Barrier-free street works & PAAS EV** | City of Bratislava Open Data / PAAS (`data.bratislava.sk` ArcGIS) | Active PAAS municipal EV charging hub and 34 deduplicated 2024–2025 barrier-free crossing reconstructions | EV charging & parking / Street work & construction | Bratislava |
| **Danube river gauges** | Slovakia Ministry of Environment (SHMÚ) via Pegelalarm | Live water level (cm), trend, stage rate of change (cm/h), and 1st–3rd degree flood levels at 10 gauges: Danube at Bratislava (`5140-sk`), Devín (`5127-sk`), Devín-Lom, Rusovce, Čunovo and Hamuliakovo; Little Danube at Malé Pálenisko (`5150-sk`); Mosoni Danube at Čunovo; Vydrica; Račiansky potok | Danube river gauges | Bratislava |
| **Danube & Morava river discharge** | Open-Meteo / Copernicus GloFAS v4 | Live river discharge (m³/s), seasonal median anomaly, and 5-day forecast peak across 4 Danube & Morava points | Danube river gauges | Bratislava |
| **Current weather & 48h forecast** | Open-Meteo | Live temperature (°C), cloud cover, wind (km/h), rain, snow, and visibility; European AQI in the Bratislava time zone | Sky / weather | Shared |
| **European precipitation radar** | RainViewer | Newest valid composite radar tile (`z=8/140/88`) draped over Bratislava & Western Slovakia; unchanged frames are not re-sent | Precipitation radar (Europe) | Bratislava |
| **Bratislava Air Quality (CAMS)** | Open-Meteo / Copernicus CAMS | Live European AQI band, PM2.5, PM10, NO₂, O₃, SO₂, CO, dust, aerosol optical depth, pollen, UV index, and dominant pollutant across 8 Bratislava boroughs | Weather & environment sensors | Bratislava |
| **SHMÚ ALADIN weather model** | SHMÚ via `shmu.bmikuska.com` | ALADIN 4.5 km model temperature, feels-like, wind and direction, pressure, rain, snow, and cloud at 4 Bratislava stations, with a 2 h fallback for a failing station | Sky / weather | Bratislava |
| **Bratislava microclimate & soil** | Open-Meteo | Air & topsoil temperature, soil moisture, solar radiation, VPD, and Carpathian-vs-Old Town heat delta across 6 zones | Weather & environment sensors | Bratislava |
| **SHMÚ weather warnings** | Meteoalarm Slovakia (CAP 1.2 Atom) | Official SHMÚ warnings for Bratislava Region districts (`SK101`–`SK108`): active or starting within 48 h, expired ones dropped, placed at their district | Weather warnings (SHMÚ) | Bratislava |
| **Air & weather sensors** | Sensor.Community | Volunteer particulate and temperature monitors across Bratislava (stuck-sensor spikes rejected) | Weather & environment sensors | Shared |
| **Wildlife sightings** | iNaturalist | Recent wildlife observations (rounded to 100 m) | Wildlife sightings | Shared |
| **Cultural & exhibition calendar** | Visit Bratislava & BKIS (WordPress REST v2) | Exhibitions, concerts, theatre, festivals, markets, and sports listings snapped to 60 Bratislava venues | Concerts, theater & film / Museums, talks & campus / Games & matches | Bratislava |
| **Local news headlines** | The Slovak Spectator, Denník N, TASR / Teraz.sk, Aktuality.sk | Headlines and links from public RSS feeds, fetched in parallel and de-duplicated across outlets; a headline naming one Bratislava borough or landmark is pinned there | Local news & Bratislava | Bratislava |
| **Borough civic notices** | 6 Bratislava Miestne úrady RSS feeds | Council sessions, tree/planning consultations, service schedules, and civic events pinned to borough offices (personal notices filtered out) | Local news & Bratislava | Bratislava |
| **Astronomy, satellites & earthquakes** | Computed (Meeus), CelesTrak, USGS + EMSC (`seismicportal.eu`), GFZ GEOFON | Sun, Moon, ISS/satellite passes, regional earthquakes merged across USGS and EMSC, and the Železná studnička (`SK.ZST`) seismic station | Sky & satellites / Sensors | Shared |

## Optional keyed feeds

Add any of these to `.env` to enable extra layers:
- `TOMTOM_API_KEY` or `HERE_API_KEY` — Live road speeds and traffic flow across Bratislava
- `OPENWATERS_TOKEN` — Higher AIS vessel rate limits on the Danube
- `ADSB_LOL_API_KEY` — Higher aircraft fallback rate limits
- `EBIRD_API_KEY` — Recent bird sightings at local hotspots
