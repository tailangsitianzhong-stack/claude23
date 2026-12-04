// 京都市中心付近を原点にした平面座標（x=東, y=北, 単位m）。京都市域(±15km程度)なら誤差は無視できる。
export const ORIGIN = { lat: 35.0116, lng: 135.7681 };
const R = 6378137;
const DEG = Math.PI / 180;
const KX = R * Math.cos(ORIGIN.lat * DEG) * DEG; // 経度1度あたりm
const KY = R * DEG; // 緯度1度あたりm

export function toLocal(lat: number, lng: number): { x: number; y: number } {
  return { x: (lng - ORIGIN.lng) * KX, y: (lat - ORIGIN.lat) * KY };
}
export function toLatLng(x: number, y: number): { lat: number; lng: number } {
  return { lat: ORIGIN.lat + y / KY, lng: ORIGIN.lng + x / KX };
}
/** 角度を (-π, π] に正規化 */
export function wrapAngle(a: number): number {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}

// ---- タイル格子（道路・建物の読み込み単位。scripts/build-*.py の TILE と一致させること） ----
export const TILE_DEG = 0.008; // 約0.9km(南北)×0.73km(東西)
export function tileBounds(tx: number, ty: number) {
  return { s: ty * TILE_DEG, n: (ty + 1) * TILE_DEG, w: tx * TILE_DEG, e: (tx + 1) * TILE_DEG };
}
export const tileOf = (lat: number, lng: number) => ({ tx: Math.floor(lng / TILE_DEG), ty: Math.floor(lat / TILE_DEG) });
