// 道路スナップ・車の物理・車種定義の簡易テスト: npm test
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roads.ts';
import { Vehicle, type Controls } from '../src/vehicle.ts';
import { toLatLng, toLocal } from '../src/geo.ts';
import { CARS, carById } from '../src/cars.ts';
import { Terrain, decodeDem } from '../src/terrain.ts';
import { bridgeHeight } from '../src/bridge.ts';
import { roadWidth, wayInfoOf } from '../src/roads.ts';
import { BuildingCollider, circleVsPolygon, decodeBuildingPack, type Building } from '../src/buildings.ts';
import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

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

// ---- 地形・道路の幅・橋 ----
// 標高PNGの復号: 0.01m単位、無効値、負の値
assert.equal(decodeDem(0, 0, 100), 1);
assert.ok(Number.isNaN(decodeDem(128, 0, 0)));
assert.ok(Math.abs(decodeDem(255, 255, 156) - -1) < 1e-9);

// 東へ1ピクセルごとに1m上る斜面: 約78m東へ進むと約10m高くなる
const terrain = new Terrain();
const tile = new Float32Array(256 * 256);
for (let iy = 0; iy < 256; iy++) for (let ix = 0; ix < 256; ix++) tile[iy * 256 + ix] = 50 + ix;
for (const [a, b] of [[14369, 6488], [14370, 6488], [14371, 6488], [14369, 6489], [14370, 6489], [14371, 6489], [14369, 6490], [14370, 6490], [14371, 6490]]) terrain.setTile(a, b, tile);
const dh = terrain.heightAt(78, 0) - terrain.heightAt(0, 0);
assert.ok(dh > 9 && dh < 11, `dh=${dh}`);
assert.ok(Math.abs(terrain.heightAt(0, 100) - terrain.heightAt(0, -100)) < 0.01, '南北は平ら');

// 道路の幅: width > lanes > 種別
assert.equal(roadWidth({ highway: 'residential' }), 5);
assert.equal(roadWidth({ highway: 'primary', lanes: '4' }), 12.4);
assert.equal(roadWidth({ highway: 'residential', width: '3.5' }), 3.5);
assert.ok(wayInfoOf(1, { highway: 'primary', bridge: 'yes' }, []).bridge);
assert.ok(!wayInfoOf(2, { highway: 'primary' }, []).bridge);

// 橋: 両端は地面と同じ高さ、中央は持ち上がる
assert.equal(bridgeHeight(40, 44, 100, 0), 40);
assert.ok(Math.abs(bridgeHeight(40, 44, 100, 100) - 44) < 1e-9);
assert.ok(bridgeHeight(40, 40, 100, 50) > 42 && bridgeHeight(40, 40, 100, 50) <= 44.5);

// 高架の上と下: 現在の高さに近い層を選ぶ
const net2 = new RoadNetwork();
net2.addWay(5, [{ x: 0, y: 0 }, { x: 100, y: 0 }], 4);
net2.setWayHeights(5, [10, 10]);
assert.equal(net2.surfaceHeight(50, 0, 0, 0), 0, '高架の下の道路を走っている');
assert.equal(net2.surfaceHeight(50, 0, 0, 9), 10, '高架の上を走っている');
assert.equal(net2.surfaceHeight(50, 30, 0, 9), 0, '道路の外は地形');

// 坂道: 上りは減速、下りは加速
const up = new Vehicle(carById('compact')); up.place(0, 0, 0); up.speed = 15;
const flat = new Vehicle(carById('compact')); flat.place(0, 0, 0); flat.speed = 15;
const down = new Vehicle(carById('compact')); down.place(0, 0, 0); down.speed = 15;
for (let i = 0; i < 120; i++) { up.update(1 / 60, ctl(), null, 0.1); flat.update(1 / 60, ctl(), null, 0); down.update(1 / 60, ctl(), null, -0.1); }
assert.ok(up.speed < flat.speed - 1 && down.speed > flat.speed + 1, `up=${up.speed} flat=${flat.speed} down=${down.speed}`);

// ---- 建物 ----
// 10m四方の建物(反時計回り): 原点の南西角 (0,0)-(10,10)
const sq = { xs: [0, 10, 10, 0], ys: [0, 0, 10, 10] };
assert.equal(circleVsPolygon(-2, 5, 1, sq.xs, sq.ys), null, '離れていれば接触なし');
const bc1 = circleVsPolygon(-0.5, 5, 1, sq.xs, sq.ys)!; // 西の壁に0.5mめり込み
assert.ok(bc1 && Math.abs(bc1.depth - 0.5) < 1e-9 && Math.abs(bc1.nx + 1) < 1e-9 && Math.abs(bc1.ny) < 1e-9, JSON.stringify(bc1));
const bc2 = circleVsPolygon(1, 5, 1, sq.xs, sq.ys)!; // 中心が建物の中 → 西へ2m押し出す
assert.ok(bc2 && Math.abs(bc2.dx + 2) < 1e-9 && Math.abs(bc2.nx + 1) < 1e-9, JSON.stringify(bc2));

const mkB = (xs: number[], ys: number[], tile = 't'): Building => ({
  xs: Float64Array.from(xs), ys: Float64Array.from(ys), height: 8, kind: 0, cx: 0, cy: 0,
  minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys), tile, seed: 0,
});
const col = new BuildingCollider();
col.addTile('a', [mkB([20, 30, 30, 20], [-10, -10, 10, 10])]); // 東に壁
assert.ok(col.contact(19.5, 0, 1));
// 正面衝突: 東向き(heading=π/2)に15m/sで壁へ → 壁の手前で止まり少し跳ね返る
const hc = new Vehicle(carById('compact')); hc.roadClamp = false; hc.place(10, 0, Math.PI / 2); hc.speed = 15;
let maxImpact = 0;
for (let i = 0; i < 120; i++) { const st = Math.max(1, Math.ceil(Math.abs(hc.speed) / 60 / 0.4)); for (let k = 0; k < st; k++) { hc.update(1 / 60 / st, ctl({ throttle: 1 }), null); maxImpact = Math.max(maxImpact, hc.collide(col)); } }
assert.ok(hc.x < 20 - 0.9 + 1e-6 + 2.1, `壁を抜けた x=${hc.x}`); // 前端の円が壁の手前
assert.ok(maxImpact > 10, `impact=${maxImpact}`);
// 高速(44m/s)でも細かく分ければ抜けない
const fast = new Vehicle(carById('sports')); fast.roadClamp = false; fast.place(0, 0, Math.PI / 2); fast.speed = 44;
for (let i = 0; i < 60; i++) { const st = Math.min(8, Math.max(1, Math.ceil(Math.abs(fast.speed) * 0.05 / 0.4))); for (let k = 0; k < st; k++) { fast.update(0.05 / st, ctl({ throttle: 1 }), null); fast.collide(col); } }
assert.ok(fast.x < 20, `高速ですり抜けた x=${fast.x}`);
// 斜めにかすると、止まらずに減速して壁沿いに進む
const gl = new Vehicle(carById('compact')); gl.roadClamp = false; gl.place(18.2, -8, Math.PI / 2 - 1.2); gl.speed = 12; // ほぼ北向き、少し東へ
for (let i = 0; i < 30; i++) { gl.update(1 / 60, ctl(), null); gl.collide(col); }
assert.ok(gl.speed > 6 && gl.y > -3, `glancing speed=${gl.speed} y=${gl.y}`);
// タイル単位の削除
col.removeTile('a');
assert.equal(col.contact(19.5, 0, 1), null); assert.equal(col.size, 0);

// 同梱データ: 全パックをデコードして棟数・座標の妥当性を確認
const bdir = new URL('../public/buildings/', import.meta.url);
const idx = JSON.parse(readFileSync(new URL('index.json', bdir), 'utf8')) as { packs: string[] };
let total = 0, nearCityHall = 0, maxH = 0;
for (const key of idx.packs) {
  const [px, py] = key.split('_').map(Number);
  const bs = decodeBuildingPack(gunzipSync(readFileSync(new URL(`${key}.bin.gz`, bdir))), px, py);
  total += bs.length;
  for (const b of bs) {
    if (Math.hypot(b.cx, b.cy) < 300) nearCityHall++;
    maxH = Math.max(maxH, b.height);
    if (b.xs.length < 3) throw new Error('頂点が3未満の建物');
  }
}
assert.equal(total, 681660, `棟数 ${total}`);
assert.ok(nearCityHall > 200, `京都市役所の周り300mの建物 ${nearCityHall}`);
assert.ok(maxH > 30 && maxH < 300, `maxH=${maxH}`);
console.log(`  buildings: ${total}棟, 市役所周辺 ${nearCityHall}棟, 最高 ${maxH}m`);
assert.ok(readdirSync(bdir).length === idx.packs.length + 1);

console.log('OK: all logic tests passed');
