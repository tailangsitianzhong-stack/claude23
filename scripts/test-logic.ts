// 道路スナップ・車の物理・車種定義の簡易テスト: npm test
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roads.ts';
import { Vehicle, type Controls } from '../src/vehicle.ts';
import { tileBounds, toLatLng, toLocal } from '../src/geo.ts';
import { CARS, carById } from '../src/cars.ts';
import { Terrain, decodeDem } from '../src/terrain.ts';
import { bridgeHeight } from '../src/bridge.ts';
import { roadWidth, wayInfoOf } from '../src/roads.ts';
import { BuildingCollider, circleVsPolygon, decodeBuildingTile, type Building } from '../src/buildings.ts';
import { SignalSystem, isWrongWay, lightOf } from '../src/signals.ts';
import { decodeWaterPack } from '../src/water.ts';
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

// 同梱データ(v2: PLATEAU + OSM補完, 1ファイル=1タイル): 全タイルをデコードして棟数・座標・LOD2形状の妥当性を確認
const bdir = new URL('../public/buildings/', import.meta.url);
const idx = JSON.parse(readFileSync(new URL('index.json', bdir), 'utf8')) as { v: number; packTiles: number; packs: string[] };
assert.equal(idx.v, 2); assert.equal(idx.packTiles, 1);
let total = 0, nearCityHall = 0, maxH = 0, lod2 = 0, lod2Near = 0, tris = 0, roofDown = 0, roofV = 0;
for (const key of idx.packs) {
  const [tx, ty] = key.split('_').map(Number);
  const bs = decodeBuildingTile(gunzipSync(readFileSync(new URL(`${key}.bin.gz`, bdir))), tx, ty);
  const tb = tileBounds(tx, ty), t0 = toLocal(tb.s, tb.w), t1 = toLocal(tb.n, tb.e);
  for (const b of bs) {
    if (b.hidden) continue;
    total++;
    if (Math.hypot(b.cx, b.cy) < 300) nearCityHall++;
    maxH = Math.max(maxH, b.height);
    if (b.xs.length < 3) throw new Error('頂点が3未満の建物');
    assert.equal(b.tile, key);
    // 重心はファイルのタイル内（複数の外形を持つ建物の2つ目以降は少しはみ出すことがある）
    assert.ok(b.cx > t0.x - 150 && b.cx < t1.x + 150 && b.cy > t0.y - 150 && b.cy < t1.y + 150, `${key} の外の建物 ${b.cx},${b.cy}`);
    const l = b.lod2;
    if (!l) continue;
    lod2++; if (Math.hypot(b.cx, b.cy) < 300) lod2Near++;
    const V = l.roof.length;
    tris += l.idx.length / 3;
    for (let i = 0; i < l.idx.length; i++) if (l.idx[i] >= V) throw new Error('三角形の頂点番号が範囲外');
    for (let i = 0; i < V; i++) {
      const x = l.pos[i * 3], y = l.pos[i * 3 + 1], z = l.pos[i * 3 + 2];
      if (z < -0.01 || z > 300) throw new Error(`z=${z}`);
      // 形状は外形の近く（座標の取り違えがないこと）
      if (x < b.minX - 30 || x > b.maxX + 30 || y < b.minY - 30 || y > b.maxY + 30) throw new Error(`外形から離れた頂点 ${key}`);
      if (l.roof[i]) { roofV++; if (l.nrm[i * 3 + 2] < -0.01) roofDown++; }
    }
  }
}
assert.ok(total > 600000, `棟数 ${total}`);
assert.ok(nearCityHall > 200, `京都市役所の周り300mの建物 ${nearCityHall}`);
assert.ok(lod2 > 80000 && lod2Near > 100, `LOD2 ${lod2}棟 / 市役所周辺 ${lod2Near}棟`);
assert.equal(roofDown, 0, '下向きの屋根');
assert.ok(maxH > 30 && maxH < 300, `maxH=${maxH}`);
console.log(`  buildings: ${total}棟 (LOD2 ${lod2}棟, ${(tris / 1e6).toFixed(1)}M三角形, 屋根頂点 ${roofV}), 市役所周辺 ${nearCityHall}棟 (LOD2 ${lod2Near}), 最高 ${maxH}m`);
assert.ok(readdirSync(bdir).length === idx.packs.length + 1);

// ---- 信号 ----
// 灯色の周期: 2方向を交互に。同時に両方向が青になることはない
for (let t = 0; t < 60; t += 0.5) {
  const a = lightOf(2, 0, t, 0), b = lightOf(2, 1, t, 0);
  assert.ok(!(a !== 'red' && b !== 'red'), `t=${t} 両方向が同時に青/黄`);
}
assert.equal(lightOf(2, 0, 10, 0), 'green'); assert.equal(lightOf(2, 0, 26, 0), 'yellow'); assert.equal(lightOf(2, 0, 40, 0), 'red');
assert.equal(lightOf(2, 1, 40, 0), 'green'); assert.equal(lightOf(1, 0, 50, 0), 'red');
assert.equal(lightOf(2, 0, 10, 60), 'green', 'offsetは周期でラップ');

// 十字路: 南北の道と東西の道が(0,0)で交わる。信号は(0,0)
const xnet = new RoadNetwork();
xnet.addWay(10, [{ x: 0, y: -200 }, { x: 0, y: 200 }], 4);
xnet.addWay(11, [{ x: -200, y: 0 }, { x: 200, y: 0 }], 4);
const sys = new SignalSystem(); sys.add([{ x: 0, y: 0 }]); sys.signals[0].offset = 0;
const sig = sys.signals[0];
assert.deepEqual(sys.resolveAxes(sig, xnet)!.length, 2, '十字路は2方向');
const gN = sys.groupFor(sig, 0), gE = sys.groupFor(sig, Math.PI / 2);
assert.ok(gN >= 0 && gE >= 0 && gN !== gE, '南北と東西は別の方向');
assert.equal(sys.groupFor(sig, Math.PI / 4 + 0.05), -1, '斜めの向きはどちらにも属さない');
// 北向きに走って停止線を越える。信号が赤の時刻と青の時刻で結果が変わる
const run1 = (tSec: number) => {
  const s2 = new SignalSystem(); s2.add([{ x: 0, y: 0 }]); s2.signals[0].offset = 0; s2.resolveAxes(s2.signals[0], xnet);
  let v = null;
  for (let y = -40; y < 10; y += 0.25) v = s2.checkRedLight(xnet, 0, y, 0, 10, tSec) ?? v;
  return v;
};
const gNorth = sys.groupFor(sig, 0);
const tRed = gNorth === 0 ? 40 : 10, tGreen = gNorth === 0 ? 10 : 40; // 北向きの方向が赤/青になる時刻
assert.ok(run1(tRed), '赤信号の停止線超えは違反'); assert.equal(run1(tGreen), null, '青信号は違反でない');
// 停止して待てば違反にならない / 後退や超低速は対象外
const s3 = new SignalSystem(); s3.add([{ x: 0, y: 0 }]); s3.signals[0].offset = 0; s3.resolveAxes(s3.signals[0], xnet);
let none = null; for (let y = -40; y < -8; y += 0.25) none = s3.checkRedLight(xnet, 0, y, 0, 10, tRed) ?? none;
assert.equal(none, null, '停止線の手前で止まれば違反なし');
assert.equal(s3.checkRedLight(xnet, 0, -3, 0, 0.5, tRed), null);

// 逆走: 北向きの一方通行(点の並び=通行方向)に、南向きで進入
const onet = new RoadNetwork();
onet.addWay(20, [{ x: 0, y: -100 }, { x: 0, y: 100 }], 4, true);
assert.equal(isWrongWay(onet, 0, 0, 0, 10), false, '順方向は逆走でない');
assert.equal(isWrongWay(onet, 0, 0, Math.PI, 10), true, '逆向きは逆走');
assert.equal(isWrongWay(onet, 0, 0, 0, -10), true, '順向きでもバックで進めば逆走');
assert.equal(isWrongWay(onet, 0, 0, Math.PI, 0.5), false, '停止中は対象外');
assert.equal(isWrongWay(onet, 30, 0, Math.PI, 10), false, '道路の外は対象外');
onet.addWay(21, [{ x: -100, y: 0 }, { x: 100, y: 0 }], 4, false); // 交差する双方向の道路の上では逆走扱いにしない
assert.equal(isWrongWay(onet, 0, 0, Math.PI, 10), false);
// oneway=-1 は点の並びを反転して、通行方向を合わせる
const rev = wayInfoOf(30, { highway: 'residential', oneway: '-1' }, [{ x: 0, y: 0 }, { x: 0, y: 50 }]);
assert.ok(rev.oneway && rev.pts[0].y === 50 && rev.pts[1].y === 0, '反転して南向き通行になる');

// ---- 水面 ----
const wdir = new URL('../public/water/', import.meta.url);
const widx = JSON.parse(readFileSync(new URL('index.json', wdir), 'utf8')) as { packs: string[] };
const polyIds = new Set<number>(), lineIds = new Set<number>(); let kamo = 0;
for (const key of widx.packs) {
  const [px, py] = key.split('_').map(Number);
  const w = decodeWaterPack(gunzipSync(readFileSync(new URL(`${key}.bin.gz`, wdir))), px, py);
  w.polys.forEach((p) => { polyIds.add(p.id); if (p.xs.length < 3) throw new Error('頂点不足'); if (p.minX > p.maxX) throw new Error('bbox'); });
  w.lines.forEach((l) => { lineIds.add(l.id); if (l.pts.length < 2 || !(l.width > 0)) throw new Error('水路'); });
  // 京都市役所の周り1.5km以内に水面・水路がある(鴨川・高瀬川・堀川など)
  for (const l of w.lines) for (const q of l.pts) if (Math.hypot(q.x, q.y) < 1500) kamo++;
  for (const pl of w.polys) for (let i = 0; i < pl.xs.length; i++) if (Math.hypot(pl.xs[i], pl.ys[i]) < 1500) kamo++;
}
assert.equal(polyIds.size, 1530, `水面 ${polyIds.size}`); assert.equal(lineIds.size, 5360, `水路 ${lineIds.size}`);
assert.ok(kamo > 500, `市役所の周りの水面・水路の点 ${kamo}`);
console.log(`  water: 面${polyIds.size} 線${lineIds.size}, 市役所の周りの点 ${kamo}`);

console.log('OK: all logic tests passed');
