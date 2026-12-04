import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { toLatLng, toLocal, wrapAngle } from './geo.ts';
import { RoadLoader } from './roads.ts';
import { Vehicle } from './vehicle.ts';
import { Input } from './input.ts';
import { EngineSound } from './audio.ts';
import { CARS, carById, type CarSpec } from './cars.ts';
import { SPOTS, type Spot } from './spots.ts';
import { World, tx, tz } from './world.ts';
import { BuildingLayer } from './world-buildings.ts';
import { WaterLayer } from './world-water.ts';
import { PlateauTexLayer } from './world-plateau-tex.ts';
import { SignalLayer } from './world-signals.ts';
import { SignalSystem, isWrongWay } from './signals.ts';

interface View { name: string; cockpit?: boolean; back: number; up: number; look: number; fov: number }
const VIEWS: View[] = [
  { name: '運転席', cockpit: true, back: 0, up: 0, look: 0, fov: 72 },
  { name: '三人称・近', back: 8, up: 3, look: 1.2, fov: 62 },
  { name: '三人称・遠', back: 20, up: 8, look: 1.2, fov: 55 },
  { name: '俯瞰', back: 4, up: 110, look: 0, fov: 50 },
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const overlay = $('overlay'), overlayMsg = $('overlayMsg');
const showOverlay = (m: string) => { overlayMsg.textContent = m; overlay.classList.add('show'); };
const hideOverlay = () => overlay.classList.remove('show');
const store = (k: string, v: string | number) => localStorage.setItem(k, String(v));
const params = new URLSearchParams(location.search);

async function main() {
  const canvas = $('gl') as HTMLCanvasElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  const camera = new THREE.PerspectiveCamera(72, 1, 0.1, 12000);
  camera.rotation.order = 'YXZ';
  const resize = () => { renderer.setSize(window.innerWidth, window.innerHeight, false); camera.aspect = window.innerWidth / window.innerHeight; camera.updateProjectionMatrix(); };
  window.addEventListener('resize', resize); resize();

  const coarse = matchMedia('(pointer: coarse)').matches;
  const roads = new RoadLoader();
  const world = new World(roads, { ring: coarse ? 2 : 3 });
  world.setPhoto(params.has('photo') ? params.get('photo') === '1' : localStorage.getItem('photo') !== '0'); // 航空写真(既定ON)
  const buildings = new BuildingLayer(world.scene, world.terrain, coarse ? 550 : 900);
  buildings.setAnisotropy(renderer.capabilities.getMaxAnisotropy());
  // 実写テクスチャ(PLATEAU)。重いので既定は OFF（PC 向け）
  const texLayer = new PlateauTexLayer(world.scene, {
    baseOf: (id) => buildings.baseOf(id),
    heightAt: (x, y) => world.heightAt(x, y),
    ready: (x0, y0, x1, y1) => buildings.meshReady(x0, y0, x1, y1),
    hide: (ids) => buildings.hide(ids),
    unhide: (ids) => buildings.unhide(ids),
  }, renderer.capabilities.getMaxAnisotropy());
  if (renderer.capabilities.maxTextureSize < 4096) texLayer.texSize = 2048;
  texLayer.setEnabled(params.has('tex') ? params.get('tex') === '1' : localStorage.getItem('plateauTex') === '1');
  const water = new WaterLayer(world.scene, world.terrain, coarse ? 1 : 1);
  const signalSys = new SignalSystem();
  roads.onSignals = (pts) => signalSys.add(pts);
  const signalLayer = new SignalLayer(world.scene, world.terrain, signalSys, roads.network);
  const car = new Vehicle(carById(params.get('car') ?? localStorage.getItem('car')));
  // 自由走行(既定): 道路の外も走れて、建物が壁になる。OFFにすると道路の幅からはみ出さない
  let freeDrive = localStorage.getItem('freeDrive') !== '0';
  car.roadClamp = !freeDrive;
  const input = new Input();
  const sound = new EngineSound();
  (window as any).__world = { world, car, roads, camera, buildings, water, signalSys, signalLayer, texLayer, renderer };

  // ---- 車モデル(three.js版: glTFの前方=+Z) ----
  const loader = new GLTFLoader();
  const modelCache = new Map<string, THREE.Object3D>();
  const carObj = new THREE.Group();
  world.scene.add(carObj);
  async function setCarModel(spec: CarSpec) {
    carObj.clear();
    let m = modelCache.get(spec.id);
    if (!m) { m = (await loader.loadAsync(`${import.meta.env.BASE_URL}${spec.model}`)).scene; modelCache.set(spec.id, m); }
    carObj.add(m.clone());
  }
  void setCarModel(car.spec);

  // ---- メニュー ----
  const spotSel = $('spotSelect') as HTMLSelectElement;
  SPOTS.forEach((s, i) => spotSel.add(new Option(s.name, String(i))));
  spotSel.value = localStorage.getItem('spot') ?? '1';
  const carSel = $('carSelect') as HTMLSelectElement;
  CARS.forEach((c) => carSel.add(new Option(`${c.name} — ${c.desc}`, c.id)));
  carSel.value = car.spec.id;
  $('btnMenu').addEventListener('click', () => $('menu').classList.toggle('open'));

  let viewIdx = Number(localStorage.getItem('wview') ?? 0) % VIEWS.length;
  let camHeading = 0, pitch = 0, roll = 0, ready = false, shake = 0, camDist = VIEWS[viewIdx].back;
  let flashMsg = '', flashUntil = 0;
  const flash = (m: string, ms = 1800) => { flashMsg = m; flashUntil = performance.now() + ms; };
  // 交通違反: 回数を数え、警告を出す
  let violations = 0, wrongT = 0, wrongFlag = false, waterCool = 0;
  const violation = (msg: string) => { violations++; $('violN').textContent = String(violations); $('viol').hidden = false; flash(msg, 3500); sound.warn(); };

  // 車の4隅の路面高さ → 高さ・ピッチ・ロール
  const fwdOf = (h: number) => ({ x: Math.sin(h), y: Math.cos(h) });
  function sampleGround() {
    const wb = car.spec.wheelbase, half = 0.85, f = fwdOf(car.heading), r = { x: Math.cos(car.heading), y: -Math.sin(car.heading) };
    const z0 = car.z;
    const at = (a: number, b: number) => world.groundAt(car.x + f.x * a + r.x * b, car.y + f.y * a + r.y * b, z0);
    const zf = at(wb / 2, 0), zb = at(-wb / 2, 0), zR = at(0, half), zL = at(0, -half), zc = at(0, 0);
    return { zc, pitch: Math.atan2(zf - zb, wb), roll: Math.atan2(zL - zR, half * 2) };
  }

  async function startAt(spot: Spot) {
    ready = false;
    showOverlay(`${spot.name} の地形と道路を読み込み中…`);
    const p = toLocal(spot.lat, spot.lng);
    car.place(p.x, p.y, (spot.heading * Math.PI) / 180);
    car.z = 0;
    await Promise.race([Promise.all([roads.ensureAround(spot.lat, spot.lng), world.terrain.ensureRect(p.x - 300, p.y - 300, p.x + 300, p.y + 300)]), new Promise((r) => setTimeout(r, 30000))]);
    snapToRoad(300, spot.heading);
    car.z = world.heightAt(car.x, car.y);
    // 地形チャンクが用意できるまで待つ
    const t0 = performance.now();
    while ((!world.hasChunkAt(car.x, car.y) || !buildings.readyAt(car.x, car.y) || !water.ready(car.x, car.y)) && performance.now() - t0 < 15000) {
      buildings.update(car.x, car.y); water.update(car.x, car.y);
      await new Promise((r) => setTimeout(r, 100));
    }
    car.collide(buildings.collider); car.collide(water.collider); // 道路データと建物・水面が重なっている場所でも外から始める
    violations = 0; $('violN').textContent = '0'; wrongT = 0; wrongFlag = false;
    hideOverlay();
    ready = true;
  }
  function snapToRoad(radius: number, preferHeadingDeg?: number) {
    const hit = roads.network.nearest(car.x, car.y, radius);
    if (!hit) return;
    const want = preferHeadingDeg !== undefined ? (preferHeadingDeg * Math.PI) / 180 : car.heading;
    const a = Math.abs(wrapAngle(hit.dir - want)), b = Math.abs(wrapAngle(hit.dir + Math.PI - want));
    const z = car.z;
    car.place(hit.x, hit.y, a <= b ? hit.dir : wrapAngle(hit.dir + Math.PI));
    car.z = z; camHeading = car.heading;
  }

  spotSel.addEventListener('change', () => { store('spot', spotSel.value); spotSel.blur(); void startAt(SPOTS[Number(spotSel.value)]); });
  carSel.addEventListener('change', () => { const s = carById(carSel.value); store('car', s.id); car.setSpec(s); void setCarModel(s); carSel.blur(); });
  const reset = () => { snapToRoad(400); car.collide(buildings.collider); };
  const cycleView = () => { viewIdx = (viewIdx + 1) % VIEWS.length; camDist = VIEWS[viewIdx].back; store('wview', viewIdx); flash(`視点: ${VIEWS[viewIdx].name}`); };
  const toggleSound = () => flash(sound.toggleMute() ? '音: OFF' : '音: ON');
  const labelFree = () => { $('btnFree').textContent = freeDrive ? '道路の外: 走れる (F)' : '道路の外: 走れない (F)'; };
  const toggleFree = () => { freeDrive = !freeDrive; car.roadClamp = !freeDrive; store('freeDrive', freeDrive ? '1' : '0'); labelFree(); flash(freeDrive ? '自由走行: 建物が壁になります' : '道路からはみ出さないモード'); };
  labelFree();
  const labelTex = () => { $('btnTex').textContent = texLayer.enabled ? '実写テクスチャ: ON (T)' : '実写テクスチャ: OFF (T)'; };
  const toggleTex = () => {
    texLayer.setEnabled(!texLayer.enabled); store('plateauTex', texLayer.enabled ? '1' : '0'); labelTex();
    flash(texLayer.enabled ? (coarse ? '実写テクスチャ: ON（スマホでは重い場合があります）' : '実写テクスチャ: ON（近くの建物から順に読み込み）') : '実写テクスチャ: OFF');
  };
  labelTex();
  const labelPhoto = () => { $('btnPhoto').textContent = world.photo ? '航空写真: ON (P)' : '航空写真: OFF (P)'; };
  const togglePhoto = () => { world.setPhoto(!world.photo); store('photo', world.photo ? '1' : '0'); labelPhoto(); flash(world.photo ? '航空写真: ON（地面と路面が実際の写真になります）' : '航空写真: OFF'); };
  labelPhoto();
  $('btnPhoto').addEventListener('click', togglePhoto);
  $('btnTex').addEventListener('click', toggleTex);
  $('btnFree').addEventListener('click', toggleFree);
  $('btnReset').addEventListener('click', reset);
  $('btnView').addEventListener('click', cycleView);
  $('btnSound').addEventListener('click', toggleSound);
  input.onKey = (code) => { if (code === 'KeyR') reset(); else if (code === 'KeyC') cycleView(); else if (code === 'KeyM') toggleSound(); else if (code === 'KeyF') toggleFree(); else if (code === 'KeyT') toggleTex(); else if (code === 'KeyP') togglePhoto(); };

  const kmh = $('kmh'), gearEl = $('gear'), status = $('status'), cockpit = $('cockpit'), wheel = $('wheel');
  const tmp = new THREE.Vector3();
  let last = performance.now(), roadTimer = 0, hudTimer = 0;

  function frame(now: number) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const view = VIEWS[viewIdx];

    if (ready) {
      // 物理: 勾配で加減速
      const g = sampleGround();
      // すり抜け防止: 1回の移動が0.4m以下になるよう細かく分けて計算し、毎回建物から押し出す
      const ctl = input.read();
      const steps = Math.min(8, Math.max(1, Math.ceil((Math.abs(car.speed) * dt) / 0.4)));
      let impact = 0;
      for (let i = 0; i < steps; i++) {
        car.update(dt / steps, ctl, roads.network, Math.sin(g.pitch));
        impact = Math.max(impact, car.collide(buildings.collider));
        // 川・池は道路の上(橋・浅瀬)と、橋の上では通れる。それ以外は壁
        if (!car.onRoad && car.z < world.heightAt(car.x, car.y) + 1.5 && car.collide(water.collider) > 0.5 && waterCool <= 0) { flash('川・池には入れません'); waterCool = 2; }
      }
      waterCool -= dt;
      if (impact > 1.2) {
        sound.crash(impact);
        shake = Math.max(shake, Math.min(1, impact / 10));
        if (impact > 6) flash('ガシャン！');
      }
      shake *= Math.exp(-5 * dt);
      // 交通ルール: 赤信号の停止線超え・一方通行の逆走
      const tSec = now / 1000;
      const rl = signalSys.checkRedLight(roads.network, car.x, car.y, car.heading, car.speed, tSec);
      if (rl) violation('信号無視！ 赤信号で停止線を越えました');
      if (isWrongWay(roads.network, car.x, car.y, car.heading, car.speed)) wrongT += dt; else { wrongT = 0; wrongFlag = false; }
      if (wrongT > 1.5 && !wrongFlag) { wrongFlag = true; violation('逆走！ 一方通行の逆向きです'); }
      signalLayer.update(car.x, car.y, tSec);
      const g2 = sampleGround();
      const dz = g2.zc - car.z;
      car.z = Math.abs(dz) > 2.5 ? g2.zc : car.z + dz * Math.min(1, 18 * dt); // 橋の乗り降りなど大きな段差は即座に追従
      pitch += (g2.pitch - pitch) * Math.min(1, 8 * dt);
      roll += (g2.roll - roll) * Math.min(1, 8 * dt);
      sound.update(car.spec, car.rpm, car.gasPedal);

      roadTimer += dt;
      if (roadTimer > 0.4) {
        roadTimer = 0;
        const ll = toLatLng(car.x, car.y), ahead = toLatLng(car.x + Math.sin(car.heading) * 250, car.y + Math.cos(car.heading) * 250);
        void roads.ensureAround(ll.lat, ll.lng); void roads.ensureAround(ahead.lat, ahead.lng);
      }

      // 車モデル
      carObj.visible = !view.cockpit;
      carObj.position.set(tx(car.x), car.z, tz(car.y));
      carObj.rotation.order = 'YXZ';
      carObj.rotation.set(-pitch, Math.PI - car.heading, roll);

      // カメラ
      camHeading += wrapAngle(car.heading - camHeading) * Math.min(1, (view.cockpit ? 30 : 3.5) * dt);
      camera.fov = view.cockpit ? view.fov + Math.min(10, Math.abs(car.speed) * 0.3) : view.fov;
      camera.updateProjectionMatrix();
      if (view.cockpit) {
        const e = car.spec.eye;
        const ex = car.x + Math.sin(car.heading) * e.forward + Math.cos(car.heading) * e.right;
        const ey = car.y + Math.cos(car.heading) * e.forward - Math.sin(car.heading) * e.right;
        camera.position.set(tx(ex), car.z + e.height, tz(ey));
        const brake = Math.max(-0.04, Math.min(0.04, -car.accel * 0.004)); // 加速で仰ぎ、減速で前のめり
        camera.rotation.set(pitch * 0.9 - brake, -car.heading, -roll * 0.6);
      } else {
        const f = fwdOf(camHeading);
        // 車とカメラの間に建物があれば、建物の手前までカメラを寄せる（建物より高い位置なら寄せない）
        let allowed = view.back;
        for (let d = 1.5; d <= view.back; d += 0.75) {
          const k = buildings.collider.contact(car.x - f.x * d, car.y - f.y * d, 0.5);
          if (k && (k.height ?? 99) + 0.5 > (view.up * d) / view.back) { allowed = Math.max(1.5, d - 0.75); break; }
        }
        camDist = allowed < camDist ? allowed : camDist + (allowed - camDist) * Math.min(1, 3 * dt);
        const cd = camDist, cu = (view.up * cd) / view.back;
        camera.position.set(tx(car.x - f.x * cd), car.z + cu, tz(car.y - f.y * cd));
        const gy = world.heightAt(car.x - f.x * cd, car.y - f.y * cd) + 1;
        if (camera.position.y < gy) camera.position.y = gy;
        tmp.set(tx(car.x), car.z + view.look, tz(car.y));
        camera.up.set(0, 1, 0);
        camera.lookAt(tmp);
      }
      if (shake > 0.01) {
        const j = () => (Math.random() * 2 - 1) * shake;
        camera.position.x += j() * 0.12; camera.position.y += j() * 0.12; camera.position.z += j() * 0.12;
        camera.rotation.z += j() * 0.03;
      }
      cockpit.hidden = !view.cockpit;
      if (view.cockpit) wheel.style.transform = `rotate(${(car.steerAngle / car.spec.maxSteer) * 220}deg)`;
      world.update(car.x, car.y, camera.position);
      buildings.update(car.x, car.y);
      texLayer.update(car.x, car.y);
      water.update(car.x, car.y);
    }
    renderer.render(world.scene, camera);

    hudTimer += dt;
    if (hudTimer > 0.12) {
      hudTimer = 0;
      kmh.textContent = String(Math.round(Math.abs(car.speed) * 3.6));
      gearEl.textContent = car.gear; gearEl.className = car.gear === 'R' ? 'r' : '';
      status.textContent = performance.now() < flashUntil ? flashMsg
        : roads.lastError ? `⚠ ${roads.lastError}` : roads.pending > 0 ? '道路データ読み込み中…' : car.onRoad || freeDrive ? '' : '道路から離れています (Rで戻る)';
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  await startAt(SPOTS[Number(spotSel.value)] ?? SPOTS[0]);
}

main().catch((e) => { console.error(e); showOverlay(`エラー: ${e instanceof Error ? e.message : e}`); });
