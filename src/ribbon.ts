/** 地面に貼り付く帯(道路・水路・路面標示)のメッシュ頂点を out に追加する */
export interface RibbonOut { pos: number[]; idx: number[]; uv?: number[] }

/**
 * pts に沿って幅 width の帯を作る。
 * - bridgeH があれば、帯の高さは始点からの距離 s の関数(橋)。なければ左右の縁ごとに地形 heightAt に貼り付ける。
 * - uvPeriod > 0 なら out.uv に (横0〜1, 縦=距離/uvPeriod) を入れる（破線や矢印の繰り返し用）。
 */
export function appendRibbon(out: RibbonOut, ptsIn: { x: number; y: number }[], width: number, lift: number,
  heightAt: (x: number, y: number) => number, bridgeH: ((s: number) => number) | null, uvPeriod = 0): void {
  // 約5m間隔に分割
  const pts: { x: number; y: number; s: number }[] = [];
  let s = 0;
  for (let i = 0; i + 1 < ptsIn.length; i++) {
    const a = ptsIn[i], b = ptsIn[i + 1];
    const L = Math.hypot(b.x - a.x, b.y - a.y), n = Math.max(1, Math.ceil(L / 5));
    for (let k = 0; k < n; k++) pts.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n, s: s + (L * k) / n });
    s += L;
  }
  const last = ptsIn[ptsIn.length - 1];
  pts.push({ x: last.x, y: last.y, s });
  if (pts.length < 2) return;

  const half = width / 2, v0 = out.pos.length / 3;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], pa = pts[Math.max(0, i - 1)], pb = pts[Math.min(pts.length - 1, i + 1)];
    let tx = pb.x - pa.x, ty = pb.y - pa.y;
    const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    const nx = -ty, ny = tx; // 左向き法線
    // 曲がり角では内側に食い込まないよう、前後の線分の向きで幅を補正
    const d1x = p.x - pa.x, d1y = p.y - pa.y, d2x = pb.x - p.x, d2y = pb.y - p.y;
    const l1 = Math.hypot(d1x, d1y), l2 = Math.hypot(d2x, d2y);
    let miter = 1;
    if (l1 > 1e-6 && l2 > 1e-6) { const cosA = (d1x * d2x + d1y * d2y) / (l1 * l2); miter = Math.min(1.8, 1 / Math.max(0.55, Math.sqrt((1 + cosA) / 2))); }
    const lx = p.x + nx * half * miter, ly = p.y + ny * half * miter, rx = p.x - nx * half * miter, ry = p.y - ny * half * miter;
    const hl = bridgeH ? bridgeH(p.s) : heightAt(lx, ly);
    const hr = bridgeH ? bridgeH(p.s) : heightAt(rx, ry);
    out.pos.push(lx, hl + lift, -ly, rx, hr + lift, -ry);
    if (uvPeriod > 0) out.uv?.push(0, p.s / uvPeriod, 1, p.s / uvPeriod);
  }
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = v0 + i * 2;
    out.idx.push(a, a + 1, a + 3, a, a + 3, a + 2);
  }
}
