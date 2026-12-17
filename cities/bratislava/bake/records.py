"""Build Bratislava's Wikipedia & historical building records layer (web/public/city/r/).

Fetches architectural structures, monuments, churches, palaces, bridges, towers, and museums in Bratislava from
Wikidata (CC0) with their Wikipedia article titles, Wikimedia Commons images, inception years, architects,
architectural styles, and heritage designations, then matches them to baked building tiles (b/*.bin.gz).
"""
import glob, gzip, hashlib, json, math, os, pickle, re, struct, sys, time, urllib.parse
import numpy as np, requests

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, os.path.join(ROOT, 'tools', 'bake'))
os.environ.setdefault('CITY', 'bratislava')
from geo import S, W, N, E, LAT0, LON0, M_LAT, M_LON, fwd

OUT_CITY = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'web', 'public', 'city')
CACHE_DIR = sys.argv[2] if len(sys.argv) > 2 else '/tmp/ba-geo/records'
os.makedirs(CACHE_DIR, exist_ok=True)
R_DIR = os.path.join(OUT_CITY, 'r')
os.makedirs(R_DIR, exist_ok=True)

H = requests.Session()
H.headers['User-Agent'] = 'open-data-client/1.0 (https://github.com/backyMacky/my-bratislava)'

CACHE_FILE = os.path.join(CACHE_DIR, 'wikidata_bratislava.json')

SPARQL = """SELECT ?item ?enLabel ?skLabel ?loc ?enArticle ?skArticle ?image ?inception ?styleLabel ?archLabel ?heritageLabel WHERE {
  SERVICE wikibase:box {
    ?item wdt:P625 ?loc .
    bd:serviceParam wikibase:cornerSouthWest "Point(%f %f)"^^geo:wktLiteral .
    bd:serviceParam wikibase:cornerNorthEast "Point(%f %f)"^^geo:wktLiteral .
  }
  OPTIONAL { ?item rdfs:label ?enLabel . FILTER(LANG(?enLabel) = "en") }
  OPTIONAL { ?item rdfs:label ?skLabel . FILTER(LANG(?skLabel) = "sk") }
  OPTIONAL { ?item wdt:P18 ?image }
  OPTIONAL { ?item wdt:P571 ?inception }
  OPTIONAL { ?item wdt:P149 ?style . ?style rdfs:label ?styleLabel . FILTER(LANG(?styleLabel) = "en") }
  OPTIONAL { ?item wdt:P84 ?arch . ?arch rdfs:label ?archLabel . FILTER(LANG(?archLabel) = "en") }
  OPTIONAL { ?item wdt:P1435 ?heritage . ?heritage rdfs:label ?heritageLabel . FILTER(LANG(?heritageLabel) = "en") }
  OPTIONAL { ?enArticle schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> }
  OPTIONAL { ?skArticle schema:about ?item ; schema:isPartOf <https://sk.wikipedia.org/> }
}"""

def parse_year(s):
    if not s: return None
    m = re.match(r'^(-?\d{3,4})-', str(s))
    if not m: return None
    y = int(m.group(1))
    return y if 500 <= y <= 2030 else None

def fetch_wikidata():
    if os.path.exists(CACHE_FILE) and os.path.getsize(CACHE_FILE) > 1000:
        print('using cached', CACHE_FILE, flush=True)
        return json.load(open(CACHE_FILE, encoding='utf8'))
    items = {}
    K = 3
    for i in range(K):
        for j in range(K):
            w0 = W + (E - W) * i / K
            w1 = W + (E - W) * (i + 1) / K
            s0 = S + (N - S) * j / K
            s1 = S + (N - S) * (j + 1) / K
            for attempt in range(4):
                try:
                    r = H.get('https://query.wikidata.org/sparql', params={'query': SPARQL % (w0, s0, w1, s1), 'format': 'json'}, timeout=60)
                    if r.status_code == 200:
                        for b in r.json()['results']['bindings']:
                            q = b['item']['value'].rsplit('/', 1)[-1]
                            pt = b['loc']['value']
                            if not pt.startswith('Point('): continue
                            lon, lat = (float(v) for v in pt[6:-1].split())
                            it = items.setdefault(q, {'q': q, 'lat': lat, 'lon': lon})
                            if 'enLabel' in b and not it.get('n'): it['n'] = b['enLabel']['value']
                            if 'skLabel' in b and not it.get('sk'): it['sk'] = b['skLabel']['value']
                            if 'enArticle' in b:
                                it['a'] = urllib.parse.unquote(b['enArticle']['value'].rsplit('/wiki/', 1)[-1]).replace('_', ' ')
                            if 'skArticle' in b and not it.get('ska'):
                                it['ska'] = urllib.parse.unquote(b['skArticle']['value'].rsplit('/wiki/', 1)[-1]).replace('_', ' ')
                            if 'image' in b and 'i' not in it:
                                it['i'] = urllib.parse.unquote(b['image']['value'].rsplit('/Special:FilePath/', 1)[-1])
                            if 'inception' in b and 'y' not in it:
                                yr = parse_year(b['inception']['value'])
                                if yr: it['y'] = yr
                            if 'styleLabel' in b and 'style' not in it: it['style'] = b['styleLabel']['value']
                            if 'archLabel' in b and 'by' not in it: it['by'] = b['archLabel']['value']
                            if 'heritageLabel' in b and 'listed' not in it: it['listed'] = b['heritageLabel']['value']
                        break
                except Exception as ex:
                    print(f'retry {i},{j} attempt {attempt}: {ex}', flush=True)
                time.sleep(3 * (attempt + 1))
            time.sleep(1.0)
            print(f'cell {i},{j}: {len(items)} total Wikidata items', flush=True)
    out = [v for v in items.values() if v.get('a') or v.get('ska') or v.get('i')]
    json.dump(out, open(CACHE_FILE, 'w', encoding='utf8'), separators=(',', ':'), ensure_ascii=False)
    print(f'saved {len(out)} Wikidata items with Wikipedia/Commons to {CACHE_FILE}', flush=True)
    return out

def decode_b_info(path):
    """Read header names and info boxes from an LBT2 building tile."""
    raw = gzip.open(path, 'rb').read()
    assert raw[:4] == b'LBT2'
    hlen = struct.unpack_from('<I', raw, 4)[0]
    head = json.loads(raw[8:8 + hlen])
    sec = head['s'].get('info')
    if not sec: return head.get('names', []), np.zeros((0, 7), 'i2')
    off, cnt, dt, w = sec
    body_start = 8 + hlen + off
    # LBT2 int16 delta+zigzag+byte-planes decode
    n = cnt // w
    cols = []
    pos = body_start
    for _ in range(w):
        lo = np.frombuffer(raw, 'u1', n, pos).astype('i4')
        hi = np.frombuffer(raw, 'u1', n, pos + n).astype('i4')
        pos += 2 * n
        z = lo | (hi << 8)
        d = ((z >> 1) ^ -(z & 1)).astype('i2').astype('i4')
        cols.append(np.cumsum(d).astype('i2'))
    arr = np.column_stack(cols)
    return head.get('names', []), arr

items = fetch_wikidata()

# Build wiki.json dictionary: Qid -> [articleTitleOrSkPrefixed, commonsFileName]
wiki_map = {}
for it in items:
    title = it.get('a') or (f"sk:{it['ska']}" if it.get('ska') else None)
    img = it.get('i') or None
    if title or img:
        wiki_map[it['q']] = [title, img]

# Ensure flagship Bratislava landmarks are guaranteed in wiki_map.
# Never hardcode guessed Wikimedia Commons filenames: keep real Wikidata P18 images
# when present, and let the server fall back to Wikipedia's REST summary thumbnail otherwise.
CURATED = {
    'Q593311': ['Bratislava Castle', None],
    'Q837291': ['Most SNP', None],
    'Q619058': ['Apollo Bridge', None],
    'Q321586': ["St. Martin's Cathedral, Bratislava", None],
    'Q1054217': ["Michael's Gate", None],
    'Q737950': ['Grassalkovich Palace', None],
    'Q1584967': ['Slovak Radio Building', None],
    'Q1357731': ['Slavín (Bratislava)', None],
    'Q1518393': ['Kamzík TV Tower', None],
    'Q579043': ['Blue Church', None],
    'Q1054341': ['Devín Castle', None],
    'Q107582727': ['Eurovea Tower', None],
    'Q2379440': ['National Bank of Slovakia', None],
    'Q739434': ['Slovak National Theatre', None],
    'Q782532': ["Primate's Palace, Bratislava", None],
    'Q439356': ['Old Town Hall (Bratislava)', None],
    'Q1786557': ['Incheba', None],
    'Q1093561': ['Tehelné pole', None],
    'Q203932': ['Ondrej Nepela Arena', None],
    'Q3489901': ['Aupark', None],
    'Q828379': ['M. R. Štefánik Airport', None],
    'Q899662': ['Bratislava hlavná stanica', None],
    'Q435423': ['Starý most', None],
    'Q97579154': ['sk:SKY PARK', None],
    'Q1165115': ['sk:Danubiana Meulensteen Art Museum', None],
}
for q, val in CURATED.items():
    if q not in wiki_map:
        wiki_map[q] = val
    else:
        if not wiki_map[q][0] and val[0]: wiki_map[q][0] = val[0]
        if not wiki_map[q][1] and val[1]: wiki_map[q][1] = val[1]

# Precompute local bake coordinates (east, north) for all Wikidata items
pts = []
for it in items:
    x, y = fwd(it['lon'], it['lat'])
    pts.append((float(x), float(y), it))

# Match to baked building tiles
tile_files = sorted(glob.glob(os.path.join(OUT_CITY, 'b', '*.bin.gz')))
matched_total = 0
tiles_written = 0
for tf in tile_files:
    base = os.path.basename(tf).replace('.bin.gz', '')
    tx, ty = map(int, base.split('_'))
    ox, on = tx * 1000 + 500, ty * 1000 + 500
    # Filter Wikidata points near this tile
    local = [(x, y, it) for x, y, it in pts if ox - 560 <= x <= ox + 560 and on - 560 <= y <= on + 560]
    if not local: continue
    names, info = decode_b_info(tf)
    if not len(info): continue
    recs = []
    rec_by_q = {}
    b_idx = [-1] * len(info)
    for r in range(len(info)):
        x0 = ox + info[r, 0] / 4.0
        y0 = on + info[r, 1] / 4.0
        x1 = ox + info[r, 2] / 4.0
        y1 = on + info[r, 3] / 4.0
        nm = (names[info[r, 6]] if info[r, 6] < len(names) else '').lower()
        cx, cy = (x0 + x1) * 0.5, (y0 + y1) * 0.5
        best = None
        best_score = 1e9
        for wx, wy, it in local:
            # Inside box or within 28 m of box edge
            dx = max(x0 - wx, 0.0, wx - x1)
            dy = max(y0 - wy, 0.0, wy - y1)
            d = math.hypot(dx, dy)
            if d > 28.0: continue
            # Prefer exact name matches and points inside the footprint
            in_name = (it.get('n') or '').lower()
            sk_name = (it.get('sk') or '').lower()
            name_bonus = -100.0 if (nm and len(nm) > 3 and (nm in in_name or in_name in nm or (sk_name and (nm in sk_name or sk_name in nm)))) else 0.0
            score = d + math.hypot(cx - wx, cy - wy) * 0.15 + name_bonus
            if score < best_score:
                best_score = score
                best = it
        if best is None: continue
        q = best['q']
        if q not in rec_by_q:
            label = best.get('n') or best.get('sk') or q
            wk_entry = wiki_map.get(q)
            rec = {}
            if best.get('y'): rec['y'] = best['y']
            if any(best.get(k) for k in ('style', 'by', 'listed', 'y')):
                rec['h'] = [
                    label,
                    best.get('y'),
                    best.get('style'),
                    best.get('by'),
                    q,
                    best.get('listed'),
                ]
            if wk_entry:
                rec['wk'] = [q, label, 1 if wk_entry[0] else 0, 1 if wk_entry[1] else 0]
            if rec:
                rec_by_q[q] = len(recs)
                recs.append(rec)
        if q in rec_by_q:
            b_idx[r] = rec_by_q[q]
            matched_total += 1
    if recs:
        payload = json.dumps({'p': recs, 'b': b_idx}, separators=(',', ':'), ensure_ascii=False).encode('utf8')
        open(os.path.join(R_DIR, f'{base}.json'), 'wb').write(payload)
        open(os.path.join(R_DIR, f'{base}.json.gz'), 'wb').write(gzip.compress(payload, 9, mtime=0))
        tiles_written += 1

wiki_bytes = json.dumps(wiki_map, separators=(',', ':'), ensure_ascii=False).encode('utf8')
open(os.path.join(R_DIR, 'wiki.json'), 'wb').write(wiki_bytes)
open(os.path.join(R_DIR, 'wiki.json.gz'), 'wb').write(gzip.compress(wiki_bytes, 9, mtime=0))

ver = hashlib.sha256(wiki_bytes).hexdigest()[:10]
meta = {
    'v': ver,
    'built': time.strftime('%Y-%m-%d'),
    'sources': {
        'y': 'Wikidata (CC0)',
        'h': 'Wikidata & Wikipedia (CC BY-SA 4.0)',
    },
    'links': {
        'h': 'https://www.wikidata.org/wiki/{id}',
    },
}
meta_bytes = json.dumps(meta, separators=(',', ':'), ensure_ascii=False).encode('utf8')
open(os.path.join(R_DIR, 'meta.json'), 'wb').write(meta_bytes)
open(os.path.join(R_DIR, 'meta.json.gz'), 'wb').write(gzip.compress(meta_bytes, 9, mtime=0))

print(f'DONE: {len(wiki_map)} wiki entries, {matched_total} buildings matched across {tiles_written} tiles (version {ver})', flush=True)
