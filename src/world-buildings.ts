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

interface TileState { key: string; mesh: THREE.Mesh | null; alive: boolean }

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
  private roofMat = new THREE.MeshLambertMaterial({ vertexColors: true });
  visibleCount = 0;

  private scene: THREE.Scene; private terrain: Terrain; private radius: number;

  constructor(scene: THREE.Scene, terrain: Terrain, radius: number) {
    this.scene = scene; this.terrain = terrain; this.radius = radius;
    const tex = windowTexture();
    this.wallMat = new THREE.MeshLambertMaterial({ vertexColors: true, map: tex });
  }

  setAnisotropy(n: number) { if (this.wallMat.map) { this.wallMat.map.anisotropy = n; this.wallMat.map.needsUpdate = true; } }

  /** 現在地のタイルの当たり判定が用意できているか */
  readyAt(x: number, y: number): boolean {
    const ll = toLatLng(x, y), t = tileOf(ll.lat, ll.lng);
    return this.collider.hasTile(`${t.tx}_${t.ty}`);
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
      const st: TileState = { key, mesh: null, alive: true };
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
    if (st.mesh) { this.scene.remove(st.mesh); st.mesh.geometry.dispose(); this.visibleCount -= (st.mesh.userData.count as number) ?? 0; }
  }

  private async load(tx: number, ty: number, st: TileState): Promise<void> {
    let bs: Building[];
    try { bs = await this.store.forTile(tx, ty); } catch { this.tiles.delete(st.key); return; } // 次の update で再試行
    if (!st.alive) return;
    this.collider.addTile(st.key, bs); // 当たり判定は描画より先に有効にする
    if (!bs.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const b of bs) { x0 = Math.min(x0, b.minX); y0 = Math.min(y0, b.minY); x1 = Math.max(x1, b.maxX); y1 = Math.max(y1, b.maxY); }
    await this.terrain.ensureRect(x0 - 10, y0 - 10, x1 + 10, y1 + 10);
    if (!st.alive) return;
    const mesh = buildTileMesh(bs, this.terrain, [this.wallMat, this.roofMat]);
    mesh.userData.count = bs.length;
    st.mesh = mesh;
    this.scene.add(mesh);
    this.visibleCount += bs.length;
  }
}

/** タイル内の建物を1つのメッシュに（グループ0=壁, 1=屋根） */
export function buildTileMesh(bs: Building[], terrain: Terrain, mats: THREE.Material[]): THREE.Mesh {
  let wallV = 0, roofV = 0;
  for (const b of bs) { wallV += b.xs.length * 4; roofV += b.xs.length; }
  const V = wallV + roofV;
  const pos = new Float32Array(V * 3), nor = new Float32Array(V * 3), uv = new Float32Array(V * 2), col = new Uint8Array(V * 3);
  const wallIdx: number[] = [], roofIdx: number[] = [];
  const cw = new THREE.Color(), cr = new THREE.Color();
  let v = 0;
  const put = (x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, w: number, c: THREE.Color) => {
    pos[v * 3] = x; pos[v * 3 + 1] = y; pos[v * 3 + 2] = z;
    nor[v * 3] = nx; nor[v * 3 + 1] = ny; nor[v * 3 + 2] = nz;
    uv[v * 2] = u; uv[v * 2 + 1] = w;
    col[v * 3] = Math.round(c.r * 255); col[v * 3 + 1] = Math.round(c.g * 255); col[v * 3 + 2] = Math.round(c.b * 255);
    return v++;
  };

  // 屋根の頂点は壁の後ろにまとめる（グループ分けのため）
  let rv = wallV;
  const putRoof = (x: number, y: number, z: number, c: THREE.Color) => {
    const save = v; v = rv; const id = put(x, y, z, 0, 1, 0, 0, 0, c); rv = v; v = save; return id;
  };

  for (const b of bs) {
    const n = b.xs.length;
    const k = Math.min(b.kind, WALLS.length - 1);
    const wl = WALLS[k], rf = ROOFS[k];
    cw.set(wl[Math.floor(b.seed * wl.length) % wl.length]);
    cr.set(rf[Math.floor(b.seed * 7.3 * rf.length) % rf.length]);
    const shade = 0.92 + ((b.seed * 13.7) % 1) * 0.16; cw.multiplyScalar(shade);
    // 地面: 斜面では低い側に合わせて埋め、高さは平均の地面から
    let gmin = Infinity, gmax = -Infinity, gsum = 0;
    for (let i = 0; i < n; i++) { const g = terrain.heightAt(b.xs[i], b.ys[i]); gmin = Math.min(gmin, g); gmax = Math.max(gmax, g); gsum += g; }
    const base = gmin - 0.3, top = Math.max(gsum / n + b.height, gmax + 2.5);
    const hasWin = WINDOWS[k] && b.height >= 4.5;
    // 壁
    let s = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = b.xs[i], ay = b.ys[i], bx = b.xs[j], by = b.ys[j];
      const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
      const nx = dy / len, ny = -dx / len; // 反時計回りの外向き法線(ローカル)
      const u0 = hasWin ? s / 3.2 : 0.05, u1 = hasWin ? (s + len) / 3.2 : 0.05;
      const vb = hasWin ? (base - gmin) / 3.2 : 0.05, vt = hasWin ? (top - gmin) / 3.2 : 0.05;
      const a0 = put(ax, base, -ay, nx, 0, -ny, u0, vb, cw), b0 = put(bx, base, -by, nx, 0, -ny, u1, vb, cw);
      const b1 = put(bx, top, -by, nx, 0, -ny, u1, vt, cw), a1 = put(ax, top, -ay, nx, 0, -ny, u0, vt, cw);
      wallIdx.push(a0, b0, b1, a0, b1, a1);
      s += len;
    }
    // 屋根(平ら)
    const contour = Array.from({ length: n }, (_, i) => new THREE.Vector2(b.xs[i], b.ys[i]));
    const ids = Array.from({ length: n }, (_, i) => putRoof(b.xs[i], top, -b.ys[i], cr));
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
