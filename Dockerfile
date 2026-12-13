# syntax=docker/dockerfile:1
# Application only. The baked city (about 200 MB) is mounted at /app/web/public/city so it survives rebuilds.
FROM node:22-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci
# the place to build for: a folder under cities/
ARG CITY=bratislava
ENV CITY=$CITY
COPY tsconfig.json ./
COPY shared shared
COPY registry registry
COPY cities cities
COPY server server
COPY tests tests
COPY web web
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates gosu && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ARG CITY=bratislava
ENV NODE_ENV=production CITY=$CITY HOST=0.0.0.0 DATA_DIR=data NODE_OPTIONS=--max-old-space-size=640
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node server server
COPY --chown=node:node shared shared
COPY --chown=node:node registry registry
COPY --chown=node:node cities cities
COPY --chown=node:node tools/city.sh tools/city.sh
COPY --chown=node:node tools/get-city.sh tools/get-city.sh
COPY --chmod=755 deploy/fly-entrypoint.sh deploy/fly-entrypoint.sh
RUN mkdir -p data web/public/city && chown -R node:node data web deploy
# Entrypoint may start as root to chown the Fly volume, then gosu node for the server.
USER root
EXPOSE 8787
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>r.ok?process.exit(0):process.exit(1),()=>process.exit(1))"]
ENTRYPOINT ["deploy/fly-entrypoint.sh"]
CMD ["node", "--import", "tsx", "server/src/main.ts"]
