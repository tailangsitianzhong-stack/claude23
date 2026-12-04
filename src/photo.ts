import * as THREE from 'three';
import { toLatLng, toLocal } from './geo.ts';

/**
 * 国土地理院のシームレス空中写真（航空写真）を、ローカル平面の矩形1枚分のテクスチャに合成する。
 * - タイルは Web メルカトル。512m 程度の範囲なら、タイルごとに四隅を平面に移して並べれば十分正確（誤差 数cm）。
 * - キャンバスの上端 = 北。CanvasTexture は flipY=true なので、UV の v=0 が南端・v=1 が北端になる。
 * 出典: 国土地理院（シームレス空中写真）
 */

const URL_TMPL = 'https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg';
const MAX_PARALLEL = 8;

let active = 0;
const queue: (() => void)[] = [];
async function limited<T>(f: () => Promise<T>): Promise<T> {
  if (active >= MAX_PARALLEL) await new Promise<void>((r) => queue.push(r));
  active++;
  try { return await f(); } finally { active--; queue.shift()?.(); }
}

async function loadTile(z: number, x: number, y: number): Promise<ImageBitmap | null> {
  return limited(async () => {
    try {
      const res = await fetch(URL_TMPL.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y)));
      if (!res.ok) return null; // 海など写真のない場所は 404
      return await createImageBitmap(await res.blob());
    } catch { return null; }
  });
}

const lng2x = (lng: number, n: number) => ((lng + 180) / 360) * n;
const lat2y = (lat: number, n: number) => ((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * n;
const x2lng = (x: number, n: number) => (x / n) * 360 - 180;
const y2lat = (y: number, n: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;

export interface PhotoResult { tex: THREE.Texture; tiles: number; missing: number }

/**
 * ローカル矩形 [x0,x1]×[y0,y1](m) を size×size px のテクスチャにする。
 * isAlive() が false になったら途中でやめて null を返す。
 */
export async function composePhoto(x0: number, y0: number, x1: number, y1: number, zoom: number, size: number, isAlive: () => boolean): Promise<PhotoResult | null> {
  const n = 2 ** zoom;
  const sw = toLatLng(x0, y0), ne = toLatLng(x1, y1);
  const tx0 = Math.floor(lng2x(sw.lng, n)), tx1 = Math.floor(lng2x(ne.lng, n));
  const ty0 = Math.floor(lat2y(ne.lat, n)), ty1 = Math.floor(lat2y(sw.lat, n));
  const jobs: Promise<{ bmp: ImageBitmap | null; x: number; y: number }>[] = [];
  for (let x = tx0; x <= tx1; x++) for (let y = ty0; y <= ty1; y++) jobs.push(loadTile(zoom, x, y).then((bmp) => ({ bmp, x, y })));
  const tiles = await Promise.all(jobs);
  if (!isAlive()) { tiles.forEach((t) => t.bmp?.close()); return null; }

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#7d8070';
  g.fillRect(0, 0, size, size);
  g.imageSmoothingQuality = 'high';
  const sx = size / (x1 - x0), sy = size / (y1 - y0);
  let missing = 0;
  for (const t of tiles) {
    if (!t.bmp) { missing++; continue; }
    // タイルの北西・南東の角をローカル平面へ
    const nw = toLocal(y2lat(t.y, n), x2lng(t.x, n)), se = toLocal(y2lat(t.y + 1, n), x2lng(t.x + 1, n));
    const px = (nw.x - x0) * sx, py = (y1 - nw.y) * sy;
    // 隙間ができないよう少し大きめに描く
    g.drawImage(t.bmp, px, py, (se.x - nw.x) * sx + 0.6, (nw.y - se.y) * sy + 0.6);
    t.bmp.close();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 8;
  // GPU に送ったらキャンバスのメモリは手放す
  tex.onUpdate = () => { canvas.width = canvas.height = 1; tex.onUpdate = null; };
  return { tex, tiles: tiles.length, missing };
}

/** 地面用: 写真には実際の日差しと影が写っているので、ライティングせずそのまま(少し暗く)出す */
export function groundPhotoMaterial(tex: THREE.Texture): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({ map: tex, color: 0xd2d2d2 });
}

/**
 * 道路用: 航空写真から路面標示(白線・横断歩道・黄線)だけ残し、それ以外はくすんだアスファルトにする材質。
 * paint=false（細い道）は標示を取り出さない（写真では屋根のひさしや白い車が標示と区別できないため）。
 * 写真の明るさの変化(影・補修跡)は弱めて残す。しきい値は京都市内の写真(z18)で調整した値（色は線形空間）。
 */
export function roadPhotoMaterial(tex: THREE.Texture, polygonOffsetUnits: number, paint = true): THREE.MeshLambertMaterial {
  const m = new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits });
  m.onBeforeCompile = (sh) => {
    sh.fragmentShader = `#define PAINT ${paint ? '1.0' : '0.0'}\n` + sh.fragmentShader.replace('#include <map_fragment>', `
#ifdef USE_MAP
  vec3 ph = texture2D( map, vMapUv ).rgb;
  float lum = dot( ph, vec3( 0.2126, 0.7152, 0.0722 ) );
  float mx = max( ph.r, max( ph.g, ph.b ) ), mn = min( ph.r, min( ph.g, ph.b ) );
  float sat = ( mx - mn ) / max( mx, 1e-3 );
  float white = smoothstep( 0.46, 0.62, lum ) * ( 1.0 - smoothstep( 0.15, 0.30, sat ) );
  float yellow = smoothstep( 0.20, 0.35, lum ) * smoothstep( 0.30, 0.45, sat ) * step( ph.b * 1.5, ph.g ) * step( ph.b * 1.5, ph.r );
  float paint = PAINT * max( white, yellow );
  vec3 asphalt = vec3( 0.97, 1.0, 1.06 ) * ( 0.022 + 0.36 * min( lum, 0.45 ) );
  diffuseColor.rgb *= mix( asphalt, min( ph * 1.1, vec3( 1.0 ) ), paint );
#endif
`);
  };
  m.customProgramCacheKey = () => `roadPhoto${paint ? 1 : 0}`;
  return m;
}
