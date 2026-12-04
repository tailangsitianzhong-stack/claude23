import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { toLocal } from './geo.ts';

/**
 * 実写テクスチャの建物（PLATEAU LOD2 テクスチャ付き 3D Tiles）。PC 向けの高画質オプション。
 *
 * 車の近くの末端タイル(b3dm)を PLATEAU の配信サーバーから直接読み、自前の平面座標に変換して描く。
 * - 1タイルのテクスチャは 8192² あり GPU メモリを大きく使うので、読み込み時に縮小し、同時に持つ数を絞る。
 * - 建物ごと(_BATCHID)に高さを合わせ直す: 自前の建物と同じく「一番低い点 = 地面(外形の低い側) - 0.3m」。
 *   3D Tiles の高さは楕円体高(標高 + 約37m)なので、そのままでは地形と合わない。
 * - 表示中の建物は、自前の建物メッシュから外す（hooks.hide）。当たり判定は自前のまま。
 */

const BASE = ((import.meta as any).env?.BASE_URL as string | undefined) ?? '/';

/** zlib.crc32(gml_id) と同じ値（scripts/build-buildings.py の建物IDと照合する） */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(s: string): number {
  let c = 0xffffffff;
  for (const b of new TextEncoder().encode(s)) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// GRS80 楕円体（PLATEAU は JGD2011）
const A = 6378137, F = 1 / 298.257222101, E2 = F * (2 - F), B = A * (1 - F), EP2 = (A * A - B * B) / (B * B);
/** ECEF → 緯度・経度(度)・楕円体高(m) */
export function ecefToGeodetic(x: number, y: number, z: number): { lat: number; lng: number; h: number } {
  const p = Math.hypot(x, y), th = Math.atan2(z * A, p * B);
  const st = Math.sin(th), ct = Math.cos(th);
  const lat = Math.atan2(z + EP2 * B * st * st * st, p - E2 * A * ct * ct * ct), lng = Math.atan2(y, x);
  const sl = Math.sin(lat), N = A / Math.sqrt(1 - E2 * sl * sl);
  return { lat: (lat * 180) / Math.PI, lng: (lng * 180) / Math.PI, h: p / Math.cos(lat) - N };
}

export interface TexHooks {
  /** 建物IDの地面の高さ(一番低い点を置く高さ)。自前データにない建物は undefined */
  baseOf(id: number): number | undefined;
  /** 地形の高さ（自前データにない建物用） */
  heightAt(x: number, y: number): number;
  /** 範囲の自前の建物・地形が用意できているか（高さ合わせに必要） */
  ready(x0: number, y0: number, x1: number, y1: number): boolean;
  hide(ids: number[]): void;
  unhide(ids: number[]): void;
}

type LeafDef = [url: string, x0: number, y0: number, x1: number, y1: number];
interface Loaded { def: LeafDef; group: THREE.Group | null; ids: number[]; alive: boolean; tex: THREE.Texture | null }

export class PlateauTexLayer {
  enabled = false;
  /** 読み込む範囲(m)と同時に持つタイル数。1タイル ≈ 500×400m、縮小後のテクスチャ 4096² ≈ GPU 85MB */
  radius = 350;
  maxLeaves = 4;
  texSize = 4096;
  loadedCount = 0;
  lastError = '';

  private index: Promise<LeafDef[]> | null = null;
  private leaves = new Map<string, Loaded>();
  private loading = 0;
  private loader: GLTFLoader;
  private draco: DRACOLoader;
  private texMat = new Map<THREE.Texture, THREE.Material>();
  private plainMat = new THREE.MeshLambertMaterial({ color: 0xb9b5ad, side: THREE.DoubleSide });

  private scene: THREE.Scene; private hooks: TexHooks; private anisotropy: number;

  constructor(scene: THREE.Scene, hooks: TexHooks, anisotropy = 1) {
    this.scene = scene; this.hooks = hooks; this.anisotropy = anisotropy;
    // 復号器は public/draco/ に置いたもの（three.js 既定の相対URLは Vite の開発サーバーで解決できないため）
    this.draco = new DRACOLoader().setDecoderPath(`${BASE}draco/`);
    this.loader = new GLTFLoader().setDRACOLoader(this.draco);
  }

  setEnabled(on: boolean) {
    this.enabled = on;
    if (!on) for (const l of [...this.leaves.values()]) this.unload(l);
  }

  private getIndex(): Promise<LeafDef[]> {
    this.index ??= fetch(`${BASE}plateau/bldg-tex.json`).then((r) => r.json()).then((j: { leaves: LeafDef[] }) => j.leaves)
      .catch((e) => { this.index = null; throw e; });
    return this.index;
  }

  update(x: number, y: number): void {
    if (!this.enabled) return;
    void this.getIndex().then((defs) => this.select(defs, x, y)).catch(() => { this.lastError = '実写テクスチャの一覧を取得できません'; });
  }

  private select(defs: LeafDef[], x: number, y: number) {
    if (!this.enabled) return;
    const dist = (d: LeafDef) => Math.hypot(Math.max(d[1] - x, 0, x - d[3]), Math.max(d[2] - y, 0, y - d[4]));
    const want = defs.map((d) => ({ d, k: dist(d) })).filter((w) => w.k <= this.radius).sort((a, b) => a.k - b.k).slice(0, this.maxLeaves);
    const wantSet = new Set(want.map((w) => w.d[0]));
    // 範囲外・数の上限を超えたものから手放す（境目でちらつかないよう少し余裕）
    for (const l of [...this.leaves.values()]) {
      if (wantSet.has(l.def[0])) continue;
      if (dist(l.def) > this.radius + 150 || this.leaves.size > this.maxLeaves) this.unload(l);
    }
    for (const w of want) {
      if (this.loading >= 1 || this.leaves.size >= this.maxLeaves + 1) break;
      if (this.leaves.has(w.d[0])) continue;
      if (!this.hooks.ready(w.d[1], w.d[2], w.d[3], w.d[4])) continue;
      const l: Loaded = { def: w.d, group: null, ids: [], alive: true, tex: null };
      this.leaves.set(w.d[0], l);
      this.loading++;
      void this.load(l).catch((e) => { console.warn(e); this.lastError = '実写テクスチャを取得できません'; setTimeout(() => this.leaves.delete(l.def[0]), 10000); })
        .finally(() => this.loading--);
    }
  }

  private unload(l: Loaded) {
    l.alive = false;
    this.leaves.delete(l.def[0]);
    if (l.group) {
      this.scene.remove(l.group);
      l.group.traverse((o) => { if (o instanceof THREE.Mesh) o.geometry.dispose(); });
      this.hooks.unhide(l.ids);
      this.loadedCount--;
    }
    if (l.tex) { this.texMat.get(l.tex)?.dispose(); this.texMat.delete(l.tex); (l.tex.image as ImageBitmap | undefined)?.close?.(); l.tex.dispose(); }
  }

  private async load(l: Loaded): Promise<void> {
    const res = await fetch(l.def[0]);
    if (!res.ok) throw new Error(`${res.status} ${l.def[0]}`);
    const buf = await res.arrayBuffer();
    if (!l.alive) return;
    const { glb, center, gmlIds, image } = splitB3dm(buf);
    const [gltf, tex] = await Promise.all([this.loader.parseAsync(glb, ''), image ? this.texture(image) : Promise.resolve(null)]);
    if (!l.alive) { tex?.dispose(); return; }
    l.tex = tex;

    // タイル中心の東・北・上（法線の回転用）
    const g0 = ecefToGeodetic(center[0], center[1], center[2]);
    const la = (g0.lat * Math.PI) / 180, lo = (g0.lng * Math.PI) / 180;
    const E = [-Math.sin(lo), Math.cos(lo), 0];
    const Nn = [-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la)];
    const U = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
    const ids = gmlIds.map(crc32);
    const group = new THREE.Group();
    const meshes: THREE.Mesh[] = [];
    gltf.scene.traverse((o) => { if (o instanceof THREE.Mesh) meshes.push(o); });

    // 1) 全頂点を ECEF → 緯度経度・楕円体高 → ローカル平面
    const conv = meshes.map((m) => {
      const g = m.geometry as THREE.BufferGeometry;
      const p = g.getAttribute('position'), bid = g.getAttribute('_batchid');
      const n = p.count, xyz = new Float64Array(n * 3), batch = new Uint32Array(n);
      for (let i = 0; i < n; i++) {
        // glTF(Y上) → 3D Tiles(Z上): (x, y, z) → (x, -z, y)
        const ge = ecefToGeodetic(center[0] + p.getX(i), center[1] - p.getZ(i), center[2] + p.getY(i));
        const q = toLocal(ge.lat, ge.lng);
        xyz[i * 3] = q.x; xyz[i * 3 + 1] = q.y; xyz[i * 3 + 2] = ge.h;
        batch[i] = bid ? bid.getX(i) : 0;
      }
      return { m, g, xyz, batch };
    });
    // 2) 建物ごとの高さ合わせ
    const hmin = new Float64Array(ids.length).fill(Infinity), sx = new Float64Array(ids.length).fill(NaN), sy = new Float64Array(ids.length);
    for (const c of conv) for (let i = 0; i < c.batch.length; i++) {
      const b = c.batch[i], h = c.xyz[i * 3 + 2];
      if (h < hmin[b]) { hmin[b] = h; sx[b] = c.xyz[i * 3]; sy[b] = c.xyz[i * 3 + 1]; }
    }
    const base = new Float64Array(ids.length);
    for (let b = 0; b < ids.length; b++) base[b] = this.hooks.baseOf(ids[b]) ?? (Number.isNaN(sx[b]) ? 0 : this.hooks.heightAt(sx[b], sy[b]) - 0.3);
    // 3) テクスチャのある建物だけを使う（PLATEAU でもテクスチャのない建物は、自前の色付きの形状のほうが見やすい）
    const textured = new Uint8Array(ids.length);
    for (const c of conv) if (c.g.getAttribute('uv')) for (let i = 0; i < c.batch.length; i++) textured[c.batch[i]] = 1;
    // 4) three.js の座標(X東, Y上, Z南)で作り直す
    for (const { m, g, xyz, batch } of conv) {
      const uv = g.getAttribute('uv');
      let index: ArrayLike<number> | null = g.index ? g.index.array : null;
      if (!uv) {
        // テクスチャなしの面は、テクスチャのある建物の一部(屋根の一部など)だけ残す
        const src = index ?? Array.from({ length: batch.length }, (_, i) => i);
        const keep: number[] = [];
        for (let j = 0; j + 2 < src.length; j += 3) if (textured[batch[src[j]]]) keep.push(src[j], src[j + 1], src[j + 2]);
        if (Array.isArray(m.material)) m.material.forEach((x) => x.dispose()); else m.material.dispose();
        if (!keep.length) { g.dispose(); continue; }
        index = keep;
      }
      const n = batch.length, pos = new Float32Array(n * 3), nor = new Float32Array(n * 3);
      const src = g.getAttribute('normal');
      for (let i = 0; i < n; i++) {
        const b = batch[i];
        pos[i * 3] = xyz[i * 3]; pos[i * 3 + 1] = base[b] + (xyz[i * 3 + 2] - hmin[b]); pos[i * 3 + 2] = -xyz[i * 3 + 1];
        if (src) {
          const ex = src.getX(i), ey = -src.getZ(i), ez = src.getY(i);
          nor[i * 3] = E[0] * ex + E[1] * ey + E[2] * ez;
          nor[i * 3 + 1] = U[0] * ex + U[1] * ey + U[2] * ez;
          nor[i * 3 + 2] = -(Nn[0] * ex + Nn[1] * ey + Nn[2] * ez);
        }
      }
      const out = new THREE.BufferGeometry();
      out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      if (src) out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      if (uv) out.setAttribute('uv', uv);
      if (uv && g.index) out.setIndex(g.index); else if (index) out.setIndex(Array.from(index));
      if (!src) out.computeVertexNormals();
      out.computeBoundingSphere();
      g.dispose();
      const mat = uv && tex ? this.materialFor(tex) : this.plainMat;
      group.add(new THREE.Mesh(out, mat));
      if (uv) { if (Array.isArray(m.material)) m.material.forEach((x) => x.dispose()); else m.material.dispose(); }
    }
    if (!l.alive) { group.traverse((o) => { if (o instanceof THREE.Mesh) o.geometry.dispose(); }); return; }
    l.group = group; l.ids = ids.filter((_, b) => textured[b]);
    this.scene.add(group);
    this.hooks.hide(l.ids);
    this.loadedCount++;
  }

  private materialFor(tex: THREE.Texture): THREE.Material {
    let m = this.texMat.get(tex);
    if (!m) { m = new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide }); this.texMat.set(tex, m); }
    return m;
  }

  /** テクスチャを縮小して作る（8192² のままだと1枚で GPU メモリ 300MB 近く使う） */
  private async texture(bytes: Uint8Array): Promise<THREE.Texture> {
    const blob = new Blob([bytes as BlobPart], { type: 'image/webp' });
    const bmp = await createImageBitmap(blob, { resizeWidth: this.texSize, resizeHeight: this.texSize, resizeQuality: 'medium', imageOrientation: 'none', premultiplyAlpha: 'none' } as ImageBitmapOptions);
    const t = new THREE.Texture(bmp as unknown as HTMLImageElement);
    t.flipY = false; // glTF の UV は左上原点
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = this.anisotropy;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    return t;
  }
}

/** b3dm を分解: RTC 中心・建物ID・テクスチャ画像を取り出し、glTF からは画像と CESIUM_RTC を外す */
export function splitB3dm(buf: ArrayBuffer): { glb: ArrayBuffer; center: number[]; gmlIds: string[]; image: Uint8Array | null } {
  const dv = new DataView(buf), td = new TextDecoder();
  if (td.decode(new Uint8Array(buf, 0, 4)) !== 'b3dm') throw new Error('b3dm ではありません');
  const ftj = dv.getUint32(12, true), ftb = dv.getUint32(16, true), btj = dv.getUint32(20, true), btb = dv.getUint32(24, true);
  const ft = ftj ? JSON.parse(td.decode(new Uint8Array(buf, 28, ftj))) : {};
  const bt = btj ? JSON.parse(td.decode(new Uint8Array(buf, 28 + ftj + ftb, btj))) : {};
  const g = 28 + ftj + ftb + btj + btb;
  const jsonLen = dv.getUint32(g + 12, true);
  const json = JSON.parse(td.decode(new Uint8Array(buf, g + 20, jsonLen)));
  const binStart = g + 20 + jsonLen, binLen = dv.getUint32(binStart, true);
  const bin = new Uint8Array(buf, binStart + 8, binLen);
  const center: number[] = json.extensions?.CESIUM_RTC?.center ?? ft.RTC_CENTER ?? [0, 0, 0];
  let image: Uint8Array | null = null;
  const img = json.images?.[0];
  if (img && img.bufferView !== undefined) {
    const bv = json.bufferViews[img.bufferView];
    image = bin.slice(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
  }
  // 画像は自前で縮小して読むので glTF からは外す。CESIUM_RTC は自前で処理する
  delete json.textures; delete json.images; delete json.samplers;
  if (json.extensions) delete json.extensions.CESIUM_RTC;
  const drop = (a?: string[]) => a?.filter((e) => e !== 'CESIUM_RTC' && e !== 'EXT_texture_webp');
  json.extensionsUsed = drop(json.extensionsUsed); json.extensionsRequired = drop(json.extensionsRequired);
  for (const m of json.materials ?? []) if (m.pbrMetallicRoughness) delete m.pbrMetallicRoughness.baseColorTexture;
  // GLB を組み直す（BIN はそのまま）
  let js = new TextEncoder().encode(JSON.stringify(json));
  const pad = (4 - (js.length % 4)) % 4;
  if (pad) { const p = new Uint8Array(js.length + pad).fill(0x20); p.set(js); js = p; }
  const total = 12 + 8 + js.length + 8 + binLen + ((4 - (binLen % 4)) % 4);
  const out = new ArrayBuffer(total), o = new DataView(out), u = new Uint8Array(out);
  o.setUint32(0, 0x46546c67, true); o.setUint32(4, 2, true); o.setUint32(8, total, true);
  o.setUint32(12, js.length, true); o.setUint32(16, 0x4e4f534a, true); u.set(js, 20);
  const b0 = 20 + js.length;
  o.setUint32(b0, total - b0 - 8, true); o.setUint32(b0 + 4, 0x004e4942, true); u.set(bin, b0 + 8);
  const ids: unknown = bt.gml_id;
  return { glb: out, center, gmlIds: Array.isArray(ids) ? ids.map(String) : [], image };
}
