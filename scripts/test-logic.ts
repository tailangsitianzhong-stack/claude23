// 道路スナップ・車の物理の簡易テスト: npm test
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roads.ts';
import { Vehicle } from '../src/vehicle.ts';
import { toLatLng, toLocal } from '../src/geo.ts';

// 座標変換の往復
const p = toLocal(35.0254, 135.7621); const q = toLatLng(p.x, p.y);
assert.ok(Math.abs(q.lat - 35.0254) < 1e-9 && Math.abs(q.lng - 135.7621) < 1e-9);

// 東西に延びる1本道 (y=0, x:0..1000)
const net = new RoadNetwork();
net.addWay(1, [{ x: 0, y: 0 }, { x: 1000, y: 0 }], 5);
const hit = net.nearest(300, 3, 50)!;
assert.ok(hit && Math.abs(hit.x - 300) < 1e-6 && Math.abs(hit.dist - 3) < 1e-6);
assert.ok(Math.abs(Math.abs(hit.dir) - Math.PI / 2) < 1e-6); // 東向き(北=0 時計回り → π/2)
assert.equal(net.nearest(300, 200, 50), null);

// 直進: アクセル全開で道路の外へ向けて走っても幅の内側に収まる
const car = new Vehicle(); car.place(100, 0, Math.PI / 4); // 北東へ斜めに走り出す
for (let i = 0; i < 600; i++) car.update(1 / 60, { throttle: 1, brake: 0, steer: 0, handbrake: false }, net);
assert.ok(Math.abs(car.y) <= 5.0001, `道路幅の外に出た y=${car.y}`);
assert.ok(car.x > 100, '前進している');

// 速度上限と、ブレーキで停止→後退
for (let i = 0; i < 600; i++) car.update(1 / 60, { throttle: 1, brake: 0, steer: 0, handbrake: false }, null);
assert.ok(car.speed <= 22.0001 && car.speed > 15, `speed=${car.speed}`);
for (let i = 0; i < 300; i++) car.update(1 / 60, { throttle: 0, brake: 1, steer: 0, handbrake: false }, null);
assert.ok(car.speed < 0 && car.speed >= -5.0001, `reverse speed=${car.speed}`);

// 右ステアで heading が増える(時計回り)
const c2 = new Vehicle(); c2.place(0, 0, 0); c2.speed = 8;
for (let i = 0; i < 60; i++) c2.update(1 / 60, { throttle: 0.3, brake: 0, steer: 1, handbrake: false }, null);
assert.ok(c2.heading > 0.1 && c2.x > 0, `heading=${c2.heading}`);

console.log('OK: all logic tests passed');
