#!/bin/sh
# Install the baked city (about 200 MB for Boston), from a release or a local file:
#   tools/get-city.sh                        download the version pinned in cities/<CITY>/tiles.env
#   tools/get-city.sh path/to/city.tar       use a file you already have
set -e
cd "$(dirname "$0")/.."; . tools/city.sh
PIN="$CITY_DIR/tiles.env"; [ -f "$PIN" ] || PIN="$CITY_DIR/tiles.conf"
[ -f "$PIN" ] || { echo "$CITY has no published tiles ($CITY_DIR/tiles.env or tiles.conf is missing); build them with: npm run bake"; exit 1; }
. "$PIN"
BASE=${CITY_URL:?"$PIN does not say where the tiles are published (CITY_URL)"}
T=${1:-}; if [ -z "$T" ]; then mkdir -p release; T=release/$CITY_FILE; [ -s "$T" ] || { echo "downloading $BASE/$CITY_FILE"; curl -fL --retry 3 -o "$T.part" "$BASE/$CITY_FILE"; mv "$T.part" "$T"; }; fi
echo "$CITY_SHA256  $T" | sha256sum -c - || { echo "checksum mismatch"; exit 1; }
P=$(dirname "$TILES"); mkdir -p "$P"; rm -rf "$TILES.new"; mkdir "$TILES.new"; tar -xf "$T" -C "$TILES.new" --strip-components=1
rm -rf "$TILES.old"; [ -d "$TILES" ] && mv "$TILES" "$TILES.old"; mv "$TILES.new" "$TILES"; rm -rf "$TILES.old"
chmod -R a+rX "$TILES"; echo "city $CITY_FILE installed"
