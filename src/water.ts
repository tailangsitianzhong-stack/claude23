import { toLocal } from './geo.ts';
import { PackStore } from './packs.ts';
import type { Building } from './buildings.ts';

export interface WaterPoly { id: number; xs: Float64Array; ys: Float64Array; minX: number; minY: number; maxX: number; maxY: number }
export interface WaterLine { id: number; pts: { x: number; y: number }[]; width: number; kind: number } // kind: 0川 1運河 2小川
export interface WaterPack { polys: WaterPoly[]; lines: WaterLine[] }

const PACK_UDEG = 40000; // 0.04° (scripts/build-water.py と一致)

/** scripts/build-water.py のバイナリをデコード */
export function decodeWaterPack(bytes: Uint8Array, px: number, py: number): WaterPack {
  let i = 0;
  const varint = () => { let r = 0, shift = 0, b: number; do { b = bytes[i++]; r += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80); return r; };
  const zz = () => { const v = varint(); return v % 2 ? -(v + 1) / 2 : v / 2; };
  const polys: WaterPoly[] = [], lines: WaterLine[] = [];
  const np = varint();
  for (let k = 0; k < np; k++) {
    const id = varint(), n = varint();
    const xs = new Float64Array(n), ys = new Float64Array(n);
    let la = py * PACK_UDEG, lo = px * PACK_UDEG, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let j = 0; j < n; j++) {
      la += zz(); lo += zz();
      const p = toLocal(la / 1e6, lo / 1e6);
      xs[j] = p.x; ys[j] = p.y;
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    polys.push({ id, xs, ys, minX, minY, maxX, maxY });
  }
  const nl = varint();
  for (let k = 0; k < nl; k++) {
    const id = varint(), n = varint(), width = varint() / 10, kind = bytes[i++];
    const pts: { x: number; y: number }[] = [];
    let la = py * PACK_UDEG, lo = px * PACK_UDEG;
    for (let j = 0; j < n; j++) { la += zz(); lo += zz(); pts.push(toLocal(la / 1e6, lo / 1e6)); }
    lines.push({ id, pts, width, kind });
  }
  return { polys, lines };
}

/** 水面を当たり判定(建物と同じ仕組み)に登録するための形に変換 */
export function waterAsBuilding(w: WaterPoly): Building {
  return { xs: w.xs, ys: w.ys, height: 0, kind: 0, cx: (w.minX + w.maxX) / 2, cy: (w.minY + w.maxY) / 2, minX: w.minX, minY: w.minY, maxX: w.maxX, maxY: w.maxY, tile: '', seed: 0 };
}

export const waterStore = () => new PackStore<WaterPack>('water', '.bin.gz', decodeWaterPack);
