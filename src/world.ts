import * as THREE from 'three';
import { Terrain } from './terrain.ts';
import { RoadLoader, type WayInfo } from './roads.ts';
import { bridgeHeight, cumulative } from './bridge.ts';

// ローカル座標(x東, y北 m) → three.js (X東, Y上, Z=-北)
export const tx = (x: number) => x;
export const tz = (y: number) => -y;

const HORIZON = 0xc9dcec;

type RoadClass = 'major' | 'mid' | 'minor';
const classOf = (hw: string): RoadClass =>
  /^(motorway|trunk|primary)/.test(hw) ? 'major' : /^(secondary|tertiary)/.test(hw) ? 'mid' : 'minor';

function dashTexture(): THREE.Texture {
  const c = document.createElement('canvas'); c.width = 8; c.height = 64;
  const g = c.getContext('2d')!; g.fillStyle = '#fff'; g.fillRect(0, 0, 8, 32);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export class World {
  readonly scene = new THREE.Scene();
  readonly terrain = new Terrain();
  private chunkSize = 512;
  private step = 8;
  private ring: number;
  private chunks = new Map<string, THREE.Mesh>();
  private building = new Set<string>();
  private groundMat = new THREE.MeshLambertMaterial({ vertexColors: true });
  private roadMats: Record<RoadClass, THREE.Material>;
  private lineMat: THREE.Material;
  private sky: THREE.Mesh;
  roadTiles = 0;

  private roads: RoadLoader;

  constructor(roads: RoadLoader, opts: { ring: number }) {
    this.roads = roads;
    this.ring = opts.ring;
    const far = (this.ring + 0.6) * this.chunkSize;
    this.scene.fog = new THREE.Fog(HORIZON, far * 0.35, far);

    // 光
    this.scene.add(new THREE.HemisphereLight(0xdfeaff, 0x7a7266, 1.5));
    const sun = new THREE.DirectionalLight(0xfff2dd, 2.4);
    sun.position.set(-300, 500, 250);
    this.scene.add(sun);

    // 空
    const geo = new THREE.SphereGeometry(far * 3, 24, 12);
    const cols: number[] = [];
    const top = new THREE.Color(0x4f86d6), hor = new THREE.Color(HORIZON), c = new THREE.Color();
    const p = geo.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const t = Math.max(0, Math.min(1, p.getY(i) / (far * 3) * 1.8));
      c.copy(hor).lerp(top, Math.pow(t, 0.6)); cols.push(c.r, c.g, c.b);
    }
    geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    this.sky = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false }));
    this.sky.renderOrder = -10;
    this.scene.add(this.sky);

    // 道路の材質（大きい道路ほど手前に描いて重なり部分のちらつきを防ぐ）
    const mk = (color: number, units: number) => new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: units });
    this.roadMats = { major: mk(0x3a3d42, -6), mid: mk(0x45484d, -5), minor: mk(0x53565a, -4) };
    this.lineMat = new THREE.MeshBasicMaterial({ map: dashTexture(), transparent: true, alphaTest: 0.5, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -8 });

    roads.onWays = (key, ways) => { void this.buildRoadTile(key, ways); };
  }

  /** 地形の標高(m) */
  heightAt(x: number, y: number): number { return this.terrain.heightAt(x, y); }

  /** 車が走る路面の高さ。橋の上/下を refZ(現在高さ)で見分ける */
  groundAt(x: number, y: number, refZ: number): number {
    return this.roads.network.surfaceHeight(x, y, this.terrain.heightAt(x, y), refZ);
  }

  /** 現在地の地形チャンクが用意できているか */
  hasChunkAt(x: number, y: number): boolean {
    return this.chunks.has(`${Math.floor(x / this.chunkSize)}_${Math.floor(y / this.chunkSize)}`);
  }

  /** 毎フレーム: 車の周りの地形チャンクを読み込み、遠いものを破棄する。空は常にカメラに追従 */
  update(carX: number, carY: number, cam: THREE.Vector3): void {
    this.sky.position.copy(cam);
    const S = this.chunkSize, ci = Math.floor(carX / S), cj = Math.floor(carY / S), R = this.ring;
    const want: { i: number; j: number; d: number }[] = [];
    for (let di = -R; di <= R; di++) for (let dj = -R; dj <= R; dj++) want.push({ i: ci + di, j: cj + dj, d: di * di + dj * dj });
    want.sort((a, b) => a.d - b.d);
    for (const w of want) {
      const k = `${w.i}_${w.j}`;
      if (this.chunks.has(k) || this.building.has(k)) continue;
      if (this.building.size >= 2) break;
      this.building.add(k);
      void this.buildChunk(w.i, w.j).finally(() => this.building.delete(k));
    }
    for (const [k, m] of this.chunks) {
      const [i, j] = k.split('_').map(Number);
      if (Math.abs(i - ci) > R + 1 || Math.abs(j - cj) > R + 1) { this.scene.remove(m); m.geometry.dispose(); this.chunks.delete(k); }
    }
  }

  private async buildChunk(ci: number, cj: number): Promise<void> {
    const S = this.chunkSize, st = this.step, n = S / st, x0 = ci * S, y0 = cj * S;
    await this.terrain.ensureRect(x0 - st, y0 - st, x0 + S + st, y0 + S + st);

    // 標高グリッド（法線計算用に外側1マス分を余分に取る）
    const W = n + 3;
    const H = new Float32Array(W * W);
    for (let j = -1; j <= n + 1; j++) for (let i = -1; i <= n + 1; i++) H[(j + 1) * W + (i + 1)] = this.terrain.heightAt(x0 + i * st, y0 + j * st);
    const h = (i: number, j: number) => H[(j + 1) * W + (i + 1)];

    const V = n + 1;
    const pos = new Float32Array(V * V * 3), nor = new Float32Array(V * V * 3), col = new Float32Array(V * V * 3);
    const grass = new THREE.Color(0x6a8a45), urban = new THREE.Color(0x8e8b83), forest = new THREE.Color(0x2f5a33), rock = new THREE.Color(0x857a68), c = new THREE.Color();
    for (let j = 0; j < V; j++) for (let i = 0; i < V; i++) {
      const k = (j * V + i) * 3, ht = h(i, j);
      pos[k] = i * st; pos[k + 1] = ht; pos[k + 2] = -(j * st);
      const dhdx = (h(i + 1, j) - h(i - 1, j)) / (2 * st), dhdn = (h(i, j + 1) - h(i, j - 1)) / (2 * st);
      const len = Math.hypot(dhdx, 1, dhdn);
      nor[k] = -dhdx / len; nor[k + 1] = 1 / len; nor[k + 2] = dhdn / len;
      // 色: 盆地の平地は市街地(灰色)、斜面は草地、標高が上がると森、急斜面は岩
      const slope = 1 - nor[k + 1];
      const wx = x0 + i * st, wy = y0 + j * st;
      const noise = (Math.sin(wx * 0.045) * Math.cos(wy * 0.037) + Math.sin(wx * 0.011 + wy * 0.017)) * 0.5;
      const f = Math.max(0, Math.min(1, (ht - 95) / 90));
      const green = Math.max(0, Math.min(1, (slope - 0.004) * 60)) * 0.8 + Math.max(0, noise) * 0.25; // 平らなほど市街地
      c.copy(urban).lerp(grass, Math.min(1, green)).lerp(forest, f).lerp(rock, Math.max(0, Math.min(1, (slope - 0.06) * 5)) * 0.8);
      const shade = 1 + noise * 0.06;
      col[k] = c.r * shade; col[k + 1] = c.g * shade; col[k + 2] = c.b * shade;
    }
    const idx = new Uint32Array(n * n * 6);
    let q = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = j * V + i, b = a + 1, d = a + V, e = d + 1;
      idx[q++] = a; idx[q++] = b; idx[q++] = e; idx[q++] = a; idx[q++] = e; idx[q++] = d;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    const mesh = new THREE.Mesh(g, this.groundMat);
    mesh.position.set(x0, 0, -y0);
    this.chunks.set(`${ci}_${cj}`, mesh);
    this.scene.add(mesh);
  }

  // ---- 道路メッシュ ----
  private async buildRoadTile(tileKey: string, ways: WayInfo[]): Promise<void> {
    // 道路はタイルの外まで延びることがあるので、全ての道路を含む範囲の標高を読み込む
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const w of ways) for (const p of w.pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
    await this.terrain.ensureRect(x0 - 20, y0 - 20, x1 + 20, y1 + 20);

    const acc: Record<RoadClass, { pos: number[]; idx: number[] }> = { major: { pos: [], idx: [] }, mid: { pos: [], idx: [] }, minor: { pos: [], idx: [] } };
    const line = { pos: [] as number[], uv: [] as number[], idx: [] as number[] };
    const base: Record<RoadClass, number> = { major: 0.16, mid: 0.14, minor: 0.12 };

    for (const w of ways) {
      const cls = classOf(w.highway);
      // 橋は両端の地面を結んで持ち上げる。路面高さは当たり判定にも登録する
      let bridgeH: ((s: number) => number) | null = null;
      if (w.bridge && w.pts.length >= 2) {
        const cum = cumulative(w.pts), len = cum[cum.length - 1];
        const h0 = this.terrain.heightAt(w.pts[0].x, w.pts[0].y), h1 = this.terrain.heightAt(w.pts[w.pts.length - 1].x, w.pts[w.pts.length - 1].y);
        bridgeH = (s) => bridgeHeight(h0, h1, len, s);
        this.roads.network.setWayHeights(w.id, cum.map((s) => bridgeH!(s) + base[cls]));
      }
      this.addRibbon(w, w.width, base[cls], bridgeH, acc[cls]);
      if (w.width >= 5.8 && !w.oneway && cls !== 'minor') this.addRibbon(w, 0.16, base[cls] + 0.03, bridgeH, line, true);
    }

    const group = new THREE.Group();
    for (const cls of ['major', 'mid', 'minor'] as RoadClass[]) {
      const a = acc[cls];
      if (!a.idx.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(a.pos, 3));
      g.setIndex(new THREE.Uint32BufferAttribute(a.idx, 1));
      g.computeVertexNormals();
      for (let i = 0; i < g.attributes.normal.count; i++) g.attributes.normal.setXYZ(i, 0, 1, 0); // 路面は常に上向き
      const m = new THREE.Mesh(g, this.roadMats[cls]);
      group.add(m);
    }
    if (line.idx.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(line.pos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(line.uv, 2));
      g.setIndex(new THREE.Uint32BufferAttribute(line.idx, 1));
      group.add(new THREE.Mesh(g, this.lineMat));
    }
    this.scene.add(group);
    this.roadTiles++;
  }

  /** 道路の中心線に沿った帯(リボン)を作る。地面に沿う道路は左右の端ごとに地形の高さへ貼り付ける */
  private addRibbon(w: WayInfo, width: number, lift: number, bridgeH: ((s: number) => number) | null,
    out: { pos: number[]; idx: number[]; uv?: number[] }, withUv = false): void {
    // 約5m間隔に分割
    const pts: { x: number; y: number; s: number }[] = [];
    let s = 0;
    for (let i = 0; i + 1 < w.pts.length; i++) {
      const a = w.pts[i], b = w.pts[i + 1];
      const L = Math.hypot(b.x - a.x, b.y - a.y), n = Math.max(1, Math.ceil(L / 5));
      for (let k = 0; k < n; k++) pts.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n, s: s + (L * k) / n });
      s += L;
    }
    const last = w.pts[w.pts.length - 1];
    pts.push({ x: last.x, y: last.y, s });
    if (pts.length < 2) return;

    const half = width / 2, v0 = out.pos.length / 3;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], pa = pts[Math.max(0, i - 1)], pb = pts[Math.min(pts.length - 1, i + 1)];
      let tx_ = pb.x - pa.x, ty_ = pb.y - pa.y;
      const tl = Math.hypot(tx_, ty_) || 1; tx_ /= tl; ty_ /= tl;
      const nx = -ty_, ny = tx_; // 左向き法線
      // 曲がり角では内側に食い込まないよう、前後の線分の向きで幅を補正
      const d1x = p.x - pa.x, d1y = p.y - pa.y, d2x = pb.x - p.x, d2y = pb.y - p.y;
      const l1 = Math.hypot(d1x, d1y), l2 = Math.hypot(d2x, d2y);
      let miter = 1;
      if (l1 > 1e-6 && l2 > 1e-6) { const cosA = (d1x * d2x + d1y * d2y) / (l1 * l2); miter = Math.min(1.8, 1 / Math.max(0.55, Math.sqrt((1 + cosA) / 2))); }
      const lx = p.x + nx * half * miter, ly = p.y + ny * half * miter, rx = p.x - nx * half * miter, ry = p.y - ny * half * miter;
      const hl = bridgeH ? bridgeH(p.s) : this.terrain.heightAt(lx, ly);
      const hr = bridgeH ? bridgeH(p.s) : this.terrain.heightAt(rx, ry);
      out.pos.push(lx, hl + lift, -ly, rx, hr + lift, -ry);
      out.uv?.push(0, p.s / 10, 1, p.s / 10);
    }
    void withUv;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = v0 + i * 2;
      out.idx.push(a, a + 1, a + 3, a, a + 3, a + 2);
    }
  }
}
