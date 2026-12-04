import * as THREE from 'three';
import type { Terrain } from './terrain.ts';
import { BuildingCollider, BuildingStore, type Building } from './buildings.ts';
import { tileBounds, tileOf, toLatLng, toLocal } from './geo.ts';

// 種別ごとの壁・屋根の色(sRGB。THREE.Color が線形に変換して頂点色にする)。seed で少し揺らす
const WALLS: number[][] = [
  [0xe8e2d6, 0xd9d2c4, 0xcfc8ba, 0xbfb6a6, 0x8f7f6c, 0x6e6152, 0xf0ede6], // 一般/住宅(漆喰・板張り・サイディング)
  [0xd6d9dc, 0xc4cad0, 0xe2ded7, 0xb8bfc6], // 商業/オフィス
  [0x7a5a3c, 0x6b4e33, 0x8a6a48], // 寺社(木)
  [0xb7bcc0, 0xa9b1b8, 0xc7c9c4], // 工場/倉庫
  [0x9a958c, 0xb0aaa0], // 小屋
  [0xece6d8, 0xdcd6c8], // 学校/公共
];
const ROOFS: number[][] = [
  [0x4a4f57, 0x3f444b, 0x575b60, 0x6a5e52], // 瓦・スレート
  [0x9a9d9f, 0xadb0b2], // 平らな屋上
  [0x3b4240, 0x46504c], // 寺社の瓦
  [0x8e959b, 0x7d868c],
  [0x6f6a63],
  [0x9c9f9f],
];
const WINDOWS = [true, true, false, true, false, true];

function windowTexture(): THREE.Texture {
  const c = document.createElement('canvas'); c.width = 64; c.height = 64;
  const g = c.getContext('2d')!;
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, 64, 64);
  g.fillStyle = '#4b5966'; g.fillRect(12, 14, 40, 30); // 窓(1マス=幅3.2m×1階3.2m)
  g.fillStyle = '#6c7c8a'; g.fillRect(12, 14, 40, 6);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

interface TileState { key: string; mesh: THREE.Mesh | null; alive: boolean; bs: Building[] | null; byId: Map<number, Building> | null; done: boolean }

/**
 * 同梱の建物データを、車の周り(radius m)のタイルだけ読み込んで描画し、当たり判定に登録する。
 * 遠くなったタイルはメッシュと当たり判定を破棄する。
 */
export class BuildingLayer {
  readonly store = new BuildingStore();
  readonly collider = new BuildingCollider();
  private tiles = new Map<string, TileState>();
  private loading = 0;
  private wallMat: THREE.MeshLambertMaterial;
  private roofMat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  visibleCount = 0;
  /** 実写テクスチャ版を表示中の建物ID（参照数）。自前のメッシュからは外す */
  private hiddenIds = new Map<number, number>();

  private scene: THREE.Scene; private terrain: Terrain; private radius: number;

  constructor(scene: THREE.Scene, terrain: Terrain, radius: number) {
    this.scene = scene; this.terrain = terrain; this.radius = radius;
    const tex = windowTexture();
    this.wallMat = new THREE.MeshLambertMaterial({ vertexColors: true, map: tex, side: THREE.DoubleSide }); // LOD2 の面は向きがそろっていないことがある
  }

  setAnisotropy(n: number) { if (this.wallMat.map) { this.wallMat.map.anisotropy = n; this.wallMat.map.needsUpdate = true; } }

  /** 現在地のタイルの当たり判定が用意できているか */
  readyAt(x: number, y: number): boolean {
    const ll = toLatLng(x, y), t = tileOf(ll.lat, ll.lng);
    return this.collider.hasTile(`${t.tx}_${t.ty}`);
  }

  /** 範囲のタイルの建物メッシュまで用意できているか */
  meshReady(x0: number, y0: number, x1: number, y1: number): boolean {
    const a = toLatLng(x0, y0), b = toLatLng(x1, y1), t0 = tileOf(a.lat, a.lng), t1 = tileOf(b.lat, b.lng);
    for (let tx = t0.tx; tx <= t1.tx; tx++) for (let ty = t0.ty; ty <= t1.ty; ty++) if (!this.tiles.get(`${tx}_${ty}`)?.done) return false;
    return true;
  }

  /** 建物の一番低い点を置く高さ（読み込み済みのタイルにある建物だけ） */
  baseOf(id: number): number | undefined {
    for (const st of this.tiles.values()) { const b = st.byId?.get(id); if (b) return groundBase(b, this.terrain).base; }
    return undefined;
  }

  hide(ids: number[]): void {
    for (const id of ids) this.hiddenIds.set(id, (this.hiddenIds.get(id) ?? 0) + 1);
    this.rebuildFor(ids);
  }

  unhide(ids: number[]): void {
    for (const id of ids) { const n = (this.hiddenIds.get(id) ?? 0) - 1; if (n > 0) this.hiddenIds.set(id, n); else this.hiddenIds.delete(id); }
    this.rebuildFor(ids);
  }

  private rebuildFor(ids: number[]) {
    const set = new Set(ids);
    for (const st of this.tiles.values()) {
      if (!st.done || !st.byId) continue;
      let hit = false;
      for (const id of set) if (st.byId.has(id)) { hit = true; break; }
      if (hit) this.setMesh(st);
    }
  }

  private setMesh(st: TileState) {
    if (st.mesh) { this.scene.remove(st.mesh); st.mesh.geometry.dispose(); this.visibleCount -= (st.mesh.userData.count as number) ?? 0; st.mesh = null; }
    const bs = (st.bs ?? []).filter((b) => b.id === undefined || !this.hiddenIds.has(b.id));
    if (!bs.length) return;
    const mesh = buildTileMesh(bs, this.terrain, [this.wallMat, this.roofMat]);
    mesh.userData.count = bs.length;
    st.mesh = mesh;
    this.scene.add(mesh);
    this.visibleCount += bs.length;
  }

  update(x: number, y: number): void {
    const ll = toLatLng(x, y), c = tileOf(ll.lat, ll.lng);
    const want: { tx: number; ty: number; d: number }[] = [];
    const reach = Math.ceil(this.radius / 700) + 1;
    for (let dx = -reach; dx <= reach; dx++) for (let dy = -reach; dy <= reach; dy++) {
      const d = this.distToTile(x, y, c.tx + dx, c.ty + dy);
      if (d <= this.radius) want.push({ tx: c.tx + dx, ty: c.ty + dy, d });
    }
    want.sort((a, b) => a.d - b.d);
    for (const w of want) {
      if (this.loading >= 2) break;
      const key = `${w.tx}_${w.ty}`;
      if (this.tiles.has(key)) continue;
      const st: TileState = { key, mesh: null, alive: true, bs: null, byId: null, done: false };
      this.tiles.set(key, st);
      this.loading++;
      void this.load(w.tx, w.ty, st).finally(() => this.loading--);
    }
    // 遠くなったタイルを破棄（境目でちらつかないよう余裕をもたせる）
    for (const [key, st] of this.tiles) {
      const [tx, ty] = key.split('_').map(Number);
      if (this.distToTile(x, y, tx, ty) > this.radius + 400) this.unload(st);
    }
  }

  private distToTile(x: number, y: number, tx: number, ty: number): number {
    const b = tileBounds(tx, ty), p0 = toLocal(b.s, b.w), p1 = toLocal(b.n, b.e);
    const dx = Math.max(p0.x - x, 0, x - p1.x), dy = Math.max(p0.y - y, 0, y - p1.y);
    return Math.hypot(dx, dy);
  }

  private unload(st: TileState) {
    st.alive = false;
    this.tiles.delete(st.key);
    this.collider.removeTile(st.key);
    const [tx, ty] = st.key.split('_').map(Number);
    this.store.evict(tx, ty); // 形状データ(LOD2)は大きいので、メモリに残さない
    if (st.mesh) { this.scene.remove(st.mesh); st.mesh.geometry.dispose(); this.visibleCount -= (st.mesh.userData.count as number) ?? 0; }
  }

  private async load(tx: number, ty: number, st: TileState): Promise<void> {
    let bs: Building[];
    try { bs = await this.store.forTile(tx, ty); } catch { this.tiles.delete(st.key); return; } // 次の update で再試行
    if (!st.alive) return;
    this.collider.addTile(st.key, bs); // 当たり判定は描画より先に有効にする
    if (!bs.length) { st.done = true; return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const b of bs) { x0 = Math.min(x0, b.minX); y0 = Math.min(y0, b.minY); x1 = Math.max(x1, b.maxX); y1 = Math.max(y1, b.maxY); }
    await this.terrain.ensureRect(x0 - 10, y0 - 10, x1 + 10, y1 + 10);
    if (!st.alive) return;
    st.bs = bs;
    st.byId = new Map();
    for (const b of bs) if (b.id !== undefined && !b.hidden) st.byId.set(b.id, b);
    this.setMesh(st);
    st.done = true;
  }
}

/** 建物を置く高さ: 斜面では低い側に合わせて埋める(base)。gavg/gmax は押し出し(LOD1)の屋根の高さ用 */
export function groundBase(b: Building, terrain: Terrain): { base: number; gmin: number; gmax: number; gavg: number } {
  let gmin = Infinity, gmax = -Infinity, gsum = 0;
  const n = b.xs.length;
  for (let i = 0; i < n; i++) { const g = terrain.heightAt(b.xs[i], b.ys[i]); gmin = Math.min(gmin, g); gmax = Math.max(gmax, g); gsum += g; }
  return { base: gmin - 0.3, gmin, gmax, gavg: gsum / n };
}

/** タイル内の建物を1つのメッシュに（グループ0=壁, 1=屋根）。LOD2 のある建物は実形状、ない建物は外形を押し出す */
export function buildTileMesh(bs: Building[], terrain: Terrain, mats: THREE.Material[]): THREE.Mesh {
  let wallV = 0, roofV = 0;
  for (const b of bs) {
    if (b.hidden) continue;
    if (b.lod2) { for (const f of b.lod2.roof) if (f) roofV++; else wallV++; } else { wallV += b.xs.length * 4; roofV += b.xs.length; }
  }
  const V = wallV + roofV;
  const pos = new Float32Array(V * 3), nor = new Float32Array(V * 3), uv = new Float32Array(V * 2), col = new Uint8Array(V * 3);
  const wallIdx: number[] = [], roofIdx: number[] = [];
  const cw = new THREE.Color(), cr = new THREE.Color();
  let wv = 0, rv = wallV; // 屋根の頂点は壁の後ろにまとめる（グループ分けのため）
  const put = (roof: boolean, x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, w: number, c: THREE.Color) => {
    const v = roof ? rv++ : wv++;
    pos[v * 3] = x; pos[v * 3 + 1] = y; pos[v * 3 + 2] = z;
    nor[v * 3] = nx; nor[v * 3 + 1] = ny; nor[v * 3 + 2] = nz;
    uv[v * 2] = u; uv[v * 2 + 1] = w;
    col[v * 3] = Math.round(c.r * 255); col[v * 3 + 1] = Math.round(c.g * 255); col[v * 3 + 2] = Math.round(c.b * 255);
    return v;
  };

  for (const b of bs) {
    if (b.hidden) continue;
    const n = b.xs.length;
    const k = Math.min(b.kind, WALLS.length - 1);
    const wl = WALLS[k], rf = ROOFS[k];
    cw.set(wl[Math.floor(b.seed * wl.length) % wl.length]);
    cr.set(rf[Math.floor(b.seed * 7.3 * rf.length) % rf.length]);
    const shade = 0.92 + ((b.seed * 13.7) % 1) * 0.16; cw.multiplyScalar(shade);
    // 地面: 斜面では低い側に合わせて埋め、高さは平均の地面から
    const { base, gmin, gmax, gavg } = groundBase(b, terrain);
    const hasWin = WINDOWS[k] && b.height >= 4.5;

    if (b.lod2) {
      // 実形状: 一番低い点を地面(低い側)に合わせる
      const { pos: p, nrm, roof, idx } = b.lod2;
      const map = new Uint32Array(roof.length);
      for (let i = 0; i < roof.length; i++) {
        const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2];
        const nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
        let u = 0.05, w = 0.05;
        if (!roof[i] && hasWin) {
          // 壁の水平方向に沿って窓を並べる
          const hl = Math.hypot(nx, ny) || 1;
          u = (x * -ny + y * nx) / hl / 3.2; w = z / 3.2;
        }
        map[i] = put(roof[i] === 1, x, base + z, -y, nx, nz, -ny, u, w, roof[i] ? cr : cw);
      }
      for (let j = 0; j < idx.length; j += 3) {
        const a = map[idx[j]], bb = map[idx[j + 1]], c = map[idx[j + 2]];
        (roof[idx[j]] ? roofIdx : wallIdx).push(a, bb, c);
      }
      continue;
    }

    const top = Math.max(gavg + b.height, gmax + 2.5);
    // 壁
    let s = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = b.xs[i], ay = b.ys[i], bx = b.xs[j], by = b.ys[j];
      const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
      const nx = dy / len, ny = -dx / len; // 反時計回りの外向き法線(ローカル)
      const u0 = hasWin ? s / 3.2 : 0.05, u1 = hasWin ? (s + len) / 3.2 : 0.05;
      const vb = hasWin ? (base - gmin) / 3.2 : 0.05, vt = hasWin ? (top - gmin) / 3.2 : 0.05;
      const a0 = put(false, ax, base, -ay, nx, 0, -ny, u0, vb, cw), b0 = put(false, bx, base, -by, nx, 0, -ny, u1, vb, cw);
      const b1 = put(false, bx, top, -by, nx, 0, -ny, u1, vt, cw), a1 = put(false, ax, top, -ay, nx, 0, -ny, u0, vt, cw);
      wallIdx.push(a0, b0, b1, a0, b1, a1);
      s += len;
    }
    // 屋根(平ら)
    const contour = Array.from({ length: n }, (_, i) => new THREE.Vector2(b.xs[i], b.ys[i]));
    const ids = Array.from({ length: n }, (_, i) => put(true, b.xs[i], top, -b.ys[i], 0, 1, 0, 0.05, 0.05, cr));
    for (const [p, q, r] of THREE.ShapeUtils.triangulateShape(contour, [])) {
      const area = (b.xs[q] - b.xs[p]) * (b.ys[r] - b.ys[p]) - (b.xs[r] - b.xs[p]) * (b.ys[q] - b.ys[p]);
      if (area >= 0) roofIdx.push(ids[p], ids[q], ids[r]); else roofIdx.push(ids[p], ids[r], ids[q]); // 上から見て反時計回り
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
  const idx = new Uint32Array(wallIdx.length + roofIdx.length);
  idx.set(wallIdx); idx.set(roofIdx, wallIdx.length);
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.addGroup(0, wallIdx.length, 0);
  g.addGroup(wallIdx.length, roofIdx.length, 1);
  g.computeBoundingSphere();
  return new THREE.Mesh(g, mats);
}
