import * as THREE from 'three';
import { Terrain } from './terrain.ts';
import { RoadLoader, type WayInfo } from './roads.ts';
import { bridgeHeight, cumulative } from './bridge.ts';
import { appendRibbon, type RibbonOut } from './ribbon.ts';
import { composePhoto, groundPhotoMaterial, roadPhotoMaterial } from './photo.ts';

// ローカル座標(x東, y北 m) → three.js (X東, Y上, Z=-北)
export const tx = (x: number) => x;
export const tz = (y: number) => -y;

const HORIZON = 0xc9dcec;

type RoadClass = 'major' | 'mid' | 'minor';
const ROAD_UNITS: Record<RoadClass, number> = { major: -6, mid: -5, minor: -4 };

/** 航空写真の解像度: チャンクの距離(車のチャンクから何個目か)ごと。[ズーム, テクスチャの一辺px] */
const PHOTO_LEVELS: [number, number][] = [[18, 1024], [17, 512], [16, 256]];
/** チャンクの外側にも写真を少し広く取る(m)。チャンク境界をまたぐ道路の三角形もはみ出さずに貼れる */
const PHOTO_MARGIN = 32;

interface Chunk {
  mesh: THREE.Mesh;
  level: number; // 写真の段階(-1 = なし)
  loading: number; // 読み込み中の段階(-1 = なし)
  tex: THREE.Texture | null;
  groundMat: THREE.Material | null;
  roadMats: Partial<Record<RoadClass, THREE.Material>>;
  alive: boolean;
}
const classOf = (hw: string): RoadClass =>
  /^(motorway|trunk|primary)/.test(hw) ? 'major' : /^(secondary|tertiary)/.test(hw) ? 'mid' : 'minor';

function dashTexture(): THREE.Texture {
  const c = document.createElement('canvas'); c.width = 8; c.height = 64;
  const g = c.getContext('2d')!; g.fillStyle = '#fff'; g.fillRect(0, 0, 8, 32);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** 一方通行の矢印（上向き=進行方向、24mごとに1つ。長さ約5.6m×幅約1.5m） */
function arrowTexture(): THREE.Texture {
  const c = document.createElement('canvas'); c.width = 32; c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#ffffff';
  g.beginPath(); g.moveTo(16, 105); g.lineTo(31, 135); g.lineTo(21, 135); g.lineTo(21, 165); g.lineTo(11, 165); g.lineTo(11, 135); g.lineTo(1, 135); g.closePath(); g.fill();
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
  private chunks = new Map<string, Chunk>();
  /** 道路メッシュ(チャンクごとに分割済み)。写真の準備ができたら材質を差し替える */
  private roadByChunk = new Map<string, Set<THREE.Mesh>>();
  private photoOn = true;
  private photoBuilding = 0;
  photoStats = { chunks: 0, tiles: 0, missing: 0 };
  private building = new Set<string>();
  private groundMat = new THREE.MeshLambertMaterial({ vertexColors: true });
  private roadMats: Record<RoadClass, THREE.Material>;
  private lineMat: THREE.Material;
  private arrowMat: THREE.Material;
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
    const mk = (color: number, cls: RoadClass) => new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: ROAD_UNITS[cls] });
    this.roadMats = { major: mk(0x3a3d42, 'major'), mid: mk(0x45484d, 'mid'), minor: mk(0x53565a, 'minor') };
    this.lineMat = new THREE.MeshBasicMaterial({ map: dashTexture(), transparent: true, alphaTest: 0.5, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -8 });

    this.lineMat.visible = !this.photoOn;
    this.arrowMat = new THREE.MeshBasicMaterial({ map: arrowTexture(), transparent: true, alphaTest: 0.5, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -9 });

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

  /** 航空写真の ON/OFF。OFF では従来の色分けした地面と単色の道路に戻す */
  setPhoto(on: boolean): void {
    this.photoOn = on;
    this.lineMat.visible = !on; // 写真には実際の白線が写っているので、作った中央線は出さない
    if (!on) for (const [k, c] of this.chunks) this.dropPhoto(k, c);
  }
  get photo(): boolean { return this.photoOn; }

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
    for (const [k, c] of this.chunks) {
      const [i, j] = k.split('_').map(Number);
      if (Math.abs(i - ci) > R + 1 || Math.abs(j - cj) > R + 1) {
        c.alive = false;
        this.dropPhoto(k, c);
        this.scene.remove(c.mesh); c.mesh.geometry.dispose(); this.chunks.delete(k);
      }
    }
    if (this.photoOn) this.updatePhotos(ci, cj);
  }

  /** 近いチャンクほど細かい航空写真に（近い順に、同時に2枚まで作る） */
  private updatePhotos(ci: number, cj: number) {
    const todo: { k: string; c: Chunk; lv: number; d: number }[] = [];
    for (const [k, c] of this.chunks) {
      if (c.loading >= 0) continue;
      const [i, j] = k.split('_').map(Number);
      const d = Math.max(Math.abs(i - ci), Math.abs(j - cj));
      const lv = Math.min(PHOTO_LEVELS.length - 1, Math.max(0, d - 1));
      if (lv !== c.level) todo.push({ k, c, lv, d });
    }
    todo.sort((a, b) => a.d - b.d);
    for (const t of todo) {
      if (this.photoBuilding >= 2) break;
      void this.loadPhoto(t.k, t.c, t.lv);
    }
  }

  private async loadPhoto(key: string, c: Chunk, lv: number): Promise<void> {
    const [ci, cj] = key.split('_').map(Number);
    const S = this.chunkSize, M = PHOTO_MARGIN, x0 = ci * S - M, y0 = cj * S - M;
    c.loading = lv; this.photoBuilding++;
    try {
      const [zoom, size] = PHOTO_LEVELS[lv];
      const r = await composePhoto(x0, y0, x0 + S + 2 * M, y0 + S + 2 * M, zoom, size, () => c.alive && this.photoOn);
      if (!r || !c.alive || !this.photoOn) { r?.tex.dispose(); return; }
      this.dropPhoto(key, c);
      c.tex = r.tex; c.level = lv;
      c.groundMat = groundPhotoMaterial(r.tex);
      c.mesh.material = c.groundMat;
      for (const m of this.roadByChunk.get(key) ?? []) m.material = this.roadMaterial(key, m.userData.cls as RoadClass);
      this.photoStats.chunks++; this.photoStats.tiles += r.tiles; this.photoStats.missing += r.missing;
    } finally {
      c.loading = -1; this.photoBuilding--;
    }
  }

  /** チャンクの写真を手放し、地面と道路を写真なしの材質に戻す */
  private dropPhoto(key: string, c: Chunk) {
    if (!c.tex) return;
    c.mesh.material = this.groundMat;
    for (const m of this.roadByChunk.get(key) ?? []) m.material = this.roadMats[m.userData.cls as RoadClass];
    c.groundMat?.dispose(); c.groundMat = null;
    for (const m of Object.values(c.roadMats)) m?.dispose();
    c.roadMats = {};
    c.tex.dispose(); c.tex = null; c.level = -1;
  }

  private roadMaterial(key: string, cls: RoadClass): THREE.Material {
    const c = this.chunks.get(key);
    if (!c?.tex) return this.roadMats[cls];
    return (c.roadMats[cls] ??= roadPhotoMaterial(c.tex, ROAD_UNITS[cls], cls !== 'minor'));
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
    const pos = new Float32Array(V * V * 3), nor = new Float32Array(V * V * 3), col = new Float32Array(V * V * 3), uv = new Float32Array(V * V * 2);
    const span = S + 2 * PHOTO_MARGIN;
    const grass = new THREE.Color(0x6a8a45), urban = new THREE.Color(0x8e8b83), forest = new THREE.Color(0x2f5a33), rock = new THREE.Color(0x857a68), c = new THREE.Color();
    for (let j = 0; j < V; j++) for (let i = 0; i < V; i++) {
      const k = (j * V + i) * 3, ht = h(i, j);
      pos[k] = i * st; pos[k + 1] = ht; pos[k + 2] = -(j * st);
      uv[(j * V + i) * 2] = (i * st + PHOTO_MARGIN) / span; uv[(j * V + i) * 2 + 1] = (j * st + PHOTO_MARGIN) / span;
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
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    const mesh = new THREE.Mesh(g, this.groundMat);
    mesh.position.set(x0, 0, -y0);
    this.chunks.set(`${ci}_${cj}`, { mesh, level: -1, loading: -1, tex: null, groundMat: null, roadMats: {}, alive: true });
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
    const arrows = { pos: [] as number[], uv: [] as number[], idx: [] as number[] };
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
      if (w.width >= 5.8 && !w.oneway && cls !== 'minor') this.addRibbon(w, 0.16, base[cls] + 0.03, bridgeH, line, 10);
      if (w.oneway && w.width >= 3 && w.highway !== 'motorway') this.addRibbon(w, Math.min(1.6, w.width * 0.45), base[cls] + 0.03, bridgeH, arrows, 24); // 一方通行の矢印
    }

    const group = new THREE.Group();
    for (const cls of ['major', 'mid', 'minor'] as RoadClass[]) {
      const a = acc[cls];
      if (a.idx.length) this.addRoadMeshes(group, a, cls);
    }
    if (line.idx.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(line.pos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(line.uv, 2));
      g.setIndex(new THREE.Uint32BufferAttribute(line.idx, 1));
      group.add(new THREE.Mesh(g, this.lineMat));
    }
    if (arrows.idx.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arrows.pos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(arrows.uv, 2));
      g.setIndex(new THREE.Uint32BufferAttribute(arrows.idx, 1));
      group.add(new THREE.Mesh(g, this.arrowMat));
    }
    this.scene.add(group);
    this.roadTiles++;
  }

  /**
   * 道路の三角形を、重心のある地形チャンクごとのメッシュに分ける。
   * UV はそのチャンクの航空写真(余白 PHOTO_MARGIN 付き)の座標。写真が用意できたチャンクから写真の路面になる。
   */
  private addRoadMeshes(group: THREE.Group, a: { pos: number[]; idx: number[] }, cls: RoadClass) {
    const S = this.chunkSize, M = PHOTO_MARGIN, span = S + 2 * M;
    const parts = new Map<string, { ci: number; cj: number; pos: number[]; uv: number[]; idx: number[]; remap: Map<number, number> }>();
    const P = a.pos;
    for (let t = 0; t < a.idx.length; t += 3) {
      const i0 = a.idx[t], i1 = a.idx[t + 1], i2 = a.idx[t + 2];
      const cx = (P[i0 * 3] + P[i1 * 3] + P[i2 * 3]) / 3, cy = -(P[i0 * 3 + 2] + P[i1 * 3 + 2] + P[i2 * 3 + 2]) / 3;
      const ci = Math.floor(cx / S), cj = Math.floor(cy / S), key = `${ci}_${cj}`;
      let part = parts.get(key);
      if (!part) parts.set(key, part = { ci, cj, pos: [], uv: [], idx: [], remap: new Map() });
      for (const v of [i0, i1, i2]) {
        let nv = part.remap.get(v);
        if (nv === undefined) {
          nv = part.pos.length / 3;
          part.remap.set(v, nv);
          const x = P[v * 3], y = -P[v * 3 + 2];
          part.pos.push(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]);
          part.uv.push((x - (part.ci * S - M)) / span, (y - (part.cj * S - M)) / span);
        }
        part.idx.push(nv);
      }
    }
    for (const [key, part] of parts) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(part.pos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(part.uv, 2));
      const nor = new Float32Array(part.pos.length);
      for (let i = 1; i < nor.length; i += 3) nor[i] = 1; // 路面は常に上向き
      g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      g.setIndex(new THREE.Uint32BufferAttribute(part.idx, 1));
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, this.roadMaterial(key, cls));
      m.userData.cls = cls;
      let set = this.roadByChunk.get(key);
      if (!set) this.roadByChunk.set(key, set = new Set());
      set.add(m);
      group.add(m);
    }
  }

  private addRibbon(w: WayInfo, width: number, lift: number, bridgeH: ((s: number) => number) | null, out: RibbonOut, uvPeriod = 0): void {
    appendRibbon(out, w.pts, width, lift, (x, y) => this.terrain.heightAt(x, y), bridgeH, uvPeriod);
  }
}
