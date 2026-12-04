import { toLatLng, toLocal, wrapAngle } from './geo.ts';
import { RoadLoader } from './roads.ts';
import { Vehicle } from './vehicle.ts';
import { Input } from './input.ts';
import { GroundElevation } from './elevation.ts';
import { SPOTS, type Spot } from './spots.ts';

// ---- 調整用定数 ----
const CAR_SCALE = 1.6; // 見やすさのため実寸より少し大きく
const VIEWS = [
  { name: '近', range: 55, tilt: 74 },
  { name: '中', range: 130, tilt: 62 },
  { name: '俯瞰', range: 320, tilt: 35 },
];
// Model3DElement の向き補正候補: [tilt, roll, headingオフセット]。実機で車が正しく立って前を向く組を「車の向き調整」で選ぶ
const ORIENTS: [number, number, number][] = [
  [270, 90, 0], [270, 90, 90], [270, 90, 180], [270, 90, 270],
  [0, 0, 0], [0, 0, 90], [0, 0, 180], [0, 0, 270],
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const deg = (r: number) => (r * 180) / Math.PI;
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
  const car = new Vehicle();
  const input = new Input();
  const ground = new GroundElevation();
  let groundSmooth = ground.value;
  let viewIdx = Number(localStorage.getItem('view') ?? 0) % VIEWS.length;
  let orientIdx = Number(params.get('o') ?? localStorage.getItem('orient') ?? 0) % ORIENTS.length;
  let camHeading = 0;
  let ready = false;

  const spotSel = $('spotSelect') as HTMLSelectElement;
  SPOTS.forEach((s, i) => spotSel.add(new Option(s.name, String(i))));
  spotSel.value = localStorage.getItem('spot') ?? '1';

  // ---- 3Dマップ ----
  const first = SPOTS[Number(spotSel.value)] ?? SPOTS[0];
  const map = new lib.Map3DElement({
    mode: 'HYBRID',
    center: { lat: first.lat, lng: first.lng, altitude: ground.value },
    range: VIEWS[viewIdx].range,
    tilt: VIEWS[viewIdx].tilt,
    heading: first.heading,
    defaultUIHidden: true,
  });
  $('map').append(map);

  const o0 = ORIENTS[orientIdx];
  const model = new lib.Model3DElement({
    src: new URL(`${import.meta.env.BASE_URL}car.glb`, location.href).href,
    position: { lat: first.lat, lng: first.lng, altitude: 0 },
    orientation: { heading: 0, tilt: o0[0], roll: o0[1] },
    scale: CAR_SCALE,
    altitudeMode: 'CLAMP_TO_GROUND',
  });
  map.append(model);

  // ---- スタート / リセット ----
  async function startAt(spot: Spot) {
    ready = false;
    showOverlay(`${spot.name} の道路データを読み込み中…`);
    const p = toLocal(spot.lat, spot.lng);
    car.place(p.x, p.y, (spot.heading * Math.PI) / 180);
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
    const want = preferHeadingDeg !== undefined ? (preferHeadingDeg * Math.PI) / 180 : car.heading;
    const a = Math.abs(wrapAngle(hit.dir - want)), b = Math.abs(wrapAngle(hit.dir + Math.PI - want));
    car.place(hit.x, hit.y, a <= b ? hit.dir : wrapAngle(hit.dir + Math.PI));
    camHeading = car.heading;
  }

  spotSel.addEventListener('change', () => { localStorage.setItem('spot', spotSel.value); spotSel.blur(); void startAt(SPOTS[Number(spotSel.value)]); });
  const reset = () => snapToRoad(400);
  const cycleView = () => { viewIdx = (viewIdx + 1) % VIEWS.length; localStorage.setItem('view', String(viewIdx)); };
  const cycleOrient = () => { orientIdx = (orientIdx + 1) % ORIENTS.length; localStorage.setItem('orient', String(orientIdx)); $('btnOrient').textContent = `車の向き調整 ${orientIdx + 1}/${ORIENTS.length}`; };
  $('btnReset').addEventListener('click', reset);
  $('btnView').addEventListener('click', cycleView);
  $('btnOrient').addEventListener('click', cycleOrient);
  input.onKey = (code) => { if (code === 'KeyR') reset(); else if (code === 'KeyC') cycleView(); };
  $('btnOrient').textContent = `車の向き調整 ${orientIdx + 1}/${ORIENTS.length}`;

  // ---- メインループ ----
  const kmh = $('kmh'), status = $('status');
  let last = performance.now(), roadTimer = 0, hudTimer = 0;
  function frame(now: number) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;

    if (ready) {
      car.update(dt, input.read(), roads.network);

      roadTimer += dt;
      const ll = toLatLng(car.x, car.y);
      if (roadTimer > 0.5) { roadTimer = 0; void roads.ensureAround(ll.lat, ll.lng); }
      ground.poll(ll.lat, ll.lng, car.x, car.y);
      groundSmooth += (ground.value - groundSmooth) * Math.min(1, 3 * dt);

      // 車モデル（高さは CLAMP_TO_GROUND で地面に吸着）
      const o = ORIENTS[orientIdx];
      model.position = { lat: ll.lat, lng: ll.lng, altitude: 0 };
      model.orientation = { heading: (deg(car.heading) + o[2] + 360) % 360, tilt: o[0], roll: o[1] };

      // 追従カメラ
      camHeading += wrapAngle(car.heading - camHeading) * Math.min(1, 3 * dt);
      const lead = Math.max(0, car.speed) * 0.25;
      const c = toLatLng(car.x + Math.sin(car.heading) * lead, car.y + Math.cos(car.heading) * lead);
      const v = VIEWS[viewIdx];
      map.center = { lat: c.lat, lng: c.lng, altitude: groundSmooth + 1.5 };
      map.heading = (deg(camHeading) + 360) % 360;
      map.tilt = v.tilt;
      map.range = v.range;
    }

    hudTimer += dt;
    if (hudTimer > 0.15) {
      hudTimer = 0;
      kmh.textContent = String(Math.round(Math.abs(car.speed) * 3.6));
      status.textContent = roads.lastError ? `⚠ ${roads.lastError}` : roads.pending > 0 ? '道路データ読み込み中…' : car.onRoad ? '' : '道路から離れています (Rで戻る)';
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  await startAt(first);
}

main().catch((e) => {
  console.error(e);
  localStorage.removeItem('gmaps_key_ok');
  showOverlay(`エラー: ${e instanceof Error ? e.message : e}`);
});
