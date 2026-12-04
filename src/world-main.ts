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
  const car = new Vehicle(carById(params.get('car') ?? localStorage.getItem('car')));
  const input = new Input();
  const sound = new EngineSound();
  (window as any).__world = { world, car, roads, camera };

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
  let camHeading = 0, pitch = 0, roll = 0, ready = false;
  let flashMsg = '', flashUntil = 0;
  const flash = (m: string) => { flashMsg = m; flashUntil = performance.now() + 1800; };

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
    while (!world.hasChunkAt(car.x, car.y) && performance.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 100));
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
  const reset = () => snapToRoad(400);
  const cycleView = () => { viewIdx = (viewIdx + 1) % VIEWS.length; store('wview', viewIdx); flash(`視点: ${VIEWS[viewIdx].name}`); };
  const toggleSound = () => flash(sound.toggleMute() ? '音: OFF' : '音: ON');
  $('btnReset').addEventListener('click', reset);
  $('btnView').addEventListener('click', cycleView);
  $('btnSound').addEventListener('click', toggleSound);
  input.onKey = (code) => { if (code === 'KeyR') reset(); else if (code === 'KeyC') cycleView(); else if (code === 'KeyM') toggleSound(); };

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
      car.update(dt, input.read(), roads.network, Math.sin(g.pitch));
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
        camera.position.set(tx(car.x - f.x * view.back), car.z + view.up, tz(car.y - f.y * view.back));
        const gy = world.heightAt(car.x - f.x * view.back, car.y - f.y * view.back) + 1;
        if (camera.position.y < gy) camera.position.y = gy;
        tmp.set(tx(car.x), car.z + view.look, tz(car.y));
        camera.up.set(0, 1, 0);
        camera.lookAt(tmp);
      }
      cockpit.hidden = !view.cockpit;
      if (view.cockpit) wheel.style.transform = `rotate(${(car.steerAngle / car.spec.maxSteer) * 220}deg)`;
      world.update(car.x, car.y, camera.position);
    }
    renderer.render(world.scene, camera);

    hudTimer += dt;
    if (hudTimer > 0.12) {
      hudTimer = 0;
      kmh.textContent = String(Math.round(Math.abs(car.speed) * 3.6));
      gearEl.textContent = car.gear; gearEl.className = car.gear === 'R' ? 'r' : '';
      status.textContent = performance.now() < flashUntil ? flashMsg
        : roads.lastError ? `⚠ ${roads.lastError}` : roads.pending > 0 ? '道路データ読み込み中…' : car.onRoad ? '' : '道路から離れています (Rで戻る)';
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  await startAt(SPOTS[Number(spotSel.value)] ?? SPOTS[0]);
}

main().catch((e) => { console.error(e); showOverlay(`エラー: ${e instanceof Error ? e.message : e}`); });
