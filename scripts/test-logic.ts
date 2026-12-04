// 道路スナップ・車の物理・車種定義の簡易テスト: npm test
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roads.ts';
import { Vehicle, type Controls } from '../src/vehicle.ts';
import { toLatLng, toLocal } from '../src/geo.ts';
import { CARS, carById } from '../src/cars.ts';

const ctl = (o: Partial<Controls> = {}): Controls => ({ throttle: 0, brake: 0, steer: 0, handbrake: false, ...o });
const run = (v: Vehicle, sec: number, c: Controls, net: RoadNetwork | null = null) => { for (let i = 0; i < sec * 60; i++) v.update(1 / 60, c, net); };

// 座標変換の往復
const p = toLocal(35.0254, 135.7621); const q = toLatLng(p.x, p.y);
assert.ok(Math.abs(q.lat - 35.0254) < 1e-9 && Math.abs(q.lng - 135.7621) < 1e-9);

// 東西に延びる1本道 (y=0, x:0..1000)
const net = new RoadNetwork();
net.addWay(1, [{ x: 0, y: 0 }, { x: 1000, y: 0 }], 5);
const hit = net.nearest(300, 3, 50)!;
assert.ok(hit && Math.abs(hit.x - 300) < 1e-6 && Math.abs(hit.dist - 3) < 1e-6);
assert.ok(Math.abs(Math.abs(hit.dir) - Math.PI / 2) < 1e-6);
assert.equal(net.nearest(300, 200, 50), null);

// 道路の外へ向けて走っても幅の内側に収まる
const car = new Vehicle(carById('compact')); car.place(100, 0, Math.PI / 4);
run(car, 10, ctl({ throttle: 1 }), net);
assert.ok(Math.abs(car.y) <= 5.0001, `道路幅の外に出た y=${car.y}`);
assert.ok(car.x > 100);

// ペダルは徐々に効く（踏んだ直後は全開加速にならない）
const v0 = new Vehicle(carById('compact')); v0.place(0, 0, 0);
run(v0, 0.1, ctl({ throttle: 1 }));
assert.ok(v0.gasPedal > 0.2 && v0.gasPedal < 0.5, `gasPedal=${v0.gasPedal}`);

// 車種ごとの性能差: 0→100km/h 相当の速度到達と最高速
const speedAfter = (id: string, sec: number) => { const v = new Vehicle(carById(id)); v.place(0, 0, 0); run(v, sec, ctl({ throttle: 1 })); return v.speed; };
assert.ok(speedAfter('sports', 5) > speedAfter('compact', 5) && speedAfter('compact', 5) > speedAfter('bus', 5), '加速: sports > compact > bus');
for (const c of CARS) { const s = speedAfter(c.id, 60); assert.ok(s <= c.maxSpeed + 1e-6 && s > c.maxSpeed * 0.7, `${c.id} top=${s}`); }

// ブレーキで停止 → 踏み続けるとRに入りバックする
const v1 = new Vehicle(carById('compact')); v1.place(0, 0, 0); v1.speed = 15;
run(v1, 6, ctl({ brake: 1 }));
assert.equal(v1.gear, 'R'); assert.ok(v1.speed < -1 && v1.speed >= -5.0001, `rev=${v1.speed}`);
// Rでアクセル側(↑)を踏み続けると、停止後にDへ戻る
run(v1, 6, ctl({ throttle: 1 }));
assert.equal(v1.gear, 'D'); assert.ok(v1.speed > 1);

// 惰性: アクセルを離すとゆっくり減速(エンジンブレーキ)
const v2 = new Vehicle(carById('compact')); v2.place(0, 0, 0); v2.speed = 20; run(v2, 3, ctl());
assert.ok(v2.speed < 20 && v2.speed > 8, `coast=${v2.speed}`);

// 右ステアで heading が増える(時計回り)
const c2 = new Vehicle(carById('compact')); c2.place(0, 0, 0); c2.speed = 8;
run(c2, 1, ctl({ throttle: 0.3, steer: 1 }));
assert.ok(c2.heading > 0.1 && c2.x > 0, `heading=${c2.heading}`);
// バスはコンパクトより回頭が鈍い
const turn = (id: string) => { const v = new Vehicle(carById(id)); v.place(0, 0, 0); v.speed = 8; run(v, 1, ctl({ throttle: 0.3, steer: 1 })); return v.heading; };
assert.ok(turn('bus') < turn('compact') * 0.6, `bus=${turn('bus')} compact=${turn('compact')}`);

console.log('OK: all logic tests passed');
