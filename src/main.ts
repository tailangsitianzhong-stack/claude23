import { toLatLng, toLocal, wrapAngle } from './geo.ts';
import { RoadLoader } from './roads.ts';
import { Vehicle } from './vehicle.ts';
import { Input } from './input.ts';
import { GroundElevation } from './elevation.ts';
import { EngineSound } from './audio.ts';
import { CARS, carById, type CarSpec } from './cars.ts';
import { SPOTS, type Spot } from './spots.ts';

// ---- 視点 ----
interface View { name: string; cockpit?: boolean; range: number; tilt: number; fov: number }
const VIEWS: View[] = [
  { name: '運転席', cockpit: true, range: 2, tilt: 88, fov: 66 },
  { name: '三人称・近', range: 18, tilt: 76, fov: 45 },
  { name: '三人称・遠', range: 60, tilt: 64, fov: 40 },
  { name: '俯瞰', range: 260, tilt: 35, fov: 35 },
];
// Model3DElement の向き補正候補: [tilt, roll, headingオフセット]。実機で車が正しく立って前を向く組を「車の向き調整」で選ぶ
const ORIENTS: [number, number, number][] = [
  [270, 90, 0], [270, 90, 90], [270, 90, 180], [270, 90, 270],
  [0, 0, 0], [0, 0, 90], [0, 0, 180], [0, 0, 270],
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const deg = (r: number) => (r * 180) / Math.PI;
const rad = (d: number) => (d * Math.PI) / 180;
const params = new URLSearchParams(location.search);

const overlay = $('overlay');
const overlayMsg = $('overlayMsg');
function showOverlay(msg: string) { overlayMsg.textContent = msg; overlay.classList.add('show'); }
function hideOverlay() { overlay.classList.remove('show'); }

// ---- Google Maps の読み込み（1ページ読み込み = 3D地図1ロード課金。再読み込みを避けるのが節約のコツ） ----
function loadGoogleMaps(key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    (window as any).gm_authFailure = () => reject(new Error('APIキーが無効、またはこのURLが許可されていません（リファラ制限・Maps JavaScript APIの有効化を確認）'));
    (window as any).__gmapsReady = () => resolve();
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&loading=async&callback=__gmapsReady`;
    s.async = true;
    s.onerror = () => reject(new Error('Google Maps を読み込めませんでした（ネットワークを確認）'));
    document.head.append(s);
  });
}

async function main() {
  const key = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined) || params.get('key') || localStorage.getItem('gmaps_key') || '';
  if (!key) {
    overlayMsg.textContent = 'はじめにAPIキーが必要です。';
    const form = $('keyForm') as HTMLFormElement;
    form.hidden = false;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      localStorage.setItem('gmaps_key', ($('keyInput') as HTMLInputElement).value.trim());
      location.replace(location.pathname); // keyがURLに残らないようクエリを消して再読込
    });
    return;
  }
  if (params.get('key')) { localStorage.setItem('gmaps_key', key); history.replaceState(null, '', location.pathname); }

  showOverlay('3Dマップを読み込み中…');
  await loadGoogleMaps(key);
  const lib = (await google.maps.importLibrary('maps3d')) as any;

  // ---- ゲーム状態 ----
  const roads = new RoadLoader();
  const car = new Vehicle(carById(params.get('car') ?? localStorage.getItem('car')));
  const input = new Input();
  const ground = new GroundElevation();
  const sound = new EngineSound();
  let groundSmooth = ground.value;
  let viewIdx = Number(localStorage.getItem('view2') ?? 0) % VIEWS.length; // 既定は運転席
  let orientIdx = Number(params.get('o') ?? localStorage.getItem('orient') ?? 0) % ORIENTS.length;
  let altAdj = Number(localStorage.getItem('altAdj') ?? 0); // 視点の高さ補正(m): 地面に埋まる/浮く時に調整
  let camHeading = 0;
  let ready = false;

  // ---- メニュー ----
  const spotSel = $('spotSelect') as HTMLSelectElement;
  SPOTS.forEach((s, i) => spotSel.add(new Option(s.name, String(i))));
  spotSel.value = localStorage.getItem('spot') ?? '1';
  const carSel = $('carSelect') as HTMLSelectElement;
  CARS.forEach((c) => carSel.add(new Option(`${c.name} — ${c.desc}`, c.id)));
  carSel.value = car.spec.id;
  $('btnMenu').addEventListener('click', () => $('menu').classList.toggle('open'));

  // ---- 3Dマップ ----
  const first = SPOTS[Number(spotSel.value)] ?? SPOTS[0];
  const map = new lib.Map3DElement({
    mode: 'HYBRID',
    center: { lat: first.lat, lng: first.lng, altitude: ground.value },
    range: VIEWS[viewIdx].range, tilt: VIEWS[viewIdx].tilt, heading: first.heading, fov: VIEWS[viewIdx].fov,
    maxTilt: 90, minAltitude: 0, // 地面すれすれの運転席カメラを許可
    defaultUIHidden: true,
  });
  $('map').append(map);

  // 車モデル（運転席視点では非表示。車種変更時は作り直す）
  let model: any = null;
  function buildModel(spec: CarSpec) {
    model?.remove();
    const o = ORIENTS[orientIdx];
    model = new lib.Model3DElement({
      src: new URL(`${import.meta.env.BASE_URL}${spec.model}`, location.href).href,
      position: { lat: first.lat, lng: first.lng, altitude: 0 },
      orientation: { heading: 0, tilt: o[0], roll: o[1] },
      scale: spec.modelScale,
      altitudeMode: 'CLAMP_TO_GROUND', // 高さは地図側が地面に吸着してくれる
    });
  }
  buildModel(car.spec);

  // ---- スタート / リセット ----
  async function startAt(spot: Spot) {
    ready = false;
    showOverlay(`${spot.name} の道路データを読み込み中…`);
    const p = toLocal(spot.lat, spot.lng);
    car.place(p.x, p.y, rad(spot.heading));
    camHeading = car.heading;
    await Promise.race([roads.ensureAround(spot.lat, spot.lng), new Promise((r) => setTimeout(r, 25000))]);
    snapToRoad(300, spot.heading);
    hideOverlay();
    ready = true;
  }

  function snapToRoad(radius: number, preferHeadingDeg?: number) {
    const hit = roads.network.nearest(car.x, car.y, radius);
    if (!hit) return;
    // 道路の向き(順/逆)のうち、希望の向きに近い方を採用
    const want = preferHeadingDeg !== undefined ? rad(preferHeadingDeg) : car.heading;
    const a = Math.abs(wrapAngle(hit.dir - want)), b = Math.abs(wrapAngle(hit.dir + Math.PI - want));
    car.place(hit.x, hit.y, a <= b ? hit.dir : wrapAngle(hit.dir + Math.PI));
    camHeading = car.heading;
  }

  const store = (k: string, v: string | number) => localStorage.setItem(k, String(v));
  spotSel.addEventListener('change', () => { store('spot', spotSel.value); spotSel.blur(); void startAt(SPOTS[Number(spotSel.value)]); });
  carSel.addEventListener('change', () => { const s = carById(carSel.value); store('car', s.id); car.setSpec(s); buildModel(s); carSel.blur(); });
  const reset = () => snapToRoad(400);
  const cycleView = () => { viewIdx = (viewIdx + 1) % VIEWS.length; store('view2', viewIdx); flash(`視点: ${VIEWS[viewIdx].name}`); };
  const labelOrient = () => { $('btnOrient').textContent = `車の向き調整 ${orientIdx + 1}/${ORIENTS.length}`; };
  const cycleOrient = () => { orientIdx = (orientIdx + 1) % ORIENTS.length; store('orient', orientIdx); labelOrient(); };
  const adjAlt = (d: number) => { altAdj = Math.max(-15, Math.min(30, altAdj + d)); store('altAdj', altAdj); flash(`視点の高さ補正 ${altAdj >= 0 ? '+' : ''}${altAdj.toFixed(1)}m`); };
  const toggleSound = () => { const m = sound.toggleMute(); flash(m ? '音: OFF' : '音: ON'); };
  $('btnReset').addEventListener('click', reset);
  $('btnView').addEventListener('click', cycleView);
  $('btnOrient').addEventListener('click', cycleOrient);
  $('btnSound').addEventListener('click', toggleSound);
  $('btnUp').addEventListener('click', () => adjAlt(0.5));
  $('btnDown').addEventListener('click', () => adjAlt(-0.5));
  input.onKey = (code) => {
    if (code === 'KeyR') reset(); else if (code === 'KeyC') cycleView(); else if (code === 'KeyM') toggleSound();
    else if (code === 'BracketRight') adjAlt(0.5); else if (code === 'BracketLeft') adjAlt(-0.5);
  };
  labelOrient();

  const kmh = $('kmh'), gearEl = $('gear'), status = $('status'), cockpit = $('cockpit'), wheel = $('wheel');
  let flashMsg = '', flashUntil = 0;
  function flash(msg: string) { flashMsg = msg; flashUntil = performance.now() + 1800; }

  // ---- メインループ ----
  let last = performance.now(), roadTimer = 0, hudTimer = 0;
  function frame(now: number) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const view = VIEWS[viewIdx];

    if (ready) {
      const ctl = input.read();
      car.update(dt, ctl, roads.network);
      sound.update(car.spec, car.rpm, car.gasPedal);

      // 道路データの先読み（現在地と進行方向の先）
      roadTimer += dt;
      const ll = toLatLng(car.x, car.y);
      if (roadTimer > 0.4) {
        roadTimer = 0;
        void roads.ensureAround(ll.lat, ll.lng);
        const ahead = toLatLng(car.x + Math.sin(car.heading) * 250, car.y + Math.cos(car.heading) * 250);
        void roads.ensureAround(ahead.lat, ahead.lng);
      }
      ground.poll(ll.lat, ll.lng, car.x, car.y);
      groundSmooth += (ground.value - groundSmooth) * Math.min(1, 4 * dt);

      // 車モデル: 運転席視点では非表示
      if (view.cockpit) { if (model.isConnected) model.remove(); } else if (!model.isConnected) map.append(model);
      if (!view.cockpit) {
        const o = ORIENTS[orientIdx];
        model.position = { lat: ll.lat, lng: ll.lng, altitude: 0 };
        model.orientation = { heading: (deg(car.heading) + o[2] + 360) % 360, tilt: o[0], roll: o[1] };
      }

      // カメラ
      const follow = view.cockpit ? 25 : 3;
      camHeading += wrapAngle(car.heading - camHeading) * Math.min(1, follow * dt);
      const sinH = Math.sin(camHeading), cosH = Math.cos(camHeading);
      let tilt = view.tilt, cx: number, cy: number, alt: number;
      if (view.cockpit) {
        // 運転席(右ハンドル)の目の位置。加減速で前後に傾く
        const e = car.spec.eye;
        const ex = car.x + Math.sin(car.heading) * e.forward + Math.cos(car.heading) * e.right;
        const ey = car.y + Math.cos(car.heading) * e.forward - Math.sin(car.heading) * e.right;
        tilt = view.tilt + Math.max(-2.5, Math.min(2.5, car.accel * 0.25));
        const eyeAlt = groundSmooth + e.height + altAdj;
        // カメラ位置 = center から視線の逆方向へ range。中心を視線方向に range だけ進めて逆算する
        const t = rad(tilt);
        cx = ex + sinH * view.range * Math.sin(t);
        cy = ey + cosH * view.range * Math.sin(t);
        alt = eyeAlt - view.range * Math.cos(t);
      } else {
        const lead = Math.max(0, car.speed) * 0.2;
        cx = car.x + Math.sin(car.heading) * lead; cy = car.y + Math.cos(car.heading) * lead;
        alt = groundSmooth + 1.5 + altAdj;
      }
      const c = toLatLng(cx, cy);
      map.center = { lat: c.lat, lng: c.lng, altitude: alt };
      map.heading = (deg(camHeading) + 360) % 360;
      map.tilt = tilt;
      map.range = view.range;
      map.fov = view.cockpit ? view.fov + Math.min(12, Math.abs(car.speed) * 0.35) : view.fov; // 速いほど視野が広がる
      cockpit.hidden = !view.cockpit;
      if (view.cockpit) wheel.style.transform = `rotate(${(car.steerAngle / car.spec.maxSteer) * 220}deg)`;
    }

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
  await startAt(first);
}

main().catch((e) => {
  console.error(e);
  showOverlay(`エラー: ${e instanceof Error ? e.message : e}`);
});
