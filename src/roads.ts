import { toLocal, tileBounds, tileOf } from './geo.ts';
export { TILE_DEG, tileBounds, tileOf } from './geo.ts';
import { PackStore } from './packs.ts';

export interface RoadHit {
  x: number; y: number; dist: number; halfWidth: number;
  dir: number; // 道路の向き(北=0,時計回り,rad)
  z: number; // 橋など高さが固定された区間の路面高さ。地面に沿う道路は NaN
  oneway: boolean; // 一方通行(通行できる向きは dir)
}

/** 道路1本分（描画・当たり判定用の情報） */
export interface WayInfo {
  id: number; pts: { x: number; y: number }[]; tags: Record<string, string>;
  highway: string; width: number; halfWidth: number; oneway: boolean;
  bridge: boolean; layer: number;
}

const CELL = 40; // 空間インデックスのセルサイズ(m)
const HIGHWAYS =
  'motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|' +
  'motorway_link|trunk_link|primary_link|secondary_link|tertiary_link';
// 公開ミラー。落ちていることがあるので順に試す
const MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const BASE_WIDTH: Record<string, number> = {
  motorway: 7.2, trunk: 7, primary: 7, secondary: 6.5, tertiary: 6, unclassified: 5.2, residential: 5, living_street: 4.2,
  service: 3.6, road: 5, motorway_link: 4.5, trunk_link: 4.5, primary_link: 4.5, secondary_link: 4.5, tertiary_link: 4.5,
};

/** OSMタグから路面の幅(m)を推定: width > lanes > 道路種別の標準値 */
export function roadWidth(tags: Record<string, string>): number {
  const w = parseFloat(tags.width ?? '');
  if (w > 2 && w < 40) return w;
  const lanes = parseInt(tags.lanes ?? '', 10);
  if (lanes > 0 && lanes < 12) return Math.max(3.4, lanes * 3.1);
  return BASE_WIDTH[tags.highway ?? ''] ?? 4.5;
}

export function wayInfoOf(id: number, tags: Record<string, string>, ptsIn: { x: number; y: number }[]): WayInfo {
  const width = roadWidth(tags);
  const pts = tags.oneway === '-1' ? [...ptsIn].reverse() : ptsIn; // oneway=-1 は点の並びと逆向き → 並びを反転して「点の並び = 通行方向」にそろえる
  const layer = parseInt(tags.layer ?? '0', 10) || 0;
  return {
    id, pts, tags, highway: tags.highway ?? '', width, halfWidth: width / 2 + 0.4,
    oneway: tags.oneway === 'yes' || tags.oneway === '1' || tags.oneway === '-1' || tags.junction === 'roundabout',
    bridge: (!!tags.bridge && tags.bridge !== 'no') || layer > 0 && !tags.tunnel, layer,
  };
}

/** 道路ネットワーク: セグメント列＋空間グリッド */
export class RoadNetwork {
  private ax: number[] = []; private ay: number[] = []; private bx: number[] = []; private by: number[] = [];
  private hw: number[] = [];
  private za: number[] = []; private zb: number[] = []; private ow: boolean[] = [];
  private wayRange = new Map<number, { start: number; n: number }>();
  private grid = new Map<number, number[]>();
  private seenWays = new Set<number>();

  get segmentCount(): number { return this.ax.length; }

  private key(cx: number, cy: number): number { return (cx + 32768) * 65536 + (cy + 32768); }

  addSegment(ax: number, ay: number, bx: number, by: number, halfWidth: number, oneway = false): void {
    const i = this.ax.length;
    this.ax.push(ax); this.ay.push(ay); this.bx.push(bx); this.by.push(by); this.hw.push(halfWidth);
    this.za.push(NaN); this.zb.push(NaN); this.ow.push(oneway);
    const x0 = Math.floor(Math.min(ax, bx) / CELL), x1 = Math.floor(Math.max(ax, bx) / CELL);
    const y0 = Math.floor(Math.min(ay, by) / CELL), y1 = Math.floor(Math.max(ay, by) / CELL);
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
      const k = this.key(cx, cy);
      const arr = this.grid.get(k);
      if (arr) arr.push(i); else this.grid.set(k, [i]);
    }
  }

  hasWay(id: number): boolean { return this.seenWays.has(id); }

  addWay(id: number, pts: { x: number; y: number }[], halfWidth: number, oneway = false): boolean {
    if (this.seenWays.has(id)) return false;
    this.seenWays.add(id);
    const start = this.ax.length;
    for (let i = 0; i + 1 < pts.length; i++) this.addSegment(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, halfWidth, oneway);
    this.wayRange.set(id, { start, n: Math.max(0, pts.length - 1) });
    return true;
  }

  /** 橋など、地面に沿わない道路の頂点ごとの路面高さを設定する（頂点数 = pts.length） */
  setWayHeights(id: number, zs: number[]): void {
    const r = this.wayRange.get(id);
    if (!r) return;
    for (let k = 0; k < r.n; k++) { this.za[r.start + k] = zs[k]; this.zb[r.start + k] = zs[k + 1]; }
  }

  /** 路面の高さ: (x,y)が道路の幅の内側にあれば、その道路の高さ候補を返す。重なる道路(高架など)は refZ に近い層を選ぶ。
   *  groundZ は地面に沿う道路の高さ(=地形の高さ)。 */
  surfaceHeight(x: number, y: number, groundZ: number, refZ: number): number {
    let best = groundZ, bestDiff = Math.abs(groundZ - refZ);
    for (const h of this.query(x, y, 12)) {
      if (h.dist > h.halfWidth + 0.3 || Number.isNaN(h.z)) continue;
      const d = Math.abs(h.z - refZ);
      if (d < bestDiff) { best = h.z; bestDiff = d; }
    }
    return best;
  }

  /** 半径内の全セグメントについて、最近点を返す */
  query(x: number, y: number, radius: number): RoadHit[] {
    const out: RoadHit[] = [];
    const x0 = Math.floor((x - radius) / CELL), x1 = Math.floor((x + radius) / CELL);
    const y0 = Math.floor((y - radius) / CELL), y1 = Math.floor((y + radius) / CELL);
    const checked = new Set<number>();
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
      const arr = this.grid.get(this.key(cx, cy));
      if (!arr) continue;
      for (const i of arr) {
        if (checked.has(i)) continue;
        checked.add(i);
        const h = this.hitOf(i, x, y);
        if (h.dist <= radius) out.push(h);
      }
    }
    return out;
  }

  private hitOf(i: number, x: number, y: number): RoadHit {
    const dx = this.bx[i] - this.ax[i], dy = this.by[i] - this.ay[i];
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((x - this.ax[i]) * dx + (y - this.ay[i]) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = this.ax[i] + dx * t, py = this.ay[i] + dy * t;
    return { x: px, y: py, dist: Math.hypot(x - px, y - py), halfWidth: this.hw[i], dir: Math.atan2(dx, dy), z: this.za[i] + (this.zb[i] - this.za[i]) * t, oneway: this.ow[i] };
  }

  /** (x,y) から半径 radius 以内で最も近い道路上の点 */
  nearest(x: number, y: number, radius: number): RoadHit | null {
    const x0 = Math.floor((x - radius) / CELL), x1 = Math.floor((x + radius) / CELL);
    const y0 = Math.floor((y - radius) / CELL), y1 = Math.floor((y + radius) / CELL);
    let best: RoadHit | null = null;
    const checked = new Set<number>();
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
      const arr = this.grid.get(this.key(cx, cy));
      if (!arr) continue;
      for (const i of arr) {
        if (checked.has(i)) continue;
        checked.add(i);
        const h = this.hitOf(i, x, y);
        if (h.dist <= radius && (!best || h.dist < best.dist)) best = h;
      }
    }
    return best;
  }
}

interface OverpassWay { id: number; tags?: Record<string, string>; geometry?: { lat: number; lon: number }[] }


interface PackWay extends OverpassWay { box: [number, number, number, number] } // [minLat, minLon, maxLat, maxLon]

interface RoadPack { ways: PackWay[]; sig: [number, number][] } // sig = 信号の [緯度, 経度](1e-6度)

function decodeRoadPack(bytes: Uint8Array): RoadPack {
  const data = JSON.parse(new TextDecoder().decode(bytes)) as { ways: [number, string, Record<string, string>, number[]][]; sig?: [number, number][] };
  const ways = data.ways.map(([id, hw, tags, flat]) => {
    const geometry: { lat: number; lon: number }[] = [];
    let la = 0, lo = 0, minA = 90, minO = 180, maxA = -90, maxO = -180;
    for (let i = 0; i < flat.length; i += 2) {
      la += flat[i]; lo += flat[i + 1];
      const a = la / 1e6, o = lo / 1e6;
      geometry.push({ lat: a, lon: o });
      if (a < minA) minA = a; if (a > maxA) maxA = a; if (o < minO) minO = o; if (o > maxO) maxO = o;
    }
    return { id, tags: { ...tags, highway: hw }, geometry, box: [minA, minO, maxA, maxO] } as PackWay;
  });
  return { ways, sig: data.sig ?? [] };
}

/**
 * 事前に変換して同梱した道路データ(public/roads/, scripts/build-roads.py で生成)。
 * 範囲内のタイルは Overpass へ問い合わせずに即座に読み込める。範囲外や読み込み失敗は null を返し、呼び出し側が Overpass にフォールバックする。
 */
class StaticRoads {
  private store = new PackStore<RoadPack>('roads', '.json.gz', decodeRoadPack);
  private sigSeen = new Set<string>();

  /** タイルに触れる道路。対象範囲外・失敗なら null */
  async waysForTile(tx: number, ty: number, onSignals?: (pts: { x: number; y: number }[]) => void): Promise<OverpassWay[] | null> {
    let pack: RoadPack | null | undefined;
    try { pack = await this.store.packForTile(tx, ty); } catch { return null; } // 取得失敗 → Overpass で代替
    if (pack === undefined) return null;
    if (pack === null) return [];
    if (onSignals) { // この信号はまだ登録していないものだけ通知
      const fresh = pack.sig.filter(([la, lo]) => { const k = `${la}_${lo}`; if (this.sigSeen.has(k)) return false; this.sigSeen.add(k); return true; });
      if (fresh.length) onSignals(fresh.map(([la, lo]) => toLocal(la / 1e6, lo / 1e6)));
    }
    const b = tileBounds(tx, ty), m = 0.0004;
    return pack.ways.filter((x) => x.box[2] >= b.s - m && x.box[0] <= b.n + m && x.box[3] >= b.w - m && x.box[1] <= b.e + m);
  }
}

/** OSM(Overpass)から必要な範囲の道路をタイル単位で読み込み、Cache APIに保存して再利用する */
export class RoadLoader {
  readonly network = new RoadNetwork();
  private loaded = new Set<string>();
  private loading = new Map<string, Promise<void>>();
  private failedAt = new Map<string, number>();
  private chain: Promise<void> = Promise.resolve();
  private statics = new StaticRoads();
  /** 同梱データから読めたタイル数 / Overpassから取得したタイル数（確認用） */
  stats = { static: 0, live: 0 };
  /** 同梱データにある信号の位置(ローカル座標)。読み込んだパックの分だけ増える */
  signals: { x: number; y: number }[] = [];
  onSignals: ((pts: { x: number; y: number }[]) => void) | null = null;
  pending = 0;
  lastError: string | null = null;
  /** タイルを取り込んだ時に、新しく追加された道路を通知する（描画側が道路メッシュを作る） */
  onWays: ((tileKey: string, ways: WayInfo[]) => void) | null = null;

  /** 指定位置の周囲(3x3タイル)を先読みする。現在地のタイルを返す Promise は最優先で解決 */
  ensureAround(lat: number, lng: number): Promise<void> {
    const c = tileOf(lat, lng);
    const order: [number, number][] = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    let first: Promise<void> = Promise.resolve();
    order.forEach(([dx, dy], i) => {
      const p = this.ensureTile(c.tx + dx, c.ty + dy);
      if (i === 0) first = p;
    });
    return first;
  }

  isLoaded(lat: number, lng: number): boolean {
    const c = tileOf(lat, lng);
    return this.loaded.has(`${c.tx}_${c.ty}`);
  }

  private ensureTile(tx: number, ty: number): Promise<void> {
    const k = `${tx}_${ty}`;
    if (this.loaded.has(k)) return Promise.resolve();
    const running = this.loading.get(k);
    if (running) return running;
    const failed = this.failedAt.get(k);
    if (failed && Date.now() - failed < 20000) return Promise.resolve();
    this.pending++;
    // Overpass への負荷を避けるため1本ずつ直列に取得する
    const p = (this.chain = this.chain.then(() => this.fetchTile(tx, ty, k)).finally(() => { this.pending--; this.loading.delete(k); }));
    this.loading.set(k, p);
    return p;
  }

  private async fetchTile(tx: number, ty: number, k: string): Promise<void> {
    try {
      const data = await this.getTileData(tx, ty);
      this.ingest(k, data);
      this.loaded.add(k);
      this.lastError = null;
    } catch (e) {
      this.failedAt.set(k, Date.now());
      this.lastError = e instanceof Error ? e.message : String(e);
    }
  }

  private async getTileData(tx: number, ty: number): Promise<OverpassWay[]> {
    const local = await this.statics.waysForTile(tx, ty, (pts) => { this.signals.push(...pts); this.onSignals?.(pts); });
    if (local) { this.stats.static++; return local; }
    this.stats.live++;
    const cacheKey = new Request(`https://kyoto-drive.local/roads/v1/${tx}_${ty}`);
    let cache: Cache | null = null;
    try { cache = 'caches' in globalThis ? await caches.open('kyoto-drive-roads') : null; } catch { cache = null; }
    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) return (await hit.json()) as OverpassWay[];
    }
    const b = tileBounds(tx, ty);
    const m = 0.0004; // タイル境界をまたぐ道路を拾うための余白
    const q = `[out:json][timeout:25];way["highway"~"^(${HIGHWAYS})$"]["access"!~"^(private|no)$"]["service"!~"^(parking_aisle|driveway|drive-through)$"]` +
      `(${b.s - m},${b.w - m},${b.n + m},${b.e + m});out tags geom;`;
    let lastErr: unknown = null;
    for (const url of MIRRORS) {
      try {
        const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: q }), signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error(`Overpass ${res.status}`);
        const json = (await res.json()) as { elements: OverpassWay[] };
        const ways = json.elements.filter((e) => e.geometry && e.geometry.length > 1);
        if (cache) await cache.put(cacheKey, new Response(JSON.stringify(ways), { headers: { 'content-type': 'application/json' } })).catch(() => {});
        return ways;
      } catch (e) { lastErr = e; }
    }
    throw new Error(`道路データを取得できません: ${lastErr instanceof Error ? lastErr.message : lastErr}`);
  }

  private ingest(tileKey: string, ways: OverpassWay[]): void {
    const added: WayInfo[] = [];
    for (const w of ways) {
      if (!w.geometry || this.network.hasWay(w.id)) continue;
      const info = wayInfoOf(w.id, { ...w.tags }, w.geometry.map((g) => toLocal(g.lat, g.lon)));
      this.network.addWay(w.id, info.pts, info.halfWidth, info.oneway);
      added.push(info);
    }
    if (added.length) this.onWays?.(tileKey, added);
  }
}
