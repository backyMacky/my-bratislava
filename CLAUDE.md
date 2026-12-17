# CLAUDE.md — Living Bratislava Operating Manual

## Overview

Living Bratislava (`my-bratislava`) is a real-time 3D WebGL 2 miniature of Bratislava on the Danube powered by keyless municipal, national, and European open data feeds (`cities/bratislava/`), built on the pluggable multi-city Node + Three.js engine (`shared/`, `server/`, `web/`, `tools/`).

## Commands

```sh
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci   # install dependencies without browser binaries
npm run typecheck                           # TypeScript strict check (tsc --noEmit)
npm test                                    # Vitest unit, adapter, security & benchmark suites
npm run build                               # Production Vite client bundle -> dist/
npm run registry                            # Validate all city & engine source records
npm run dev                                 # Local server (127.0.0.1:8787) + Vite (127.0.0.1:5173)
```

Multi-city CI matrix (`check.yml`) validates `CITY=bratislava`, `CITY=dc`, `CITY=boston`, and `CITY=seattle` — keep shared tests in `tests/` city-agnostic (derive timezone/airport assertions from `CITY`).

## Invariants

1. **Loopback & Public Endpoint Hardening:** Local development binds to `127.0.0.1` by default. Never expose internal registry metadata (`endpoint`, `docs`, `tested`, `limitations`, `adapter`, `license`, `rateLimit`) on `/api/sources`, and keep `/api/health` restricted to `{ ok: boolean }`.
2. **Zero-Secret Hygiene:** Runs live with zero API keys (`secrets.proton_vault: "none"` in `PROJECT.yaml`). Optional provider keys belong only in local `.env` (gitignored); never commit `.env` or raw tokens.
3. **Adapter & Registry Parity:** Every adapter discovered under `cities/<city>/adapters/**` or `server/src/adapters/**` must have a matching record in `cities/<city>/registry/*.json` or `registry/engine.json` (`tests/city.test.ts`).
4. **Bounded Memory & WebGL Disposal:** All server/client caches must be explicitly bounded (LRU/TTL), and Three.js geometries, materials, textures, and render targets must dispose cleanly (`tests/memory.test.ts`).
