"""Distance-to-land field for the sea shader (uint8, 0..1800 m)."""
import sys, gzip, struct, numpy as np, duckdb, shapely
from rasterio.features import rasterize
from rasterio.transform import Affine
from scipy import ndimage
sys.path.insert(0, __file__.rsplit('/', 1)[0])
from geo import *
GEO, OUT = sys.argv[1], sys.argv[2]
rows = duckdb.connect().execute(f"select wkb from '{GEO}/overture/water.parquet' where subtype='ocean'").fetchall()
oc = [to_local(shapely.from_wkb(bytes(r[0]))) for r in rows]
R = 25; x0, n1, w, h = GX0, (TY1 + 1) * TILE, int((GW - 1) * CELL / R), int((GH - 1) * CELL / R)
m = rasterize([(g if g.is_valid else g.buffer(0), 1) for g in oc], out_shape=(h, w), transform=Affine(R, 0, x0, 0, -R, n1), dtype='u1') if oc else np.zeros((h, w), 'u1')
d = ndimage.distance_transform_edt(m) * R; d = ndimage.gaussian_filter(d, 1.0)
a = np.clip(np.sqrt(d / 2600) * 255 if False else d / 1800 * 255, 0, 255).astype('u1')
head = struct.pack('<6f', x0, -n1, w * R, h * R, w, h)
open(OUT + '/shore.bin.gz', 'wb').write(gzip.compress(head + a.tobytes(), 6)); print(w, h, m.mean())
