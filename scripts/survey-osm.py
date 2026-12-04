#!/usr/bin/env python3
"""京都市域のOSMタグの充実度を数える（街のリアル化の調査用）。
使い方: python3 scripts/survey-osm.py kansai.osm.pbf out.json
"""
import osmium, sys, math, json
from collections import Counter, defaultdict
BBOX = (34.88, 135.42, 35.32, 135.88)
CORE = (34.985, 135.735, 35.04, 135.80)   # 市役所周辺 約6km四方（中京・下京・東山の中心部）

def inb(b, lat, lon): return b[0] <= lat <= b[2] and b[1] <= lon <= b[3]

C = {'all': Counter(), 'core': Counter()}
L = {'all': Counter(), 'core': Counter()}   # 長さ(km)
def hit(reg, key, n=1): C[reg][key] += n

def dist(pts):
    d = 0
    for (a, b), (c, e) in zip(pts, pts[1:]):
        dy = (c - a) * 111320; dx = (e - b) * 111320 * math.cos(math.radians(a))
        d += math.hypot(dx, dy)
    return d / 1000

ROADS = set('motorway trunk primary secondary tertiary unclassified residential living_street service road '
            'motorway_link trunk_link primary_link secondary_link tertiary_link'.split())

class H(osmium.SimpleHandler):
    def node(self, n):
        if not n.location.valid(): return
        lat, lon = n.location.lat, n.location.lon
        if not inb(BBOX, lat, lon): return
        regs = ['all'] + (['core'] if inb(CORE, lat, lon) else [])
        t = n.tags
        if len(t) == 0: return
        for r in regs:
            hw = t.get('highway')
            if hw in ('crossing', 'street_lamp', 'traffic_signals', 'stop', 'give_way', 'bus_stop', 'speed_camera', 'milestone'):
                hit(r, 'node highway=' + hw)
            if hw == 'crossing':
                hit(r, 'node crossing=' + t.get('crossing', '(none)'))
                if 'crossing:markings' in t: hit(r, 'node crossing:markings=*')
            if 'traffic_sign' in t: hit(r, 'node traffic_sign=*')
            if t.get('natural') == 'tree': hit(r, 'node natural=tree')
            if t.get('power') in ('pole', 'tower'): hit(r, 'node power=' + t['power'])
            if t.get('man_made') in ('utility_pole', 'street_cabinet', 'torii'): hit(r, 'node man_made=' + t['man_made'])
            if 'barrier' in t: hit(r, 'node barrier=' + t['barrier'])
            if t.get('railway') in ('level_crossing', 'crossing', 'station', 'stop'): hit(r, 'node railway=' + t['railway'])
            if t.get('amenity') in ('vending_machine', 'post_box', 'bench', 'waste_basket', 'telephone', 'bicycle_parking'):
                hit(r, 'node amenity=' + t['amenity'])
            if t.get('amenity') == 'place_of_worship': hit(r, 'node place_of_worship')
            if 'torii' in (t.get('man_made', ''), t.get('historic', ''), t.get('building', '')): hit(r, 'node torii(any)')

    def way(self, w):
        t = w.tags
        if len(t) == 0: return
        pts = []
        for nd in w.nodes:
            if not nd.location.valid(): return
            pts.append((nd.location.lat, nd.location.lon))
        if len(pts) < 2: return
        mlat = sum(p[0] for p in pts) / len(pts); mlon = sum(p[1] for p in pts) / len(pts)
        if not inb(BBOX, mlat, mlon): return
        regs = ['all'] + (['core'] if inb(CORE, mlat, mlon) else [])
        km = dist(pts)
        for r in regs:
            hw = t.get('highway')
            if hw in ROADS:
                L[r]['road km'] += km
                for k in ('lanes', 'turn:lanes', 'sidewalk', 'sidewalk:left', 'sidewalk:right', 'sidewalk:both',
                          'width', 'surface', 'lit', 'maxspeed', 'placement', 'cycleway', 'parking:lane:both',
                          'parking:both', 'lane_markings'):
                    if k in t: L[r]['road km with ' + k] += km
            if hw in ('footway', 'path', 'pedestrian', 'steps', 'cycleway'):
                L[r]['highway=' + hw + ' km'] += km
                if t.get('footway') in ('sidewalk', 'crossing'): L[r]['footway=' + t['footway'] + ' km'] += km
            if 'barrier' in t:
                L[r]['barrier=' + t['barrier'] + ' km'] += km
                hit(r, 'way barrier=' + t['barrier'])
            if t.get('natural') in ('tree_row', 'wood', 'scrub', 'grassland'): hit(r, 'way natural=' + t['natural'])
            if 'landuse' in t: hit(r, 'way landuse=' + t['landuse'])
            if t.get('leisure') in ('park', 'garden', 'pitch', 'playground'): hit(r, 'way leisure=' + t['leisure'])
            if t.get('amenity') == 'parking': hit(r, 'way amenity=parking')
            if 'railway' in t: L[r]['railway=' + t['railway'] + ' km'] += km
            if t.get('power') in ('line', 'minor_line'): L[r]['power=' + t['power'] + ' km'] += km
            if 'area:highway' in t: hit(r, 'way area:highway=' + t['area:highway'])
            if t.get('man_made') in ('bridge', 'embankment', 'torii'): hit(r, 'way man_made=' + t['man_made'])
            b = t.get('building')
            if b and b != 'no':
                hit(r, 'building')
                for k in ('height', 'building:levels', 'roof:shape', 'roof:material', 'roof:colour', 'roof:levels',
                          'roof:height', 'building:colour', 'building:material', 'min_height', 'building:min_level'):
                    if k in t: hit(r, 'building ' + k)
                if 'roof:shape' in t: hit(r, 'roof:shape=' + t['roof:shape'])
                if b in ('temple', 'shrine', 'church'): hit(r, 'building=' + b)
            if 'building:part' in t: hit(r, 'building:part')
            if t.get('amenity') == 'place_of_worship': hit(r, 'way place_of_worship')

h = H()
h.apply_file(sys.argv[1], locations=True, idx='flex_mem')
out = {}
for r in ('all', 'core'):
    out[r] = {**{k: v for k, v in sorted(C[r].items())}, **{k: round(v, 1) for k, v in sorted(L[r].items())}}
json.dump(out, open(sys.argv[2], 'w'), ensure_ascii=False, indent=1)
print('done')
