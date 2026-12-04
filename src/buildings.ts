import { toLocal, tileOf } from './geo.ts';
import { PackStore } from './packs.ts';

/** 建物1棟（ローカル座標 x東,y北 m。外周は反時計回り・閉じ点なし） */
export interface Building {
  xs: Float64Array; ys: Float64Array;
  height: number; kind: number; // 種別: 0一般/住宅 1商業 2寺社 3工場倉庫 4小屋 5公共
  cx: number; cy: number; // 重心(頂点平均)
  minX: number; minY: number; maxX: number; maxY: number;
  tile: string; // 重心のあるタイル
  seed: number; // 色の揺らぎ用
}

const PACK_UDEG = 40000; // 0.04° (scripts/build-buildings.py と一致)

/** scripts/build-buildings.py のバイナリをデコード */
export function decodeBuildingPack(bytes: Uint8Array, px: number, py: number): Building[] {
  let i = 0;
  const varint = () => {
    let r = 0, shift = 0, b: number;
    do { b = bytes[i++]; r += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80);
    return r;
  };
  const zz = () => { const v = varint(); return v % 2 ? -(v + 1) / 2 : v / 2; };
  const count = varint();
  const out: Building[] = [];
  for (let k = 0; k < count; k++) {
    const n = varint(), hdm = varint(), kind = bytes[i++];
    const xs = new Float64Array(n), ys = new Float64Array(n);
    let la = py * PACK_UDEG, lo = px * PACK_UDEG, sla = 0, slo = 0;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, sx = 0, sy = 0;
    for (let j = 0; j < n; j++) {
      la += zz(); lo += zz(); sla += la; slo += lo;
      const p = toLocal(la / 1e6, lo / 1e6);
      xs[j] = p.x; ys[j] = p.y; sx += p.x; sy += p.y;
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    const t = tileOf(sla / n / 1e6, slo / n / 1e6);
    out.push({ xs, ys, height: hdm / 10, kind, cx: sx / n, cy: sy / n, minX, minY, maxX, maxY, tile: `${t.tx}_${t.ty}`, seed: (Math.imul(la ^ (lo << 7), 2654435761) >>> 0) / 4294967296 });
  }
  return out;
}

/** 同梱の建物データ。タイル(重心で振り分け)単位で返す */
export class BuildingStore {
  private store = new PackStore<Map<string, Building[]>>('buildings', '.bin.gz', (bytes, px, py) => {
    const byTile = new Map<string, Building[]>();
    for (const b of decodeBuildingPack(bytes, px, py)) {
      const arr = byTile.get(b.tile);
      if (arr) arr.push(b); else byTile.set(b.tile, [b]);
    }
    return byTile;
  });

  /** タイルの建物。範囲外・データなしは空配列。取得失敗は例外 */
  async forTile(tx: number, ty: number): Promise<Building[]> {
    const pack = await this.store.packForTile(tx, ty);
    return pack?.get(`${tx}_${ty}`) ?? [];
  }
}

export interface Contact { dx: number; dy: number; nx: number; ny: number; depth: number; height?: number }

const CELL = 16;

/** 建物の当たり判定（2Dの外形 × 車体の円）。タイル単位で追加・削除できる空間グリッド */
export class BuildingCollider {
  private items: (Building | null)[] = [];
  private free: number[] = [];
  private grid = new Map<number, number[]>();
  private byTile = new Map<string, number[]>();
  private stamp = new Uint32Array(0);
  private tick = 0;

  private key(cx: number, cy: number) { return (cx + 32768) * 65536 + (cy + 32768); }
  private cellsOf(b: Building, f: (k: number) => void) {
    for (let cx = Math.floor(b.minX / CELL); cx <= Math.floor(b.maxX / CELL); cx++)
      for (let cy = Math.floor(b.minY / CELL); cy <= Math.floor(b.maxY / CELL); cy++) f(this.key(cx, cy));
  }

  get size(): number { return this.items.length - this.free.length; }
  hasTile(key: string): boolean { return this.byTile.has(key); }

  addTile(key: string, buildings: Building[]): void {
    if (this.byTile.has(key)) return;
    const ids: number[] = [];
    for (const b of buildings) {
      const id = this.free.pop() ?? this.items.length;
      this.items[id] = b;
      ids.push(id);
      this.cellsOf(b, (k) => { const a = this.grid.get(k); if (a) a.push(id); else this.grid.set(k, [id]); });
    }
    this.byTile.set(key, ids);
    if (this.stamp.length < this.items.length) { const s = new Uint32Array(this.items.length * 2); s.set(this.stamp); this.stamp = s; }
  }

  removeTile(key: string): void {
    const ids = this.byTile.get(key);
    if (!ids) return;
    const dead = new Set(ids);
    for (const id of ids) {
      this.cellsOf(this.items[id]!, (k) => {
        const a = this.grid.get(k);
        if (!a) return;
        const f = a.filter((x) => !dead.has(x));
        if (f.length) this.grid.set(k, f); else this.grid.delete(k);
      });
      this.items[id] = null;
      this.free.push(id);
    }
    this.byTile.delete(key);
  }

  /** 円(x,y,r)が建物にめり込んでいれば、最も深い接触を返す（押し出し量と外向き法線） */
  contact(x: number, y: number, r: number): Contact | null {
    this.tick = (this.tick + 1) >>> 0 || 1;
    let best: Contact | null = null;
    for (let cx = Math.floor((x - r) / CELL); cx <= Math.floor((x + r) / CELL); cx++)
      for (let cy = Math.floor((y - r) / CELL); cy <= Math.floor((y + r) / CELL); cy++) {
        const ids = this.grid.get(this.key(cx, cy));
        if (!ids) continue;
        for (const id of ids) {
          if (this.stamp[id] === this.tick) continue;
          this.stamp[id] = this.tick;
          const b = this.items[id]!;
          if (x + r < b.minX || x - r > b.maxX || y + r < b.minY || y - r > b.maxY) continue;
          const c = circleVsPolygon(x, y, r, b.xs, b.ys);
          if (c && (!best || c.depth > best.depth)) { c.height = b.height; best = c; }
        }
      }
    return best;
  }
}

/** 円と多角形(反時計回り)の接触。めり込みがなければ null */
export function circleVsPolygon(x: number, y: number, r: number, xs: ArrayLike<number>, ys: ArrayLike<number>): Contact | null {
  const n = xs.length;
  let inside = false, bestD2 = Infinity, qx = 0, qy = 0, enx = 0, eny = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = xs[j], ay = ys[j], bx = xs[i], by = ys[i];
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
    const px = ax + dx * t, py = ay + dy * t, d2 = (x - px) ** 2 + (y - py) ** 2;
    if (d2 < bestD2) { bestD2 = d2; qx = px; qy = py; const l = Math.sqrt(len2) || 1; enx = dy / l; eny = -dx / l; } // 反時計回りの外向き法線
  }
  const d = Math.sqrt(bestD2);
  if (inside) {
    // 中心が建物の中: 最寄りの辺の外へ、半径ぶん押し出す
    const nx = d > 1e-6 ? (qx - x) / d : enx, ny = d > 1e-6 ? (qy - y) / d : eny;
    return { dx: nx * (d + r), dy: ny * (d + r), nx, ny, depth: d + r };
  }
  if (d >= r) return null;
  const nx = d > 1e-6 ? (x - qx) / d : enx, ny = d > 1e-6 ? (y - qy) / d : eny;
  return { dx: nx * (r - d), dy: ny * (r - d), nx, ny, depth: r - d };
}
