import { tileBounds } from './geo.ts';

/** scripts/build-*.py が出力する index.json */
export interface PackIndex { tile: number; packTiles: number; bbox: [number, number, number, number]; packs: string[] }

const BASE = ((import.meta as any).env?.BASE_URL as string | undefined) ?? '/';

/** gzip 済みファイルを取得（サーバーが自動展開した場合はそのまま） */
export async function fetchMaybeGzip(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  let buf = new Uint8Array(await res.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  }
  return buf;
}

/**
 * 同梱データ(0.04°四方のパック)の読み込み。パックは1回だけ取得・デコードしてキャッシュする。
 * dir: public/ 以下のフォルダ名, ext: パックの拡張子
 */
export class PackStore<T> {
  private index: Promise<PackIndex | null> | null = null;
  private packs = new Map<string, Promise<T | null>>();

  private dir: string; private ext: string; private decode: (bytes: Uint8Array, px: number, py: number) => T;
  constructor(dir: string, ext: string, decode: (bytes: Uint8Array, px: number, py: number) => T) { this.dir = dir; this.ext = ext; this.decode = decode; }

  getIndex(): Promise<PackIndex | null> {
    this.index ??= fetchMaybeGzip(`${BASE}${this.dir}/index.json`).then((b) => JSON.parse(new TextDecoder().decode(b)) as PackIndex).catch(() => null);
    return this.index;
  }

  /** タイルを含むパック。範囲外なら undefined、データのないパックなら null。取得失敗は例外（次回また取得を試みる） */
  async packForTile(tx: number, ty: number): Promise<T | null | undefined> {
    const idx = await this.getIndex();
    if (!idx) return undefined;
    const b = tileBounds(tx, ty);
    const [s, w, n, e] = idx.bbox;
    if (b.s < s || b.n > n || b.w < w || b.e > e) return undefined;
    const px = Math.floor(tx / idx.packTiles), py = Math.floor(ty / idx.packTiles);
    const key = `${px}_${py}`;
    if (!idx.packs.includes(key)) return null;
    let p = this.packs.get(key);
    if (!p) {
      p = fetchMaybeGzip(`${BASE}${this.dir}/${key}${this.ext}`).then((bytes) => this.decode(bytes, px, py));
      p.catch(() => this.packs.delete(key));
      this.packs.set(key, p);
    }
    return p;
  }

  /** タイルを含むパックのキャッシュを手放す（次に必要になったら取り直す） */
  evict(tx: number, ty: number): void {
    void this.getIndex().then((idx) => {
      if (idx) this.packs.delete(`${Math.floor(tx / idx.packTiles)}_${Math.floor(ty / idx.packTiles)}`);
    });
  }
}
