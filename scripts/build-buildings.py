#!/usr/bin/env python3
"""建物データを作る。PLATEAU(京都市の 3D都市モデル)を主に、範囲外は OSM で補う。

使い方:
  pip install osmium lxml mapbox-earcut numpy
  python3 scripts/fetch-plateau.py plateau-bldg                       # PLATEAU 建物 CityGML(約370MB)
  python3 scripts/build-buildings.py kansai.osm.pbf public/buildings plateau-bldg
  （plateau-bldg を省略すると OSM だけで作る）

出力: public/buildings/index.json と public/buildings/<tx>_<ty>.bin.gz（1ファイル = 0.008°のタイル1枚）
  建物は外形の重心があるタイルに入る。座標はローカル平面(src/geo.ts の toLocal と同じ式, x東 y北)を
  タイル南西端から cm 単位で表し、直前の値との差分を zigzag varint で書く（カーソルはタイル内で通し）。

  varint 件数
  件数 × {
    u32 ID(gml:id / OSM id のハッシュ), u8 種別, varint 高さ(dm),
    varint 外形の数, 外形ごとに { varint 頂点数n, n×(zz dx, zz dy) }      … 反時計回り・閉じ点なし。当たり判定と LOD1 の押し出しに使う
    varint 面の数(0 = LOD2 なし), 面ごとに {
      u8 フラグ(bit0 屋根, bit1 三角形の明示), varint 頂点数n, n×(zz dx, zz dy, zz dz),
      [フラグbit1 のとき varint 三角形数t, 3t×varint 頂点番号]           … bit1 がなければ扇形分割(0,i,i+1)
    }                                                                      … z は建物の一番低い点からの cm
  }
  種別: 0一般/住宅 1商業/業務 2寺社 3工場/倉庫 4小屋 5公共/文教

データ: 3D都市モデル(Project PLATEAU)京都市(国土交通省) / © OpenStreetMap contributors (ODbL)
"""
import glob, gzip, io, json, math, os, sys, zlib
from collections import defaultdict
from multiprocessing import Pool

TILE = 0.008           # src/geo.ts の TILE_DEG と一致させること
BBOX = (34.88, 135.42, 35.32, 135.88)
ORIGIN = (35.0116, 135.7681)                                    # src/geo.ts の ORIGIN
KX = 6378137 * math.cos(math.radians(ORIGIN[0])) * math.pi / 180
KY = 6378137 * math.pi / 180
SIMPLIFY_M = 0.35      # OSM 外形の簡略化(m)
FP_SIMPLIFY_M = 0.2    # PLATEAU 外形の簡略化(m)
MIN_AREA = 4.0


def to_local(lat, lon):
    return (lon - ORIGIN[1]) * KX, (lat - ORIGIN[0]) * KY


def tile_of_local(x, y):
    lat = ORIGIN[0] + y / KY; lon = ORIGIN[1] + x / KX
    return math.floor(lon / TILE), math.floor(lat / TILE)


def tile_origin(tx, ty):
    return to_local(ty * TILE, tx * TILE)


# ---------------------------------------------------------------- 共通の幾何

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


def area2(r):
    return sum(r[i][0] * r[(i + 1) % len(r)][1] - r[(i + 1) % len(r)][0] * r[i][1] for i in range(len(r)))


def ccw_ring(r, tol):
    r = simplify(r, tol)
    a = area2(r)
    if abs(a) / 2 < 2.0:
        return None
    return r if a > 0 else r[::-1]


def centroid(r):
    return sum(p[0] for p in r) / len(r), sum(p[1] for p in r) / len(r)


def point_in(x, y, r):
    inside = False
    j = len(r) - 1
    for i in range(len(r)):
        ax, ay = r[j]; bx, by = r[i]
        if (ay > y) != (by > y) and x < (bx - ax) * (y - ay) / (by - ay) + ax:
            inside = not inside
        j = i
    return inside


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


def mesh_ix(lat, lon):
    """第3次地域区画(約1km)の整数格子"""
    return math.floor((lon - 100) * 80), math.floor(lat * 120)


def mesh_code_ix(code):
    p, u, q, v, r, w = int(code[0:2]), int(code[2:4]), int(code[4]), int(code[5]), int(code[6]), int(code[7])
    return u * 80 + v * 10 + w, p * 80 + q * 10 + r


# ---------------------------------------------------------------- OSM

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


def osm_height(tags, kind_tag, area, osm_id):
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


def read_osm(pbf):
    import osmium

    out = []

    class H(osmium.SimpleHandler):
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
            loc = [to_local(lat, lon) for lat, lon in ring]
            loc = simplify(loc, SIMPLIFY_M)
            a2 = area2(loc)
            if abs(a2) / 2 < MIN_AREA:
                return
            if a2 < 0:
                loc = loc[::-1]
            h = osm_height(a.tags, b, abs(a2) / 2, a.orig_id())
            out.append({'id': (a.orig_id() * 2654435761) & 0xffffffff, 'kind': KIND.get(b, 0), 'h': h,
                        'fps': [loc], 'polys': [], 'lat': clat, 'lon': clon})

    H().apply_file(pbf, locations=True)
    return out


# ---------------------------------------------------------------- PLATEAU

NS = {'bldg': 'http://www.opengis.net/citygml/building/2.0', 'gml': 'http://www.opengis.net/gml',
      'core': 'http://www.opengis.net/citygml/2.0'}
USAGE = {'401': 1, '402': 1, '403': 1, '404': 1, '411': 0, '412': 0, '413': 0, '414': 0, '415': 0,
         '421': 5, '422': 5, '431': 3, '441': 3, '451': 4, '452': 3, '453': 3, '454': 0, '461': 0}
ROOF_TYPES = {'RoofSurface'}
WALL_TYPES = {'WallSurface', 'OuterCeilingSurface', 'OuterFloorSurface'}


def pos3(text):
    v = text.split()
    pts = []
    for i in range(0, len(v) - 2, 3):
        x, y = to_local(float(v[i]), float(v[i + 1]))
        pts.append((x, y, float(v[i + 2])))
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts.pop()
    # 連続する同一点(1cm未満)を除く
    out = []
    for p in pts:
        if not out or abs(p[0] - out[-1][0]) + abs(p[1] - out[-1][1]) + abs(p[2] - out[-1][2]) > 0.01:
            out.append(p)
    if len(out) > 1 and abs(out[0][0] - out[-1][0]) + abs(out[0][1] - out[-1][1]) + abs(out[0][2] - out[-1][2]) <= 0.01:
        out.pop()
    return out


def newell(r):
    nx = ny = nz = 0.0
    for i in range(len(r)):
        a, b = r[i], r[(i + 1) % len(r)]
        nx += (a[1] - b[1]) * (a[2] + b[2])
        ny += (a[2] - b[2]) * (a[0] + b[0])
        nz += (a[0] - b[0]) * (a[1] + b[1])
    return nx, ny, nz


def triangulate(ext, holes, n):
    """3D の平面多角形を三角形に。扇形で済むなら None（扇形）を返す"""
    ax = max(range(3), key=lambda i: abs(n[i]))
    u, v = [(1, 2), (2, 0), (0, 1)][ax]
    sign = 1 if n[ax] >= 0 else -1
    pts = ext + [p for h in holes for p in h]
    p2 = [(p[u], p[v]) for p in pts]
    if not holes:
        if len(ext) == 3:
            return None
        # 凸なら扇形
        s = None
        convex = True
        for i in range(len(ext)):
            a, b, c = p2[i], p2[(i + 1) % len(ext)], p2[(i + 2) % len(ext)]
            cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
            if abs(cr) < 1e-9:
                continue
            if s is None:
                s = cr > 0
            elif (cr > 0) != s:
                convex = False
                break
        if convex:
            return None
    import numpy as np
    import mapbox_earcut as earcut
    ends = [len(ext)]
    for h in holes:
        ends.append(ends[-1] + len(h))
    tri = earcut.triangulate_float64(np.array(p2, dtype=np.float64).reshape(-1, 2), np.array(ends, dtype=np.uint32))
    out = []
    for k in range(0, len(tri), 3):
        a, b, c = int(tri[k]), int(tri[k + 1]), int(tri[k + 2])
        pa, pb, pc = p2[a], p2[b], p2[c]
        cr = (pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0])
        if abs(cr) < 1e-12:
            continue
        # 三角形の向きを面の法線(=外周の向き)にそろえる
        if (cr > 0) != (sign > 0):
            b, c = c, b
        out.append((a, b, c))
    return out


def parse_unit(unit):
    """Building / BuildingPart 1つ分: (外形リスト, 面リスト, LOD1高さ)"""
    polys, ground = [], []
    for s in unit.findall('bldg:boundedBy/*', NS):
        t = s.tag.split('}')[1]
        if t not in ROOF_TYPES and t not in WALL_TYPES and t != 'GroundSurface':
            continue
        for p in s.iterfind('bldg:lod2MultiSurface//gml:Polygon', NS):
            e = p.find('gml:exterior//gml:posList', NS)
            if e is None or not e.text:
                continue
            ext = pos3(e.text)
            if len(ext) < 3:
                continue
            if t == 'GroundSurface':
                ground.append([(q[0], q[1]) for q in ext])
                continue
            holes = [h for h in (pos3(i.text) for i in p.findall('gml:interior//gml:posList', NS) if i.text) if len(h) >= 3]
            n = newell(ext)
            if math.sqrt(n[0] ** 2 + n[1] ** 2 + n[2] ** 2) / 2 < 0.05:
                continue
            roof = t in ROOF_TYPES
            if roof and n[2] < 0:       # 屋根は上向きに
                ext = ext[::-1]; holes = [h[::-1] for h in holes]; n = (-n[0], -n[1], -n[2])
            if len(ext) + sum(len(h) for h in holes) > 250:
                continue
            polys.append((roof, ext, holes, n))
    # 外形: LOD2 の地面 > LOD1 の底面 > LOD0
    fps = ground
    lod1h = None
    solid = unit.find('bldg:lod1Solid', NS)
    if solid is not None:
        faces = [pos3(e.text) for e in solid.iterfind('.//gml:posList', NS) if e.text]
        faces = [f for f in faces if len(f) >= 3]
        if faces:
            zs = [p[2] for f in faces for p in f]
            z0, z1 = min(zs), max(zs)
            lod1h = z1 - z0
            if not fps:
                fps = [[(p[0], p[1]) for p in f] for f in faces if all(abs(p[2] - z0) < 0.05 for p in f)]
    if not fps:
        for tag in ('bldg:lod0FootPrint', 'bldg:lod0RoofEdge'):
            fps = [[(p[0], p[1]) for p in pos3(e.text)] for e in unit.iterfind(tag + '//gml:posList', NS) if e.text]
            if fps:
                break
    fps = [r for r in (ccw_ring(f, FP_SIMPLIFY_M) for f in fps if len(f) >= 3) if r]
    return fps, polys, lod1h


def parse_plateau_file(path):
    from lxml import etree
    raw = open(path, 'rb').read()
    xml = zlib.decompress(raw, -15) if path.endswith('.deflate') else raw
    out = []
    for _, m in etree.iterparse(io.BytesIO(xml), tag='{%s}cityObjectMember' % NS['core'], huge_tree=True):
        b = m.find('bldg:Building', NS)
        if b is not None:
            gid = b.get('{%s}id' % NS['gml']) or ''
            units = [b] + b.findall('bldg:consistsOfBuildingPart/bldg:BuildingPart', NS)
            fps, polys, lod1h = [], [], None
            for u in units:
                f, p, h = parse_unit(u)
                fps += f; polys += p
                lod1h = lod1h if lod1h else h
            if fps:
                def txt(tag):
                    e = b.find(tag, NS)
                    return e.text.strip() if e is not None and e.text else ''
                mh = num(txt('bldg:measuredHeight')) or 0
                st = num(txt('bldg:storeysAboveGround')) or 0
                if polys:
                    zs = [p[2] for _, ext, holes, _ in polys for r in [ext] + holes for p in r]
                    h = max(zs) - min(zs)
                elif 0.5 < mh < 300:
                    h = mh
                elif lod1h and lod1h > 0.5:
                    h = lod1h
                elif st > 0:
                    h = st * 3.1 + 0.8
                else:
                    h = 7.0
                area = sum(area2(f) for f in fps) / 2
                if not polys:
                    # LOD1 の実測高さは点群の最高点なので、覆いかぶさる木まで含むことがある（境内の小さな社が20mになる等）。
                    # 階数と床面積から上限をかける
                    by_area = 4 + 0.9 * math.sqrt(max(area, 1))
                    cap = (st * 4 + 4.5 if area < 300 else max(st * 4 + 4.5, by_area)) if st >= 1 else by_area
                    h = min(h, cap)
                kind = USAGE.get(txt('bldg:usage'), 0)
                if area < 20 and h < 4:
                    kind = 4
                out.append({'id': zlib.crc32(gid.encode()), 'kind': kind, 'h': h, 'fps': fps, 'polys': polys})
        m.clear()
        while m.getprevious() is not None:
            del m.getparent()[0]
    return out


# ---------------------------------------------------------------- 出力

def encode_tile(items, tx, ty):
    ox, oy = tile_origin(tx, ty)
    buf = bytearray()
    varint(len(items), buf)
    cx = cy = 0
    for it in items:
        buf += (it['id'] & 0xffffffff).to_bytes(4, 'little')
        buf.append(it['kind'])
        varint(max(0, round(it['h'] * 10)), buf)
        varint(len(it['fps']), buf)
        for f in it['fps']:
            varint(len(f), buf)
            for x, y in f:
                qx, qy = round((x - ox) * 100), round((y - oy) * 100)
                zz(qx - cx, buf); zz(qy - cy, buf)
                cx, cy = qx, qy
        varint(len(it['polys']), buf)
        if it['polys']:
            zmin = min(p[2] for _, ext, holes, _ in it['polys'] for r in [ext] + holes for p in r)
            cz = 0
            for roof, ext, holes, n in it['polys']:
                tris = triangulate(ext, holes, n)
                pts = ext + [p for h in holes for p in h]
                buf.append((1 if roof else 0) | (2 if tris is not None else 0))
                varint(len(pts), buf)
                for x, y, z in pts:
                    qx, qy, qz = round((x - ox) * 100), round((y - oy) * 100), round((z - zmin) * 100)
                    zz(qx - cx, buf); zz(qy - cy, buf); zz(qz - cz, buf)
                    cx, cy, cz = qx, qy, qz
                if tris is not None:
                    varint(len(tris), buf)
                    for t in tris:
                        for k in t:
                            varint(k, buf)
    return gzip.compress(bytes(buf), 9, mtime=0)


def main(pbf, out, plateau_dir=None):
    os.makedirs(out, exist_ok=True)
    for f in os.listdir(out):
        if f.endswith('.bin.gz') or f == 'index.json':
            os.remove(os.path.join(out, f))

    plateau, meshes = [], set()
    if plateau_dir:
        files = sorted(glob.glob(os.path.join(plateau_dir, '*_bldg_*.gml*')))
        with Pool() as pool:
            for k, (path, res) in enumerate(zip(files, pool.imap(parse_plateau_file, files))):
                plateau += res
                if res:
                    meshes.add(mesh_code_ix(os.path.basename(path)[:8]))
                print(f'\rPLATEAU {k + 1}/{len(files)} 建物 {len(plateau)}', end='', flush=True)
        print()
    print('OSM を読み込み中…', flush=True)
    osm = read_osm(pbf)

    # PLATEAU 外形の空間索引(25m格子)
    CELL = 25.0
    grid = defaultdict(list)
    for i, b in enumerate(plateau):
        for f in b['fps']:
            xs = [p[0] for p in f]; ys = [p[1] for p in f]
            for gx in range(math.floor(min(xs) / CELL), math.floor(max(xs) / CELL) + 1):
                for gy in range(math.floor(min(ys) / CELL), math.floor(max(ys) / CELL) + 1):
                    grid[(gx, gy)].append((i, f))

    def plateau_at(x, y):
        for i, f in grid.get((math.floor(x / CELL), math.floor(y / CELL)), ()):
            if point_in(x, y, f):
                return i
        return None

    def interior(lat, lon):
        ix, iy = mesh_ix(lat, lon)
        return all((ix + dx, iy + dy) in meshes for dx in (-1, 0, 1) for dy in (-1, 0, 1))

    # OSM: 寺社の種別を PLATEAU に移し、PLATEAU と重ならないものだけ補完に使う
    fill = 0
    merged = list(plateau)
    for o in osm:
        f = o['fps'][0]
        cx, cy = centroid(f)
        hit = plateau_at(cx, cy)
        if hit is None:
            # PLATEAU の建物の重心が OSM の外形内にあるか
            for i, pf in grid.get((math.floor(cx / CELL), math.floor(cy / CELL)), ()):
                px, py = centroid(pf)
                if point_in(px, py, f):
                    hit = i
                    break
        if hit is not None:
            if o['kind'] == 2:
                plateau[hit]['kind'] = 2
            continue
        if meshes and interior(o['lat'], o['lon']):
            continue
        merged.append(o)
        fill += 1

    tiles = defaultdict(list)
    for b in merged:
        cx, cy = centroid(b['fps'][0])
        b['c'] = (cx, cy)
        tiles[tile_of_local(cx, cy)].append(b)
    total = 0
    for (tx, ty), items in sorted(tiles.items()):
        # 近い建物が続くよう、50m 帯ごとに蛇行して並べる（差分を小さくする）
        items.sort(key=lambda b: (math.floor(b['c'][1] / 50), b['c'][0] * (1 if math.floor(b['c'][1] / 50) % 2 == 0 else -1)))
        gz = encode_tile(items, tx, ty)
        with open(os.path.join(out, f'{tx}_{ty}.bin.gz'), 'wb') as f:
            f.write(gz)
        total += len(gz)
    with open(os.path.join(out, 'index.json'), 'w') as f:
        json.dump({'v': 2, 'tile': TILE, 'packTiles': 1, 'bbox': BBOX,
                   'packs': [f'{tx}_{ty}' for tx, ty in sorted(tiles)]}, f, separators=(',', ':'))
    lod2 = sum(1 for b in plateau if b['polys'])
    print(f'PLATEAU {len(plateau)}棟 (LOD2 {lod2}) / OSM補完 {fill}棟 / タイル {len(tiles)} / {total / 1e6:.1f}MB')


if __name__ == '__main__':
    if len(sys.argv) not in (3, 4):
        sys.exit(__doc__)
    main(*sys.argv[1:])
