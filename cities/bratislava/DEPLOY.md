# Deploying Living Bratislava

Living Bratislava ships with a **35 MB pre-baked tile pack** hosted on this repo's `city` GitHub Release and pinned in [`cities/bratislava/tiles.conf`](tiles.conf). On boot, `deploy/fly-entrypoint.sh` downloads, SHA-256 verifies, and extracts the 3D tiles automatically — zero baking needed on your server.

---

## Option 1: Fly.io (Recommended — ~5 minutes, EU Frankfurt region)

Install [flyctl](https://fly.io/docs/hands-on/install-flyctl/), then run:

```sh
fly auth login

# 1. Create the app (pick any unique name if living-bratislava is taken)
fly apps create living-bratislava

# 2. Create a 2 GB persistent volume in Frankfurt (Central Europe)
fly volumes create living_bratislava_data --region fra --size 2

# 3. Set public URL (and optional keys like TOMTOM_API_KEY, AIRCRAFT_PROVIDER=adsb.lol)
fly secrets set \
  PUBLIC_URL=https://living-bratislava.fly.dev \
  AIRCRAFT_PROVIDER=adsb.lol

# 4. Deploy!
fly deploy --remote-only
```

Verify it is live:
```sh
curl -fsS https://living-bratislava.fly.dev/healthz
```

**Auto-deploy on push to `main`**: run `fly tokens create deploy -x 876000h` and add it as GitHub secret `FLY_API_TOKEN` in `backyMacky/my-bratislava → Settings → Secrets → Actions`.

> **Public-site aircraft licence note:** `adsb.fi` is personal/non-commercial only. For a public viral site, set `AIRCRAFT_PROVIDER=adsb.lol` (ODbL, plus optional free `ADSB_LOL_API_KEY` for higher rate limits).

---

## Option 2: Railway / Render / Coolify (One-Click Docker)

Point Railway, Render, or Coolify at `https://github.com/backyMacky/my-bratislava` using the root [`Dockerfile`](../../Dockerfile):
- **Build arg:** `CITY=bratislava` (already the default)
- **Port:** `8787`
- **Persistent volume:** mount at `/data`
- **Env vars:**
  - `CITY=bratislava`
  - `DATA_DIR=/data`
  - `TILES_DIR=/data/public`
  - `TRUST_PROXY=proxy`
  - `AIRCRAFT_PROVIDER=adsb.lol`
  - `DISABLE_ADAPTERS=^faa-,^tsa-waits$,^odin-,^fema-,^nws-,^usgs-water$,^nwps$,^cocorahs$,^usa-npn$,^phenocam$,^tsunami$,^afdc-ev$,^nowcoast-lightning$,^climate-normals$`

---

## Option 3: Local Docker or Any Linux VPS (Hetzner €4/mo)

```sh
docker build -t living-bratislava --build-arg CITY=bratislava .
docker volume create living_bratislava_data
docker run -d --name living-bratislava \
  -p 8787:8787 \
  -v living_bratislava_data:/data \
  -e CITY=bratislava \
  -e DATA_DIR=/data \
  -e TILES_DIR=/data/public \
  -e AIRCRAFT_PROVIDER=adsb.lol \
  living-bratislava
```

Put **Cloudflare** (free plan) or **Caddy** in front for automatic HTTPS on a custom domain like `livingbratislava.sk` or `bratislava.live`.
