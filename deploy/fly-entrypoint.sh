#!/bin/sh
# On Fly (or any host with /data mounted), install the published city pack once and cache the tar by SHA256.
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

if [ "$(id -u)" = 0 ] && [ "${FLY_ENTRY_DROPUSER:-}" != 1 ] && id node >/dev/null 2>&1; then
  export FLY_ENTRY_DROPUSER=1
  mkdir -p /data/cache /data/public 2>/dev/null || true
  chown -R node:node /data 2>/dev/null || true
  exec gosu node "$ROOT/deploy/fly-entrypoint.sh" "$@"
fi

if [ -d /data ] && [ -w /data ]; then
  export DATA_DIR=/data
  export TILES_DIR=/data/public
  mkdir -p /data/cache /data/public
  . "$ROOT/tools/city.sh"
  PIN="$CITY_DIR/tiles.env"; [ -f "$PIN" ] || PIN="$CITY_DIR/tiles.conf"
  if [ -f "$PIN" ]; then
    . "$PIN"
    TAR="/data/cache/$CITY_FILE"
    MARK="/data/cache/.city_sha256"
    installed=0
    if [ -f "$MARK" ] && [ "$(cat "$MARK")" = "$CITY_SHA256" ] && [ -f "$TILES/meta.json" ]; then
      c=$(sed -n 's/.*"city":"\([a-z0-9-]*\)".*/\1/p' "$TILES/meta.json" | head -1)
      [ "${c:-}" = "$CITY" ] && installed=1
    fi
    if [ "$installed" = 0 ]; then
      if [ ! -f "$TAR" ] || ! echo "$CITY_SHA256  $TAR" | sha256sum -c - >/dev/null 2>&1; then
        echo "downloading city pack $CITY_FILE"
        curl -fL --retry 3 -o "$TAR.part" "$CITY_URL/$CITY_FILE"
        mv "$TAR.part" "$TAR"
      else
        echo "using cached city pack $CITY_FILE"
      fi
      CITY="$CITY" TILES_DIR=/data/public sh "$ROOT/tools/get-city.sh" "$TAR"
      echo "$CITY_SHA256" > "$MARK"
    else
      echo "city pack already installed ($CITY_FILE)"
    fi
  fi
fi

exec "$@"