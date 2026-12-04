#!/usr/bin/env python3
"""OSM(関西PBF)から京都市域の建物を取り出し、ブラウザ用のバイナリに変換する。

使い方:
  pip install osmium
  python3 scripts/build-buildings.py kansai.osm.pbf public/buildings

出力: public/buildings/index.json と public/buildings/<px>_<py>.bin.gz
  パック = 0.04°四方（道路と同じ格子）。建物は重心のあるパックに1回だけ入る。
  バイナリ(リトルエンディアン, varint=LEB128, zz=zigzag varint):
    varint 件数
    件数 × { varint 頂点数n, varint 高さ(dm), u8 種別, zz 緯度, zz 経度, (n-1)×{zz Δ緯度, zz Δ経度} }
    座標は 1e-6度単位。最初の頂点はパック南西端からの差、以降は前の頂点との差。外周は反時計回り(閉じ点なし)。
  高さ: height > building:levels > 種別と床面積からの推定（タグ付きは全体の約5%しかないため）。
データ: © OpenStreetMap contributors (ODbL)
"""
import gzip, json, math, os, sys, zlib
from collections import defaultdict
import osmium

TILE = 0.008
PACK_TILES = 5
PACK_UDEG = 40000      # 0.04° = 40000 μ度
BBOX = (34.88, 135.42, 35.32, 135.88)
SIMPLIFY_M = 0.35      # 形の簡略化の許容誤差(m)
MIN_AREA = 4.0         # これより小さいもの(m²)は捨てる

# 種別コード: 0 一般/住宅, 1 商業/オフィス, 2 寺社, 3 工場/倉庫, 4 小屋/車庫/温室, 5 学校/公共
KIND = {
    'commercial': 1, 'retail': 1, 'office': 1, 'hotel': 1, 'supermarket': 1, 'kiosk': 1,
    'temple': 2, 'shrine': 2, 'church': 2, 'religious': 2,
    'industrial': 3, 'warehouse': 3, 'factory': 3, 'manufacture': 3, 'hangar': 3,
    'garage': 4, 'garages': 4, 'shed': 4, 'hut': 4, 'greenhouse': 4, 'carport': 4, 'cabin': 4, 'toilets': 4,
    'school': 5, 'university': 5, 'college': 5, 'hospital': 5, 'public': 5, 'civic': 5, 'government': 5,
    'train_station': 5, 'transportation': 5, 'kindergarten': 5, 'sports_hall': 5,
}
FIXED_H = {'house': 6.5, 'detached': 6.5, 'semidetached_house': 6.5, 'terrace': 6.5, 'apartments': 13, 'dormitory': 12,
           'temple': 11, 'shrine': 7, 'church': 10, 'school': 13, 'university': 14, 'college': 14, 'hospital': 18,
           'office': 18, 'hotel': 20, 'garage': 3, 'garages': 3, 'shed': 3, 'hut': 3, 'greenhouse': 3, 'carport': 2.6,
           'cabin': 3.5, 'toilets': 3.5, 'kiosk': 3.5, 'industrial': 9, 'warehouse': 9, 'factory': 10}


def num(v):
    try:
        return float(str(v).replace('m', '').strip())
    except ValueError:
        return None


def jitter(osm_id):
    """同じ建物はいつも同じ高さになるよう、IDから±10%の揺らぎ"""
    return 0.9 + ((osm_id * 2654435761) % 1000) / 5000


def height_of(tags, kind_tag, area, osm_id):
    h = num(tags.get('height', ''))
    if h and 1 < h < 300:
        return h
    lv = num(tags.get('building:levels', ''))
    if lv and 0 < lv < 80:
        return lv * 3.1 + 0.8
    if kind_tag in FIXED_H:
        return FIXED_H[kind_tag] * jitter(osm_id)
    # building=yes など: 床面積が大きいほど高い傾向（京都は高さ規制があるので控えめ）
    return (6.0 + 2.2 * max(0.0, min(5.0, math.log2(max(area, 1) / 120)))) * jitter(osm_id)


def simplify(pts, tol):
    """Douglas-Peucker（閉じた多角形を2本に分けて処理）"""
    def dp(seg):
        if len(seg) < 3:
            return seg
        (ax, ay), (bx, by) = seg[0], seg[-1]
        dx, dy = bx - ax, by - ay
        L = math.hypot(dx, dy) or 1e-9
        best, bi = -1, 0
        for i in range(1, len(seg) - 1):
            px, py = seg[i]
            d = abs(dy * px - dx * py + bx * ay - by * ax) / L
            if d > best:
                best, bi = d, i
        if best <= tol:
            return [seg[0], seg[-1]]
        return dp(seg[:bi + 1])[:-1] + dp(seg[bi:])
    if len(pts) < 5:
        return pts
    far = max(range(len(pts)), key=lambda i: (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2)
    a = dp(pts[:far + 1])
    b = dp(pts[far:] + [pts[0]])
    out = a[:-1] + b[:-1]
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
        self.packs = defaultdict(list)
        self.n = 0

    def area(self, a):
        b = a.tags.get('building')
        if not b or b in ('no', 'roof', 'canopy', 'ruins', 'collapsed', 'demolished'):
            return
        if a.tags.get('location') == 'underground' or (num(a.tags.get('layer', '0')) or 0) < 0:
            return
        mh = num(a.tags.get('min_height', ''))
        if mh and mh >= 3:      # 宙に浮いた建物(渡り廊下など)は下を通れるので除外
            return
        rings = list(a.outer_rings())
        if not rings:
            return
        ring = [(n.lat, n.lon) for n in rings[0]]
        if len(ring) > 1 and ring[0] == ring[-1]:
            ring = ring[:-1]
        if len(ring) < 3:
            return
        clat = sum(p[0] for p in ring) / len(ring)
        clon = sum(p[1] for p in ring) / len(ring)
        if not (BBOX[0] <= clat <= BBOX[2] and BBOX[1] <= clon <= BBOX[3]):
            return
        # 平面(m)に変換して簡略化・面積・向きを計算
        kx = 111320 * math.cos(math.radians(clat)); ky = 110540
        loc = [((lon - clon) * kx, (lat - clat) * ky) for lat, lon in ring]
        loc = simplify(loc, SIMPLIFY_M)
        area2 = sum(loc[i][0] * loc[(i + 1) % len(loc)][1] - loc[(i + 1) % len(loc)][0] * loc[i][1] for i in range(len(loc)))
        if abs(area2) / 2 < MIN_AREA:
            return
        if area2 < 0:
            loc = loc[::-1]
        pts = [(round((clat + y / ky) * 1e6), round((clon + x / kx) * 1e6)) for x, y in loc]
        h = height_of(a.tags, b, abs(area2) / 2, a.orig_id())
        px = math.floor(clon / TILE) // PACK_TILES
        py = math.floor(clat / TILE) // PACK_TILES
        self.packs[(px, py)].append((pts, round(h * 10), KIND.get(b, 0)))
        self.n += 1


def main(pbf, out):
    os.makedirs(out, exist_ok=True)
    for f in os.listdir(out):
        if f.endswith('.bin.gz') or f == 'index.json':
            os.remove(os.path.join(out, f))
    h = H()
    h.apply_file(pbf, locations=True)
    total = 0
    keys = sorted(h.packs)
    for (px, py) in keys:
        lat0, lon0 = py * PACK_UDEG, px * PACK_UDEG
        buf = bytearray()
        items = h.packs[(px, py)]
        varint(len(items), buf)
        for pts, hdm, kind in items:
            varint(len(pts), buf); varint(hdm, buf); buf.append(kind)
            pl, po = lat0, lon0
            for la, lo in pts:
                zz(la - pl, buf); zz(lo - po, buf)
                pl, po = la, lo
        gz = gzip.compress(bytes(buf), 9, mtime=0)
        with open(os.path.join(out, f'{px}_{py}.bin.gz'), 'wb') as f:
            f.write(gz)
        total += len(gz)
    with open(os.path.join(out, 'index.json'), 'w') as f:
        json.dump({'v': 1, 'tile': TILE, 'packTiles': PACK_TILES, 'bbox': BBOX, 'packs': [f'{k[0]}_{k[1]}' for k in keys]}, f, separators=(',', ':'))
    print(f'buildings={h.n} packs={len(keys)} size={total / 1e6:.2f}MB')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
