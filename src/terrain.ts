import { toLatLng } from './geo.ts';

// 国土地理院 標高タイル(PNG)。1ピクセル = 標高値(0.01m単位)をRGBに格納。ズーム14で約8m/px。
const Z = 14;
const SIZE = 256;
const N = 2 ** Z * SIZE; // 全世界のピクセル数
const URL_BASE = 'https://cyberjapandata.gsi.go.jp/xyz/dem_png';

/** RGB → 標高(m)。無効値は NaN */
export function decodeDem(r: number, g: number, b: number): number {
  const x = r * 65536 + g * 256 + b;
  if (x === 8388608) return NaN;
  return (x < 8388608 ? x : x - 16777216) * 0.01;
}

/** 緯度経度 → ズーム14のグローバルピクセル座標（小数） */
export function toPixel(lat: number, lng: number): { px: number; py: number } {
  const phi = (lat * Math.PI) / 180;
  return { px: ((lng + 180) / 360) * N, py: ((1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2) * N };
}

type Tile = Float32Array | null; // null = データなし(海など)

/** 標高の読み込みと、ローカル座標(x東,y北 m)での標高取得 */
export class Terrain {
  private tiles = new Map<string, Tile>();
  private loading = new Map<string, Promise<void>>();
  failed = 0;

  /** テスト用: タイルを直接セット */
  setTile(tx: number, ty: number, data: Float32Array | null): void { this.tiles.set(`${tx}_${ty}`, data); }

  private async loadTile(tx: number, ty: number): Promise<void> {
    const k = `${tx}_${ty}`;
    if (this.tiles.has(k)) return;
    let p = this.loading.get(k);
    if (!p) {
      p = (async () => {
        try {
          const res = await fetch(`${URL_BASE}/${Z}/${tx}/${ty}.png`);
          if (!res.ok) { this.tiles.set(k, null); return; }
          const bmp = await createImageBitmap(await res.blob());
          const cv = document.createElement('canvas');
          cv.width = bmp.width; cv.height = bmp.height;
          const ctx = cv.getContext('2d', { willReadFrequently: true })!;
          ctx.drawImage(bmp, 0, 0);
          const px = ctx.getImageData(0, 0, SIZE, SIZE).data;
          const h = new Float32Array(SIZE * SIZE);
          for (let i = 0; i < SIZE * SIZE; i++) h[i] = decodeDem(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
          this.tiles.set(k, h);
        } catch { this.failed++; this.tiles.set(k, null); }
      })().finally(() => this.loading.delete(k));
      this.loading.set(k, p);
    }
    return p;
  }

  /** ローカル座標の矩形をカバーするタイルを全て読み込む */
  async ensureRect(x0: number, y0: number, x1: number, y1: number): Promise<void> {
    const corners = [toLatLng(x0, y0), toLatLng(x1, y0), toLatLng(x0, y1), toLatLng(x1, y1)].map((c) => toPixel(c.lat, c.lng));
    const minX = Math.floor((Math.min(...corners.map((c) => c.px)) - 1) / SIZE), maxX = Math.floor((Math.max(...corners.map((c) => c.px)) + 1) / SIZE);
    const minY = Math.floor((Math.min(...corners.map((c) => c.py)) - 1) / SIZE), maxY = Math.floor((Math.max(...corners.map((c) => c.py)) + 1) / SIZE);
    const jobs: Promise<void>[] = [];
    for (let tx = minX; tx <= maxX; tx++) for (let ty = minY; ty <= maxY; ty++) jobs.push(this.loadTile(tx, ty));
    await Promise.all(jobs);
  }

  private pix(ix: number, iy: number): number {
    const t = this.tiles.get(`${Math.floor(ix / SIZE)}_${Math.floor(iy / SIZE)}`);
    if (!t) return NaN;
    return t[(iy - Math.floor(iy / SIZE) * SIZE) * SIZE + (ix - Math.floor(ix / SIZE) * SIZE)];
  }

  /** ローカル座標(x東,y北 m)の標高(m)。データなし・未読込は 0（海面扱い） */
  heightAt(x: number, y: number): number {
    const ll = toLatLng(x, y);
    const { px, py } = toPixel(ll.lat, ll.lng);
    return this.heightAtPixel(px, py);
  }

  heightAtPixel(px: number, py: number): number {
    // ピクセル中心基準の双線形補間
    const fx = px - 0.5, fy = py - 0.5;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const tx = fx - ix, ty = fy - iy;
    const h00 = this.pix(ix, iy), h10 = this.pix(ix + 1, iy), h01 = this.pix(ix, iy + 1), h11 = this.pix(ix + 1, iy + 1);
    const vals = [h00, h10, h01, h11];
    const ok = vals.filter((v) => !Number.isNaN(v));
    if (ok.length === 0) return 0;
    const fill = ok.reduce((a, b) => a + b, 0) / ok.length; // 欠損は周囲の平均で埋める
    const g = (v: number) => (Number.isNaN(v) ? fill : v);
    return (g(h00) * (1 - tx) + g(h10) * tx) * (1 - ty) + (g(h01) * (1 - tx) + g(h11) * tx) * ty;
  }
}
