# Sourced by the scripts here: which city is in use, and where its files are.
#   CITY       folder under cities/ (from the environment, then .env, then dc)
#   CITY_DIR   cities/$CITY
#   TILES      where the baked tiles live: web/public/city, or city/ under TILES_DIR
[ -n "$CITY" ] || CITY=$(sed -n "s/^[[:space:]]*CITY[[:space:]]*=[[:space:]]*['\"]\{0,1\}\([a-z0-9-]*\).*/\1/p" .env 2>/dev/null | head -1)
CITY=${CITY:-bratislava}; export CITY
CITY_DIR=cities/$CITY
[ -f "$CITY_DIR/city.json" ] || { echo "no city \"$CITY\": $CITY_DIR/city.json is missing"; exit 1; }
[ -n "$TILES_DIR" ] || TILES_DIR=$(sed -n "s/^[[:space:]]*TILES_DIR[[:space:]]*=[[:space:]]*['\"]\{0,1\}\([^'\"]*\).*/\1/p" .env 2>/dev/null | head -1)
TILES=${TILES_DIR:-web/public}/city
# tiles baked before the place was recorded in them are Boston's
tiles_city() { [ -f "$TILES/meta.json" ] || return 0; c=$(sed -n 's/.*"city":"\([a-z0-9-]*\)".*/\1/p' "$TILES/meta.json" | head -1); echo "${c:-boston}"; }
