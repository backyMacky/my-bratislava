# AGENTS.md — Cross-Agent Charter

Follow [`CLAUDE.md`](CLAUDE.md) and [`ARCHITECTURE.md`](ARCHITECTURE.md) for all changes in this repository.

## Rules for Coding Agents

- **Verify before shipping:** Run `npm run typecheck`, `npm test`, `npm run build`, and `npm run registry` before opening or merging a pull request. Also verify `CITY=dc npm test` when editing shared engine files (`shared/`, `server/`, `web/`, `tests/`).
- **Preserve hardened public contracts:** Do not add internal fields to `/api/health`, `/api/sources`, or `window.__CITY__`, and do not change startup log message formats asserted by `tests/core.test.ts` and `.github/workflows/check.yml`.
- **No secrets in git:** Never commit `.env` files, API keys, or private host tokens. Keep `PROJECT.yaml` synchronized when adding top-level capabilities or entrypoints.
