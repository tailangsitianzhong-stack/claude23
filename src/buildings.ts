import { tileBounds, tileOf, toLatLng, toLocal } from './geo.ts';
import { PackStore } from './packs.ts';

/** LOD2 の形状（PLATEAU）。面ごとに頂点を持つ（面の間で共有しない）。z は建物の一番低い点からの高さ(m) */
export interface Lod2 {
  pos: Float32Array; // x,y(ローカル m), z
  nrm: Float32Array; // 面の法線(x東, y北, z上)
  roof: Uint8Array; // 頂点ごと: 1=屋根, 0=壁
  idx: Uint32Array; // 三角形
}

/** 建物1棟（ローカル座標 x東,y北 m。外周は反時計回り・閉じ点なし） */
export interface Building {
  xs: Float64Array; ys: Float64Array;
  height: number; kind: number; // 種別: 0一般/住宅 1商業 2寺社 3工場倉庫 4小屋 5公共
  cx: number; cy: number; // 重心(頂点平均)
  minX: number; minY: number; maxX: number; maxY: number;
  tile: string; // 重心のあるタイル
  seed: number; // 色の揺らぎ用
  id?: number; // 元データのIDのハッシュ
  lod2?: Lod2; // 屋根・壁の実形状(PLATEAU LOD2)。ない建物は外形を高さまで押し出して描く
  hidden?: boolean; // 当たり判定だけ（同じ建物の2つ目以降の外形で、形状は lod2 で描く）
}

const PACK_UDEG = 40000; // 0.04° (旧形式 v1 のパック)

function reader(bytes: Uint8Array) {
  let i = 0;
  return {
    get pos() { return i; },
    varint() {
      let r = 0, shift = 0, b: number;
      do { b = bytes[i++]; r += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80);
      return r;
    },
    zz() { const v = this.varint(); return v % 2 ? -(v + 1) / 2 : v / 2; },
    u8() { return bytes[i++]; },
    u32() { const v = (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0; i += 4; return v; },
  };
}

function makeBuilding(xs: Float64Array, ys: Float64Array, height: number, kind: number, seed: number): Building {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, sx = 0, sy = 0;
  for (let j = 0; j < xs.length; j++) {
    const x = xs[j], y = ys[j];
    sx += x; sy += y;
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const cx = sx / xs.length, cy = sy / xs.length, ll = toLatLng(cx, cy), t = tileOf(ll.lat, ll.lng);
  return { xs, ys, height, kind, cx, cy, minX, minY, maxX, maxY, tile: `${t.tx}_${t.ty}`, seed };
}

/** scripts/build-buildings.py の v2 形式（1ファイル = 1タイル）をデコード */
export function decodeBuildingTile(bytes: Uint8Array, tx: number, ty: number): Building[] {
  const r = reader(bytes);
  const b0 = tileBounds(tx, ty), o = toLocal(b0.s, b0.w);
  const tile = `${tx}_${ty}`;
  let cx = 0, cy = 0;
  const count = r.varint();
  const out: Building[] = [];
  for (let k = 0; k < count; k++) {
    const id = r.u32(), kind = r.u8(), height = r.varint() / 10;
    const seed = (Math.imul(id, 2654435761) >>> 0) / 4294967296;
    const nfp = r.varint();
    const first = out.length;
    for (let f = 0; f < nfp; f++) {
      const n = r.varint();
      const xs = new Float64Array(n), ys = new Float64Array(n);
      for (let j = 0; j < n; j++) { cx += r.zz(); cy += r.zz(); xs[j] = o.x + cx / 100; ys[j] = o.y + cy / 100; }
      const b = makeBuilding(xs, ys, height, kind, seed);
      b.id = id; b.tile = tile; // ファイルのタイルに揃える（境界付近で丸めがずれても1か所にだけ入るように）
      out.push(b);
    }
    const npoly = r.varint();
    if (!npoly) continue;
    // 面: 頂点と三角形を集める
    const pos: number[] = [], roof: number[] = [], idx: number[] = [], nrm: number[] = [];
    let cz = 0;
    for (let p = 0; p < npoly; p++) {
      const flags = r.u8(), n = r.varint(), base = pos.length / 3;
      for (let j = 0; j < n; j++) {
        cx += r.zz(); cy += r.zz(); cz += r.zz();
        pos.push(o.x + cx / 100, o.y + cy / 100, cz / 100);
        roof.push(flags & 1);
      }
      const t0 = idx.length;
      if (flags & 2) {
        const nt = r.varint();
        for (let j = 0; j < nt * 3; j++) idx.push(base + r.varint());
      } else {
        for (let j = 1; j + 1 < n; j++) idx.push(base, base + j, base + j + 1);
      }
      // 面の法線 = 三角形の外積の和
      let nx = 0, ny = 0, nz = 0;
      for (let j = t0; j < idx.length; j += 3) {
        const a = idx[j] * 3, b = idx[j + 1] * 3, c = idx[j + 2] * 3;
        const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
        const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
        nx += uy * vz - uz * vy; ny += uz * vx - ux * vz; nz += ux * vy - uy * vx;
      }
      const l = Math.hypot(nx, ny, nz) || 1;
      for (let j = 0; j < n; j++) nrm.push(nx / l, ny / l, nz / l);
    }
    if (out.length > first) {
      out[first].lod2 = { pos: new Float32Array(pos), nrm: new Float32Array(nrm), roof: new Uint8Array(roof), idx: new Uint32Array(idx) };
      for (let j = first + 1; j < out.length; j++) out[j].hidden = true;
    }
  }
  return out;
}

/** 旧形式(v1, OSM のみ・0.04°パック)。テスト用に残す */
export function decodeBuildingPack(bytes: Uint8Array, px: number, py: number): Building[] {
  const r = reader(bytes);
  const count = r.varint();
  const out: Building[] = [];
  for (let k = 0; k < count; k++) {
    const n = r.varint(), hdm = r.varint(), kind = r.u8();
    const xs = new Float64Array(n), ys = new Float64Array(n);
    let la = py * PACK_UDEG, lo = px * PACK_UDEG;
    for (let j = 0; j < n; j++) {
      la += r.zz(); lo += r.zz();
      const p = toLocal(la / 1e6, lo / 1e6);
      xs[j] = p.x; ys[j] = p.y;
    }
    out.push(makeBuilding(xs, ys, hdm / 10, kind, (Math.imul(la ^ (lo << 7), 2654435761) >>> 0) / 4294967296));
  }
  return out;
}

/** 同梱の建物データ（1ファイル = 1タイル）。遠くなったタイルは evict で手放す */
export class BuildingStore {
  private store = new PackStore<Building[]>('buildings', '.bin.gz', (bytes, px, py) => decodeBuildingTile(bytes, px, py));

  /** タイルの建物。範囲外・データなしは空配列。取得失敗は例外 */
  async forTile(tx: number, ty: number): Promise<Building[]> {
    return (await this.store.packForTile(tx, ty)) ?? [];
  }

  evict(tx: number, ty: number): void { this.store.evict(tx, ty); }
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
