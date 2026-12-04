#!/usr/bin/env python3
"""OSM(関西PBF)から京都市域の道路を取り出し、ブラウザ用の静的ファイルに変換する。

使い方:
  curl -o kansai.osm.pbf https://download.openstreetmap.fr/extracts/asia/japan/kansai-latest.osm.pbf
  pip install osmium
  python3 scripts/build-roads.py kansai.osm.pbf public/roads

出力: public/roads/index.json と public/roads/<px>_<py>.json.gz
  - 0.04°(約4km)四方のパックに分割。タイル(0.008°)の格子と同じ整数格子なので、クライアントは座標から直接パックを引ける。
  - 1本の道路 = [id, 種別, タグ辞書, [lat1e6, lon1e6, 以降は前点との差分...]]
  - 信号(highway=traffic_signals)の点も同梱する（"sig"）。
データ: © OpenStreetMap contributors (ODbL)
"""
import gzip, json, math, os, sys
from collections import defaultdict
import osmium

TILE = 0.008           # src/roads.ts の TILE_DEG と一致させること
PACK_TILES = 5         # 1パック = 5x5タイル
BBOX = (34.88, 135.42, 35.32, 135.88)   # s, w, n, e  京都市域を覆う範囲
HIGHWAYS = set('motorway trunk primary secondary tertiary unclassified residential living_street service road '
               'motorway_link trunk_link primary_link secondary_link tertiary_link'.split())
KEEP = ['lanes', 'width', 'oneway', 'bridge', 'tunnel', 'layer', 'junction', 'maxspeed', 'name']
SKIP_SERVICE = {'parking_aisle', 'driveway', 'drive-through'}


def pack_of(lat, lon):
    return (math.floor(lon / TILE) // PACK_TILES, math.floor(lat / TILE) // PACK_TILES)


class H(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.ways = defaultdict(list)   # pack -> [way]
        self.sig = defaultdict(list)
        self.n_ways = 0

    def way(self, w):
        hw = w.tags.get('highway')
        if hw not in HIGHWAYS:
            return
        if w.tags.get('access') in ('private', 'no') or w.tags.get('service') in SKIP_SERVICE:
            return
        pts = []
        for nd in w.nodes:
            if not nd.location.valid():
                return
            pts.append((nd.location.lat, nd.location.lon))
        if len(pts) < 2 or not any(BBOX[0] <= a <= BBOX[2] and BBOX[1] <= b <= BBOX[3] for a, b in pts):
            return
        tags = {k: w.tags[k] for k in KEEP if k in w.tags}
        flat, pl, po = [], 0, 0
        for i, (a, b) in enumerate(pts):
            la, lo = round(a * 1e6), round(b * 1e6)
            flat += [la, lo] if i == 0 else [la - pl, lo - po]
            pl, po = la, lo
        rec = [w.id, hw, tags, flat]
        # この道路のbboxと重なる全パックに入れる
        p0 = pack_of(min(p[0] for p in pts), min(p[1] for p in pts))
        p1 = pack_of(max(p[0] for p in pts), max(p[1] for p in pts))
        for px in range(p0[0], p1[0] + 1):
            for py in range(p0[1], p1[1] + 1):
                self.ways[(px, py)].append(rec)
        self.n_ways += 1


def main(pbf, out):
    os.makedirs(out, exist_ok=True)
    for f in os.listdir(out):
        if f.endswith('.json.gz') or f == 'index.json':
            os.remove(os.path.join(out, f))
    h = H()
    h.apply_file(pbf, locations=True)   # way だけ Python に渡す（node は渡さないので速い）
    # 信号: highway タグを持つ点だけを別パスで拾う
    for n in osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(osmium.filter.KeyFilter('highway')):
        if n.tags.get('highway') == 'traffic_signals' and n.location.valid():
            lat, lon = n.location.lat, n.location.lon
            if BBOX[0] <= lat <= BBOX[2] and BBOX[1] <= lon <= BBOX[3]:
                h.sig[pack_of(lat, lon)].append([round(lat * 1e6), round(lon * 1e6)])
    keys = sorted(set(h.ways) | set(h.sig))
    total = 0
    for k in keys:
        data = {'v': 1, 'ways': h.ways.get(k, []), 'sig': h.sig.get(k, [])}
        raw = json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode()
        gz = gzip.compress(raw, 9, mtime=0)
        with open(os.path.join(out, f'{k[0]}_{k[1]}.json.gz'), 'wb') as f:
            f.write(gz)
        total += len(gz)
    index = {'v': 1, 'tile': TILE, 'packTiles': PACK_TILES, 'bbox': BBOX, 'packs': [f'{k[0]}_{k[1]}' for k in keys]}
    with open(os.path.join(out, 'index.json'), 'w') as f:
        json.dump(index, f, separators=(',', ':'))
    print(f'ways={h.n_ways} packs={len(keys)} signals={sum(len(v) for v in h.sig.values())} size={total/1e6:.2f}MB')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
