#!/usr/bin/env python3
"""OSM(関西PBF)から京都市域の水面(川・池・湖)と水路(川・運河・小川)を取り出し、ブラウザ用バイナリに変換する。

使い方:
  python3 scripts/build-water.py kansai.osm.pbf public/water

出力: public/water/index.json と public/water/<px>_<py>.bin.gz  (パック = 0.04°四方。道路・建物と同じ格子)
  バイナリ(varint=LEB128, zz=zigzag varint。座標は1e-6度。最初の頂点はパック南西端からの差、以降は前点との差):
    varint 面の数 × { varint OSM id, varint 頂点数, (zz 緯度, zz 経度)×頂点数 }     外周のみ・反時計回り・閉じ点なし
    varint 線の数 × { varint OSM id, varint 頂点数, varint 幅(dm), u8 種別(0川 1運河 2小川), (zz, zz)×頂点数 }
  複数のパックにまたがるものは、触れる全パックに入れる（クライアントがidで重複を除く）。
データ: © OpenStreetMap contributors (ODbL)
"""
import gzip, json, math, os, sys
from collections import defaultdict
import osmium

TILE = 0.008
PACK_TILES = 5
PACK_UDEG = 40000
BBOX = (34.88, 135.42, 35.32, 135.88)
MIN_AREA = 25.0
SIMPLIFY_M = 1.0
LINE_KIND = {'river': 0, 'canal': 1, 'stream': 2}
LINE_WIDTH = {0: 14.0, 1: 5.0, 2: 2.5}


def num(v):
    try:
        return float(str(v).replace('m', '').strip())
    except ValueError:
        return None


def pack_range(lats, lons):
    x0 = math.floor(min(lons) / TILE) // PACK_TILES; x1 = math.floor(max(lons) / TILE) // PACK_TILES
    y0 = math.floor(min(lats) / TILE) // PACK_TILES; y1 = math.floor(max(lats) / TILE) // PACK_TILES
    return [(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]


def in_bbox(lats, lons):
    return any(BBOX[0] <= a <= BBOX[2] and BBOX[1] <= b <= BBOX[3] for a, b in zip(lats, lons))


def simplify(pts, tol):
    def dp(seg):
        if len(seg) < 3:
            return seg
        (ax, ay), (bx, by) = seg[0], seg[-1]
        dx, dy = bx - ax, by - ay
        L = math.hypot(dx, dy) or 1e-9
        best, bi = -1, 0
        for i in range(1, len(seg) - 1):
            d = abs(dy * seg[i][0] - dx * seg[i][1] + bx * ay - by * ax) / L
            if d > best:
                best, bi = d, i
        return [seg[0], seg[-1]] if best <= tol else dp(seg[:bi + 1])[:-1] + dp(seg[bi:])
    return dp(pts)


def simplify_ring(pts, tol):
    if len(pts) < 6:
        return pts
    far = max(range(len(pts)), key=lambda i: (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2)
    out = simplify(pts[:far + 1], tol)[:-1] + simplify(pts[far:] + [pts[0]], tol)[:-1]
    return out if len(out) >= 3 else pts


def varint(n, out):
    while True:
        b = n & 0x7f
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return


def zz(n, out):
    varint((n << 1) if n >= 0 else ((-n << 1) - 1), out)


class H(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.polys = defaultdict(list)
        self.lines = defaultdict(list)
        self.n_poly = self.n_line = 0

    def area(self, a):
        t = a.tags
        if not (t.get('natural') == 'water' or t.get('waterway') == 'riverbank' or t.get('landuse') in ('reservoir', 'basin')):
            return
        if t.get('water') in ('wastewater', 'swimming_pool') or t.get('leisure') == 'swimming_pool':
            return
        rings = list(a.outer_rings())
        for ri, ring in enumerate(rings):
            pts = [(n.lat, n.lon) for n in ring]
            if len(pts) > 1 and pts[0] == pts[-1]:
                pts = pts[:-1]
            if len(pts) < 3:
                continue
            lats, lons = [p[0] for p in pts], [p[1] for p in pts]
            if not in_bbox(lats, lons):
                continue
            clat, clon = sum(lats) / len(lats), sum(lons) / len(lons)
            kx = 111320 * math.cos(math.radians(clat)); ky = 110540
            loc = simplify_ring([((o - clon) * kx, (a_ - clat) * ky) for a_, o in pts], SIMPLIFY_M)
            area2 = sum(loc[i][0] * loc[(i + 1) % len(loc)][1] - loc[(i + 1) % len(loc)][0] * loc[i][1] for i in range(len(loc)))
            if abs(area2) / 2 < MIN_AREA:
                continue
            if area2 < 0:
                loc = loc[::-1]
            q = [(round((clat + y / ky) * 1e6), round((clon + x / kx) * 1e6)) for x, y in loc]
            rec = (a.id * 8 + min(ri, 7), q)   # 面のid(way由来=偶数/relation由来=奇数) × 8 + 外周の番号 → 重複しない
            for k in pack_range([p[0] / 1e6 for p in q], [p[1] / 1e6 for p in q]):
                self.polys[k].append(rec)
            self.n_poly += 1

    def way(self, w):
        kind = LINE_KIND.get(w.tags.get('waterway'))
        if kind is None or w.tags.get('tunnel') in ('yes', 'culvert') or w.tags.get('culvert') == 'yes':
            return
        pts = []
        for nd in w.nodes:
            if not nd.location.valid():
                return
            pts.append((nd.location.lat, nd.location.lon))
        if len(pts) < 2:
            return
        lats, lons = [p[0] for p in pts], [p[1] for p in pts]
        if not in_bbox(lats, lons):
            return
        wd = num(w.tags.get('width', '')) or LINE_WIDTH[kind]
        q = [(round(a * 1e6), round(b * 1e6)) for a, b in pts]
        rec = (w.id, q, round(min(wd, 60) * 10), kind)
        for k in pack_range(lats, lons):
            self.lines[k].append(rec)
        self.n_line += 1


def main(pbf, out):
    os.makedirs(out, exist_ok=True)
    for f in os.listdir(out):
        if f.endswith('.bin.gz') or f == 'index.json':
            os.remove(os.path.join(out, f))
    h = H()
    h.apply_file(pbf, locations=True)
    keys = sorted(set(h.polys) | set(h.lines))
    total = 0
    for (px, py) in keys:
        lat0, lon0 = py * PACK_UDEG, px * PACK_UDEG
        buf = bytearray()
        polys, lines = h.polys.get((px, py), []), h.lines.get((px, py), [])
        varint(len(polys), buf)
        for oid, pts in polys:
            varint(oid, buf); varint(len(pts), buf)
            pl, po = lat0, lon0
            for la, lo in pts:
                zz(la - pl, buf); zz(lo - po, buf); pl, po = la, lo
        varint(len(lines), buf)
        for oid, pts, wdm, kind in lines:
            varint(oid, buf); varint(len(pts), buf); varint(wdm, buf); buf.append(kind)
            pl, po = lat0, lon0
            for la, lo in pts:
                zz(la - pl, buf); zz(lo - po, buf); pl, po = la, lo
        gz = gzip.compress(bytes(buf), 9, mtime=0)
        with open(os.path.join(out, f'{px}_{py}.bin.gz'), 'wb') as f:
            f.write(gz)
        total += len(gz)
    with open(os.path.join(out, 'index.json'), 'w') as f:
        json.dump({'v': 1, 'tile': TILE, 'packTiles': PACK_TILES, 'bbox': BBOX, 'packs': [f'{k[0]}_{k[1]}' for k in keys]}, f, separators=(',', ':'))
    print(f'polygons={h.n_poly} lines={h.n_line} packs={len(keys)} size={total / 1e6:.2f}MB')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
