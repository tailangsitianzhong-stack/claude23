import { wrapAngle } from './geo.ts';
import type { CarSpec } from './cars.ts';
import type { RoadNetwork } from './roads.ts';
import type { BuildingCollider } from './buildings.ts';

/** up=前進ペダル(↑/W/GAS) down=ブレーキ/後退ペダル(↓/S/BRAKE) */
export interface Controls { throttle: number; brake: number; steer: number; handbrake: boolean }

const ROAD_SEARCH = 60; // この距離内に道路がなければ拘束しない(河川敷や公園など)
const approach = (v: number, t: number, rate: number, dt: number) => (v < t ? Math.min(t, v + rate * dt) : Math.max(t, v - rate * dt));

/**
 * 道路上を走る自転車モデル＋AT(D/R)。heading は北=0の時計回り(rad)。
 * - Dレンジ: ↑=アクセル ↓=ブレーキ。停止中に↓を0.35秒踏み続けるとRへ。
 * - Rレンジ: ↓=アクセル(後退) ↑=ブレーキ。停止中に↑を0.35秒踏み続けるとDへ。
 * ペダルは踏み込み/戻しに時間がかかり、エンジンブレーキ・空気抵抗も働く。
 */
export class Vehicle {
  x = 0; y = 0; z = 0; heading = 0; speed = 0; steerAngle = 0; // z = 路面の高さ(自作ワールド版で使用)
  gear: 'D' | 'R' = 'D';
  gasPedal = 0; brakePedal = 0;
  accel = 0; // 前後加速度(m/s², なめらか) — カメラの前傾/後傾に使う
  onRoad = false;
  /** true: 道路の幅からはみ出さない / false: 道路の外も走れる(建物が壁になる) */
  roadClamp = true;
  private shiftT = 0;

  spec: CarSpec;
  constructor(spec: CarSpec) { this.spec = spec; }

  setSpec(spec: CarSpec): void { this.spec = spec; this.speed = Math.min(Math.abs(this.speed), spec.maxSpeed) * Math.sign(this.speed); }

  place(x: number, y: number, heading: number): void {
    this.x = x; this.y = y; this.heading = heading; this.speed = 0; this.steerAngle = 0;
    this.gear = 'D'; this.gasPedal = 0; this.brakePedal = 0; this.accel = 0; this.shiftT = 0;
  }

  /** slope: 進行方向の勾配(sin)。上り坂で正。重力で減速/加速する */
  update(dt: number, c: Controls, roads: RoadNetwork | null, slope = 0): void {
    const s = this.spec;
    const prevSpeed = this.speed;

    // オートマ: 停止付近でブレーキ側ペダルを踏み続けると D⇄R
    const slow = Math.abs(this.speed) < 0.6;
    if (slow && ((this.gear === 'D' && c.brake > 0.5 && c.throttle < 0.2) || (this.gear === 'R' && c.throttle > 0.5 && c.brake < 0.2))) {
      this.shiftT += dt;
      if (this.shiftT > 0.35) { this.gear = this.gear === 'D' ? 'R' : 'D'; this.shiftT = 0; }
    } else this.shiftT = 0;

    const accIn = this.gear === 'D' ? c.throttle : c.brake;
    const brkIn = this.gear === 'D' ? c.brake : c.throttle;
    this.gasPedal = approach(this.gasPedal, accIn, accIn > this.gasPedal ? 3.5 : 8, dt);
    this.brakePedal = approach(this.brakePedal, brkIn, brkIn > this.brakePedal ? 7 : 12, dt);

    // 駆動力（最高速に近づくほど減る）
    const dirSign = this.gear === 'D' ? 1 : -1;
    const vmax = this.gear === 'D' ? s.maxSpeed : s.maxReverse;
    const along = Math.max(0, this.speed * dirSign);
    const drive = s.accel * this.gasPedal * (1 - Math.pow(Math.min(1, along / vmax), 1.6)) * (this.gear === 'D' ? 1 : 0.6);
    this.speed += dirSign * drive * dt;

    // 制動・抵抗(常に進行方向と逆向き): ブレーキ + ハンドブレーキ + 転がり + 空気抵抗 + エンジンブレーキ
    const mag = Math.abs(this.speed);
    const resist = s.brake * this.brakePedal + (c.handbrake ? 24 : 0) + 0.4 + 0.0012 * mag * mag + (this.gasPedal < 0.05 ? 0.9 : 0);
    this.speed -= Math.sign(this.speed) * Math.min(mag, resist * dt);
    this.speed -= 9.8 * slope * dt; // 上り坂は減速、下り坂は加速（符号付き速度なので前進・後退どちらも正しく働く）
    this.speed = Math.max(-s.maxReverse, Math.min(s.maxSpeed, this.speed));
    this.accel += ((this.speed - prevSpeed) / Math.max(dt, 1e-3) - this.accel) * Math.min(1, 6 * dt);

    // ステアリング: 速いほど切れ角を小さく、なめらかに追従
    const maxSteer = s.maxSteer / (1 + Math.abs(this.speed) / s.steerFalloff);
    this.steerAngle += (c.steer * maxSteer - this.steerAngle) * Math.min(1, s.steerRate * dt);
    this.heading = wrapAngle(this.heading + ((this.speed * Math.tan(this.steerAngle)) / s.wheelbase) * dt);

    this.x += Math.sin(this.heading) * this.speed * dt;
    this.y += Math.cos(this.heading) * this.speed * dt;

    // 道路からはみ出さないよう、道路の幅の内側へ押し戻す
    this.onRoad = false;
    if (roads) {
      const hit = roads.nearest(this.x, this.y, ROAD_SEARCH);
      if (hit) {
        this.onRoad = hit.dist <= hit.halfWidth + 1;
        if (!this.roadClamp) { /* 自由走行: 押し戻さない */ } else if (hit.dist > hit.halfWidth) {
          this.onRoad = true;
          const k = hit.halfWidth / hit.dist;
          this.x = hit.x + (this.x - hit.x) * k;
          this.y = hit.y + (this.y - hit.y) * k;
          this.speed *= Math.max(0, 1 - 2.5 * dt); // 縁をこする減速
        }
      }
      // 自由走行で道路の外(土や草の上)は抵抗が大きい
      if (!this.roadClamp && !this.onRoad) this.speed -= Math.sign(this.speed) * Math.min(Math.abs(this.speed), 2.5 * dt);
    }
  }

  /** 車体を覆う円（前後に並べる）。建物との当たり判定用 */
  bodyCircles(): { x: number; y: number; r: number }[] {
    const { length: L, width: W } = this.spec;
    const n = Math.max(1, Math.round(L / W)), r = W / 2, span = Math.max(0, L / 2 - r);
    const fx = Math.sin(this.heading), fy = Math.cos(this.heading);
    const out = [];
    for (let i = 0; i < n; i++) {
      const o = n === 1 ? 0 : -span + (2 * span * i) / (n - 1);
      out.push({ x: this.x + fx * o, y: this.y + fy * o, r });
    }
    return out;
  }

  /**
   * 建物から押し出し、壁に向かう速度成分を消す（少し跳ね返る）。
   * 戻り値: 衝突の強さ(壁に向かっていた速度 m/s)。当たっていなければ 0
   */
  collide(buildings: BuildingCollider): number {
    let impact = 0;
    for (let iter = 0; iter < 3; iter++) {
      let hit = false;
      for (const c of this.bodyCircles()) {
        const k = buildings.contact(c.x, c.y, c.r);
        if (!k) continue;
        hit = true;
        this.x += k.dx; this.y += k.dy;
        // 速度ベクトルの壁方向成分を反転(反発係数0.15)。壁沿いの成分は残す
        const fx = Math.sin(this.heading), fy = Math.cos(this.heading);
        const vx = this.speed * fx, vy = this.speed * fy;
        const vn = vx * k.nx + vy * k.ny;
        if (vn < 0) {
          impact = Math.max(impact, -vn);
          const nvx = vx - 1.15 * vn * k.nx, nvy = vy - 1.15 * vn * k.ny;
          const along = nvx * fx + nvy * fy;
          const mag = Math.hypot(nvx, nvy);
          if (along > 0.3 && mag > 0.5) {
            // かすった: 車体が壁に沿う向きへ回り、こすりながら進む（1回の接触で最大35°）
            const turn = Math.max(-0.61, Math.min(0.61, wrapAngle(Math.atan2(nvx, nvy) - this.heading)));
            this.heading = wrapAngle(this.heading + turn);
            this.speed = mag * Math.cos(Math.abs(wrapAngle(Math.atan2(nvx, nvy) - this.heading))) * 0.97;
          } else {
            this.speed = along * 0.97; // 正面衝突: 止まって少し跳ね返る
          }
        }
      }
      if (!hit) break;
    }
    return impact;
  }

  /** エンジン回転の目安 0〜1（簡易ギア: 速度に応じて段が上がり回転が落ちる） */
  get rpm(): number {
    const g = this.spec.engine.gears;
    const r = (Math.abs(this.speed) / this.spec.maxSpeed) * g;
    const gearIdx = Math.min(g - 1, Math.floor(r));
    const frac = Math.min(1, r - gearIdx);
    return 0.12 + 0.88 * (0.2 + 0.8 * frac) * (0.55 + 0.45 * Math.max(this.gasPedal, 0.3));
  }
}
