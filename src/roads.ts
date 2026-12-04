import { toLocal } from './geo.ts';

export interface RoadHit { x: number; y: number; dist: number; halfWidth: number; dir: number /* 道路の向き(北=0,時計回り,rad) */ }

const CELL = 40; // 空間インデックスのセルサイズ(m)
const TILE_DEG = 0.008; // 道路データ取得の単位(約0.9km四方)
const HIGHWAYS =
  'motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|' +
  'motorway_link|trunk_link|primary_link|secondary_link|tertiary_link';
const MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const HALF_WIDTH: Record<string, number> = {
  motorway: 7, trunk: 6.5, primary: 6, secondary: 5.5, tertiary: 5, motorway_link: 5, trunk_link: 5,
  primary_link: 5, secondary_link: 4.5, tertiary_link: 4.5,
};

/** 道路ネットワーク: セグメント列＋空間グリッド */
export class RoadNetwork {
  private ax: number[] = []; private ay: number[] = []; private bx: number[] = []; private by: number[] = [];
  private hw: number[] = [];
  private grid = new Map<number, number[]>();
  private seenWays = new Set<number>();

  get segmentCount(): number { return this.ax.length; }

  private key(cx: number, cy: number): number { return (cx + 32768) * 65536 + (cy + 32768); }

  addSegment(ax: number, ay: number, bx: number, by: number, halfWidth: number): void {
    const i = this.ax.length;
    this.ax.push(ax); this.ay.push(ay); this.bx.push(bx); this.by.push(by); this.hw.push(halfWidth);
    const x0 = Math.floor(Math.min(ax, bx) / CELL), x1 = Math.floor(Math.max(ax, bx) / CELL);
    const y0 = Math.floor(Math.min(ay, by) / CELL), y1 = Math.floor(Math.max(ay, by) / CELL);
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
      const k = this.key(cx, cy);
      const arr = this.grid.get(k);
      if (arr) arr.push(i); else this.grid.set(k, [i]);
    }
  }

  addWay(id: number, pts: { x: number; y: number }[], halfWidth: number): void {
    if (this.seenWays.has(id)) return;
    this.seenWays.add(id);
    for (let i = 0; i + 1 < pts.length; i++) this.addSegment(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, halfWidth);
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
        const dx = this.bx[i] - this.ax[i], dy = this.by[i] - this.ay[i];
        const len2 = dx * dx + dy * dy;
        let t = len2 > 0 ? ((x - this.ax[i]) * dx + (y - this.ay[i]) * dy) / len2 : 0;
        t = Math.max(0, Math.min(1, t));
        const px = this.ax[i] + dx * t, py = this.ay[i] + dy * t;
        const d = Math.hypot(x - px, y - py);
        if (d <= radius && (!best || d < best.dist)) best = { x: px, y: py, dist: d, halfWidth: this.hw[i], dir: Math.atan2(dx, dy) };
      }
    }
    return best;
  }
}

interface OverpassWay { id: number; tags?: Record<string, string>; geometry?: { lat: number; lon: number }[] }

function tileBounds(tx: number, ty: number) {
  return { s: ty * TILE_DEG, n: (ty + 1) * TILE_DEG, w: tx * TILE_DEG, e: (tx + 1) * TILE_DEG };
}
const tileOf = (lat: number, lng: number) => ({ tx: Math.floor(lng / TILE_DEG), ty: Math.floor(lat / TILE_DEG) });

/** OSM(Overpass)から必要な範囲の道路をタイル単位で読み込み、Cache APIに保存して再利用する */
export class RoadLoader {
  readonly network = new RoadNetwork();
  private loaded = new Set<string>();
  private loading = new Map<string, Promise<void>>();
  private failedAt = new Map<string, number>();
  private chain: Promise<void> = Promise.resolve();
  pending = 0;
  lastError: string | null = null;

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
      this.ingest(data);
      this.loaded.add(k);
      this.lastError = null;
    } catch (e) {
      this.failedAt.set(k, Date.now());
      this.lastError = e instanceof Error ? e.message : String(e);
    }
  }

  private async getTileData(tx: number, ty: number): Promise<OverpassWay[]> {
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

  private ingest(ways: OverpassWay[]): void {
    for (const w of ways) {
      if (!w.geometry) continue;
      const hw = HALF_WIDTH[w.tags?.highway ?? ''] ?? 4;
      this.network.addWay(w.id, w.geometry.map((g) => toLocal(g.lat, g.lon)), hw);
    }
  }
}
