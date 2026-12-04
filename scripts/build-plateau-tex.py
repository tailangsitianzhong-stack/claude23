#!/usr/bin/env python3
"""PLATEAU 京都市の「LOD2 テクスチャ付き建物」3D Tiles の末端タイル一覧を作る（実写テクスチャ表示用）。

使い方: python3 scripts/build-plateau-tex.py public/plateau/bldg-tex.json
出力: {"v":1, "leaves":[[URL, x0, y0, x1, y1], ...]}  座標はローカル平面(src/geo.ts の toLocal, m)。
  ブラウザは車の近くの末端タイル(b3dm)を PLATEAU の配信サーバーから直接取得する（同梱はしない）。
データ: 3D都市モデル(Project PLATEAU)京都市(国土交通省)
"""
import json, math, sys, urllib.parse, urllib.request

CATALOG = 'https://api.plateau.reearth.io/datacatalog/plateau-datasets'
CITY = '26100'
ORIGIN = (35.0116, 135.7681)
KX = 6378137 * math.cos(math.radians(ORIGIN[0])) * math.pi / 180
KY = 6378137 * math.pi / 180
UA = {'User-Agent': 'kyoto-drive-data-builder'}


def get_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
        return json.loads(r.read())


def to_local(lat, lon):
    return (lon - ORIGIN[1]) * KX, (lat - ORIGIN[0]) * KY


def leaves(url, out):
    ts = get_json(url)

    def walk(n):
        c = n.get('content') or {}
        uri = c.get('uri') or c.get('url')
        kids = n.get('children') or []
        if uri and uri.endswith('.json'):
            leaves(urllib.parse.urljoin(url, uri), out)       # 外部タイルセット
        elif uri and not kids:
            w, s, e, nn = (math.degrees(v) for v in n['boundingVolume']['region'][:4])
            x0, y0 = to_local(s, w); x1, y1 = to_local(nn, e)
            out.append([urllib.parse.urljoin(url, uri), round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1)])
        for k in kids:
            walk(k)
    walk(ts['root'])


def main(out_path):
    ds = get_json(CATALOG)['datasets']
    sets = [d for d in ds if d.get('city_code') == CITY and d.get('type_en') == 'bldg' and d.get('lod') == '2' and d.get('texture')]
    # 同じ区で複数年度があれば新しいもの
    best = {}
    for d in sets:
        k = d.get('ward_code') or d['id']
        if k not in best or d.get('year', 0) > best[k].get('year', 0):
            best[k] = d
    out = []
    for k, d in sorted(best.items()):
        n0 = len(out)
        leaves(d['url'], out)
        print(d['name'], d.get('year'), len(out) - n0, 'leaves')
    with open(out_path, 'w') as f:
        json.dump({'v': 1, 'leaves': out}, f, separators=(',', ':'))
    print(len(out), 'leaves')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
