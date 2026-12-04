import { wrapAngle } from './geo.ts';
import type { RoadNetwork } from './roads.ts';

export interface Controls { throttle: number; brake: number; steer: number; handbrake: boolean }

const WHEELBASE = 2.6;
export const MAX_SPEED = 22; // m/s ≒ 79km/h
const MAX_REVERSE = 5;
const ROAD_SEARCH = 60; // この距離内に道路がなければ拘束しない(河川敷や公園など)

/** 道路上を走る簡易な自転車モデル。heading は北=0 の時計回り(rad) */
export class Vehicle {
  x = 0; y = 0; heading = 0; speed = 0; steerAngle = 0;
  onRoad = false;

  place(x: number, y: number, heading: number): void {
    this.x = x; this.y = y; this.heading = heading; this.speed = 0; this.steerAngle = 0;
  }

  update(dt: number, c: Controls, roads: RoadNetwork | null): void {
    // 加減速
    if (c.throttle > 0) {
      const room = Math.max(0, 1 - Math.max(0, this.speed) / MAX_SPEED);
      this.speed += (this.speed < 0 ? 14 : 7 * (0.25 + 0.75 * room)) * c.throttle * dt;
    }
    if (c.brake > 0) {
      if (this.speed > 0.3) this.speed -= 16 * c.brake * dt;
      else this.speed = Math.max(-MAX_REVERSE, this.speed - 4 * c.brake * dt);
    }
    if (c.handbrake) this.speed -= Math.sign(this.speed) * Math.min(Math.abs(this.speed), 22 * dt);
    if (c.throttle === 0 && c.brake === 0) {
      const drag = 0.35 * this.speed * dt + Math.sign(this.speed) * 0.8 * dt;
      this.speed = Math.abs(drag) >= Math.abs(this.speed) ? 0 : this.speed - drag;
    }
    this.speed = Math.max(-MAX_REVERSE, Math.min(MAX_SPEED, this.speed));

    // ステアリング: 速いほど切れ角を小さく、なめらかに追従
    const maxSteer = 0.6 / (1 + Math.abs(this.speed) / 7);
    const target = c.steer * maxSteer;
    this.steerAngle += (target - this.steerAngle) * Math.min(1, 9 * dt);
    this.heading = wrapAngle(this.heading + (this.speed * Math.tan(this.steerAngle) / WHEELBASE) * dt);

    this.x += Math.sin(this.heading) * this.speed * dt;
    this.y += Math.cos(this.heading) * this.speed * dt;

    // 道路からはみ出さないよう、道路の幅の内側へ押し戻す
    this.onRoad = false;
    if (roads) {
      const hit = roads.nearest(this.x, this.y, ROAD_SEARCH);
      if (hit) {
        this.onRoad = true;
        if (hit.dist > hit.halfWidth) {
          const k = hit.halfWidth / hit.dist;
          this.x = hit.x + (this.x - hit.x) * k;
          this.y = hit.y + (this.y - hit.y) * k;
          this.speed *= Math.max(0, 1 - 2.5 * dt); // 縁をこする減速
        }
      }
    }
  }
}
