#!/usr/bin/env python3
"""PLATEAU 京都市の CityGML から建物(bldg)の .gml だけを取り出して保存する。

ZIP 全体(約2.7GB)は落とさず、HTTP の Range 要求で必要なファイルの圧縮データだけ取得する(約370MB)。
保存形式は ZIP 内の raw deflate そのまま(<名前>.gml.deflate)。build-buildings.py が読む。

使い方:
  python3 scripts/fetch-plateau.py <保存先フォルダ> [CityGML ZIP の URL]
URL を省略すると、G空間情報センターのカタログ(plateau-26100-kyoto-shi-2025)から CityGML の URL を引く。
データ: 3D都市モデル(Project PLATEAU)京都市(国土交通省)
"""
import json, os, struct, sys, urllib.request, zipfile, io, re

CKAN = 'https://www.geospatial.jp/ckan/api/3/action/package_show?id=plateau-26100-kyoto-shi-2025'
UA = {'User-Agent': 'kyoto-drive-data-builder'}


def get(url, rng=None):
    h = dict(UA)
    if rng:
        h['Range'] = f'bytes={rng[0]}-{rng[1]}'
    for attempt in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=120) as r:
                return r.read()
        except Exception as e:  # 一時的な失敗は再試行
            if attempt == 4:
                raise
            print('retry', e, file=sys.stderr)


class RangeFile(io.RawIOBase):
    """ZIP の目次を読むための、Range 要求で読むファイル"""
    def __init__(self, url):
        self.url = url; self.pos = 0
        with urllib.request.urlopen(urllib.request.Request(url, method='HEAD', headers=UA), timeout=60) as r:
            self.size = int(r.headers['Content-Length'])
    def seekable(self): return True
    def readable(self): return True
    def tell(self): return self.pos
    def seek(self, off, whence=0):
        self.pos = off if whence == 0 else self.pos + off if whence == 1 else self.size + off
        return self.pos
    def readinto(self, b):
        n = min(len(b), self.size - self.pos)
        if n <= 0:
            return 0
        d = get(self.url, (self.pos, self.pos + n - 1))
        b[:len(d)] = d; self.pos += len(d)
        return len(d)


def citygml_url():
    pkg = json.loads(get(CKAN))['result']
    for r in pkg['resources']:
        if r['name'].startswith('CityGML'):
            return r['url']
    sys.exit('CityGML の URL が見つかりません')


def main(out, url=None):
    url = url or citygml_url()
    print('source', url)
    os.makedirs(out, exist_ok=True)
    z = zipfile.ZipFile(io.BufferedReader(RangeFile(url), buffer_size=1 << 20))
    members = [i for i in z.infolist() if re.match(r'.*udx/bldg/[^/]+\.gml$', i.filename)]
    print(len(members), 'files', sum(i.compress_size for i in members) / 1e6, 'MB')
    with open(os.path.join(out, 'source.json'), 'w') as f:
        json.dump({'url': url}, f)
    for k, i in enumerate(members):
        name = os.path.basename(i.filename) + '.deflate'
        path = os.path.join(out, name)
        if os.path.exists(path) and os.path.getsize(path) == i.compress_size:
            continue
        if i.compress_type != zipfile.ZIP_DEFLATED:
            sys.exit(f'未対応の圧縮形式: {i.filename}')
        head = get(url, (i.header_offset, i.header_offset + 29))
        n, m = struct.unpack('<HH', head[26:30])
        start = i.header_offset + 30 + n + m
        data = get(url, (start, start + i.compress_size - 1))
        with open(path + '.tmp', 'wb') as f:
            f.write(data)
        os.replace(path + '.tmp', path)
        print(f'{k + 1}/{len(members)} {name} {len(data) / 1e6:.1f}MB', flush=True)


if __name__ == '__main__':
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    main(*sys.argv[1:3])
