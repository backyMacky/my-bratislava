## Outcome / What problem this solves

<!-- Concise summary of what changed and why. -->

| Lens | Impact |
|---|---|
| **User / City Twin** | <!-- Data source, 3D visual, or runtime improvement --> |
| **Technical** | <!-- Invariants preserved (127.0.0.1 bind, hardened /api/health & /api/sources, bounded memory, PROJECT.yaml) --> |
| **If wrong** | <!-- Failure mode & rollback path --> |

## Evidence

<!-- Paste real test, benchmark, or live probe output. -->

## Test plan

- [ ] `npm run typecheck && npm test && npm run build`
- [ ] `CITY=dc npm test` (when shared `server/`, `web/`, or `tests/` changed)
- [ ] `new-project doctor .`

## Pre-merge checklist

- [ ] **Bugs & Logic:** Existing test assertions preserved across all cities (`bratislava`, `dc`, `boston`, `seattle`).
- [ ] **Security & Secrets:** Zero `.env` files or raw credentials; `127.0.0.1` local bind and hardened public API schemas preserved.
- [ ] **Manifest & Registry Sync:** `PROJECT.yaml`, `cities/bratislava/registry/sources.json`, and `DATA_SOURCES.md` updated if feeds or entrypoints changed.
