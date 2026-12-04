import * as THREE from 'three';
import type { Terrain } from './terrain.ts';
import { BuildingCollider } from './buildings.ts';
import { appendRibbon } from './ribbon.ts';
import { tileOf, toLatLng } from './geo.ts';
import { waterAsBuilding, waterStore, type WaterPack, type WaterPoly } from './water.ts';

const PACK_TILES = 5;
const LIFT = 0.1;

/** 長い辺を maxLen 以下に分割（広い水面でも地形に沿った高さになるように） */
function subdivide(xs: ArrayLike<number>, ys: ArrayLike<number>, maxLen: number): THREE.Vector2[] {
  const out: THREE.Vector2[] = [];
  for (let i = 0; i < xs.length; i++) {
    const j = (i + 1) % xs.length, dx = xs[j] - xs[i], dy = ys[j] - ys[i], n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / maxLen));
    for (let k = 0; k < n; k++) out.push(new THREE.Vector2(xs[i] + (dx * k) / n, ys[i] + (dy * k) / n));
  }
  return out;
}

/**
 * 川・池・水路。0.04°四方のパックを車の周りだけ読み込んでメッシュ化し、当たり判定(水面の外形)に登録する。
 * 水面は地形の高さに貼り付く（川は堤防の高さの平らな面）。一度読み込んだパックは破棄しない（データが小さいため）。
 */
export class WaterLayer {
  readonly collider = new BuildingCollider();
  private store = waterStore();
  private packs = new Map<string, 'loading' | 'done'>();
  private seenPoly = new Set<number>();
  private seenLine = new Set<number>();
  private mat = new THREE.MeshLambertMaterial({ color: 0x4f8fc0, emissive: 0x0b2a40, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -3 });
  private scene: THREE.Scene; private terrain: Terrain; private radiusPacks: number;
  polyCount = 0; lineCount = 0;

  constructor(scene: THREE.Scene, terrain: Terrain, radiusPacks = 1) { this.scene = scene; this.terrain = terrain; this.radiusPacks = radiusPacks; }

  /** 現在地の周りのパックが全て読み込み済みか */
  ready(x: number, y: number): boolean {
    const ll = toLatLng(x, y), t = tileOf(ll.lat, ll.lng);
    return this.packs.get(`${Math.floor(t.tx / PACK_TILES)}_${Math.floor(t.ty / PACK_TILES)}`) === 'done';
  }

  update(x: number, y: number): void {
    const ll = toLatLng(x, y), t = tileOf(ll.lat, ll.lng);
    const px = Math.floor(t.tx / PACK_TILES), py = Math.floor(t.ty / PACK_TILES);
    if ([...this.packs.values()].filter((v) => v === 'loading').length >= 1) return;
    const order: [number, number][] = [];
    for (let dx = -this.radiusPacks; dx <= this.radiusPacks; dx++) for (let dy = -this.radiusPacks; dy <= this.radiusPacks; dy++) order.push([dx, dy]);
    order.sort((a, b) => a[0] ** 2 + a[1] ** 2 - (b[0] ** 2 + b[1] ** 2));
    for (const [dx, dy] of order) {
      const key = `${px + dx}_${py + dy}`;
      if (this.packs.has(key)) continue;
      this.packs.set(key, 'loading');
      void this.load(px + dx, py + dy, key);
      return;
    }
  }

  private async load(px: number, py: number, key: string): Promise<void> {
    let pack: WaterPack | null | undefined;
    try { pack = await this.store.packForTile(px * PACK_TILES, py * PACK_TILES); } catch { this.packs.delete(key); return; } // 失敗 → 次回再試行
    if (!pack) { this.packs.set(key, 'done'); return; }
    const polys = pack.polys.filter((p) => !this.seenPoly.has(p.id));
    const lines = pack.lines.filter((l) => !this.seenLine.has(l.id));
    polys.forEach((p) => this.seenPoly.add(p.id)); lines.forEach((l) => this.seenLine.add(l.id));
    // 当たり判定は標高の読み込みを待たずに先に有効にする
    this.collider.addTile(key, polys.map(waterAsBuilding));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of polys) { x0 = Math.min(x0, p.minX); y0 = Math.min(y0, p.minY); x1 = Math.max(x1, p.maxX); y1 = Math.max(y1, p.maxY); }
    for (const l of lines) for (const q of l.pts) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
    if (x0 < Infinity) await this.terrain.ensureRect(x0 - 20, y0 - 20, x1 + 20, y1 + 20);
    const pos: number[] = [], idx: number[] = [];
    for (const p of polys) this.addPoly(p, pos, idx);
    const lineOut = { pos, idx };
    for (const l of lines) appendRibbon(lineOut, l.pts, Math.max(1.2, l.width), LIFT, (x, y) => this.terrain.heightAt(x, y), null);
    if (idx.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setIndex(new THREE.Uint32BufferAttribute(idx, 1));
      const n = new Float32Array(pos.length); for (let i = 1; i < n.length; i += 3) n[i] = 1;
      g.setAttribute('normal', new THREE.BufferAttribute(n, 3));
      this.scene.add(new THREE.Mesh(g, this.mat));
    }
    this.polyCount += polys.length; this.lineCount += lines.length;
    this.packs.set(key, 'done');
  }

  private addPoly(p: WaterPoly, pos: number[], idx: number[]): void {
    const ring = subdivide(p.xs, p.ys, 30);
    const tris = THREE.ShapeUtils.triangulateShape(ring, []);
    const base = pos.length / 3;
    for (const v of ring) pos.push(v.x, this.terrain.heightAt(v.x, v.y) + LIFT, -v.y);
    for (const [a, b, c] of tris) {
      const area = (ring[b].x - ring[a].x) * (ring[c].y - ring[a].y) - (ring[c].x - ring[a].x) * (ring[b].y - ring[a].y);
      if (area >= 0) idx.push(base + a, base + b, base + c); else idx.push(base + a, base + c, base + b);
    }
  }
}
