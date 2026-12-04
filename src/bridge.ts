/** 橋の路面高さ。両端(地面の高さ h0,h1)を結び、中央を持ち上げて高架らしくする。len=橋の長さ, s=始点からの距離 */
export function bridgeHeight(h0: number, h1: number, len: number, s: number): number {
  if (len <= 0) return h0;
  const t = Math.max(0, Math.min(1, s / len));
  const clearance = Math.min(4.5, len * 0.08);
  const ramp = Math.min(25, len / 2);
  const edge = Math.min(s, len - s);
  const u = Math.max(0, Math.min(1, edge / ramp));
  const smooth = u * u * (3 - 2 * u);
  return h0 + (h1 - h0) * t + clearance * smooth;
}

/** 折れ線の累積距離 */
export function cumulative(pts: { x: number; y: number }[]): number[] {
  const out = [0];
  for (let i = 1; i < pts.length; i++) out.push(out[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  return out;
}
