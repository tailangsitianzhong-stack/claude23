import type { RoadNetwork } from './roads.ts';

export type Light = 'green' | 'yellow' | 'red';
export interface Signal { x: number; y: number; axes: number[] | null; offset: number; lastAlong: number; lastViolation: number }
export interface Violation { kind: 'red' | 'wrongway'; x: number; y: number }

const CYCLE2 = 60;      // 交差点: 2方向を交互に(60秒周期)
const CYCLE1 = 60;      // 歩行者用など1方向のみ
export const STOP_LINE = 6.5;  // 停止線の位置(交差点の中心から手前に m)
const PI = Math.PI;
const modPi = (a: number) => ((a % PI) + PI) % PI;
const angDiff = (a: number, b: number) => { const d = Math.abs(modPi(a) - modPi(b)); return Math.min(d, PI - d); }; // 向きの差(0〜π/2, 向きの正逆は区別しない)

/** 信号の灯色。group: 0=主な方向 1=交わる方向。tSec: 経過秒 */
export function lightOf(axesCount: number, group: number, tSec: number, offset: number): Light {
  if (axesCount <= 1) {
    const t = (tSec + offset) % CYCLE1;
    return t < 40 ? 'green' : t < 43 ? 'yellow' : 'red';
  }
  const t = (tSec + offset) % CYCLE2;
  if (group === 0) return t < 25 ? 'green' : t < 28 ? 'yellow' : 'red';
  return t >= 30 && t < 55 ? 'green' : t >= 55 && t < 58 ? 'yellow' : 'red';
}

/** 信号機の管理: 向きの決定、赤信号の通過判定 */
export class SignalSystem {
  signals: Signal[] = [];
  violations = 0;

  add(pts: { x: number; y: number }[]): void {
    for (const p of pts) {
      // 位置から決まる固定のずらし(信号ごとに周期がばらける)
      const off = ((Math.imul(Math.round(p.x * 7) ^ Math.round(p.y * 13), 2654435761) >>> 0) % 6000) / 100;
      this.signals.push({ x: p.x, y: p.y, axes: null, offset: off, lastAlong: NaN, lastViolation: -1e9 });
    }
  }

  /** 信号に接する道路の向きから、制御する方向(最大2つ)を決める。道路が未読み込みなら null のまま */
  resolveAxes(s: Signal, net: RoadNetwork): number[] | null {
    if (s.axes) return s.axes;
    const hits = net.query(s.x, s.y, 7);
    if (!hits.length) return null;
    const dirs = hits.map((h) => modPi(h.dir));
    const a0 = dirs[0];
    const rest = dirs.filter((d) => angDiff(d, a0) > 0.6);
    const g0 = dirs.filter((d) => angDiff(d, a0) <= 0.6);
    const mean = (ds: number[], ref: number) => modPi(ref + ds.reduce((sum, d) => { let x = d - ref; if (x > PI / 2) x -= PI; if (x < -PI / 2) x += PI; return sum + x; }, 0) / ds.length);
    s.axes = rest.length ? [mean(g0, a0), mean(rest, rest[0])] : [mean(g0, a0)];
    return s.axes;
  }

  /** 進行方向 travel(北=0,時計回りrad)に対応する方向番号。どの方向にも合わなければ -1 */
  groupFor(s: Signal, travel: number): number {
    if (!s.axes) return -1;
    let best = -1, bd = 0.7;
    s.axes.forEach((a, i) => { const d = angDiff(a, travel); if (d < bd) { bd = d; best = i; } });
    return best;
  }

  light(s: Signal, group: number, tSec: number): Light {
    return lightOf(s.axes?.length ?? 1, group, tSec, s.offset);
  }

  /**
   * 毎フレーム: 車が赤信号の停止線を越えたかを調べる。
   * 越えたら該当する信号を返す（同じ信号の連続検出は10秒あけて抑える）。
   */
  checkRedLight(net: RoadNetwork, x: number, y: number, heading: number, speed: number, tSec: number): Violation | null {
    if (speed < 1.5) return null; // 後退・ほぼ停止は対象外
    const dx = Math.sin(heading), dy = Math.cos(heading);
    let found: Violation | null = null;
    for (const s of this.signals) {
      const rx = s.x - x, ry = s.y - y;
      if (Math.abs(rx) > 45 || Math.abs(ry) > 45) continue;
      const along = rx * dx + ry * dy, lateral = Math.abs(-rx * dy + ry * dx);
      const prev = s.lastAlong;
      s.lastAlong = lateral < 10 && along > -15 && along < 45 ? along : NaN;
      if (!(prev > STOP_LINE && along <= STOP_LINE && along > -3 && lateral < 8)) continue;
      if (!this.resolveAxes(s, net)) continue;
      const g = this.groupFor(s, heading);
      if (g < 0) continue; // 曲がる車などでこの信号の方向と合わない
      if (this.light(s, g, tSec) !== 'red') continue;
      if (tSec - s.lastViolation < 10) continue;
      s.lastViolation = tSec;
      this.violations++;
      found = { kind: 'red', x: s.x, y: s.y };
    }
    return found;
  }
}

/** 逆走の判定: 車の周りの道路が全て一方通行で、どれも進行方向と逆向きなら true */
export function isWrongWay(net: RoadNetwork, x: number, y: number, heading: number, speed: number): boolean {
  if (Math.abs(speed) < 2) return false;
  const travel = speed >= 0 ? heading : heading + PI;
  const hits = net.query(x, y, 10).filter((h) => h.dist <= h.halfWidth + 0.8);
  if (!hits.length) return false;
  return hits.every((h) => h.oneway && Math.cos(travel - h.dir) < -0.4);
}
