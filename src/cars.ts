// 車種の定義。新しい車を足すには:
//   1) public/cars/ に glTF(.glb) を置く（拡張機能なしのPBRコアのみ。Y-up・前方=+Z・単位m）
//   2) 下の CARS に1件追加する  → 画面の「車種」メニューに自動で出る
export interface CarSpec {
  id: string;
  name: string;
  desc: string;
  model: string;          // public/ 以下のパス
  modelScale: number;     // 三人称で見る時の拡大率（1=実寸）
  length: number; width: number; // 車体の寸法 m（建物との当たり判定に使う）
  maxSpeed: number;       // 前進の最高速 m/s
  maxReverse: number;     // 後退の最高速 m/s
  accel: number;          // 加速力 m/s²（アクセル全開・低速時）
  brake: number;          // ブレーキ力 m/s²
  wheelbase: number;      // ホイールベース m（大きいほど回頭が緩い）
  maxSteer: number;       // 最大舵角 rad
  steerFalloff: number;   // 速度で舵角が減る度合い（大きいほど高速でも切れる）
  steerRate: number;      // ハンドルの追従速度
  eye: { height: number; forward: number; right: number }; // 運転席視点(地面から/車体中心から前/右)
  engine: { idle: number; peak: number; type: OscillatorType; gears: number }; // エンジン音(Hz)
}

export const CARS: CarSpec[] = [
  {
    id: 'compact', name: 'コンパクト', desc: '扱いやすい標準車', model: 'cars/compact.glb', modelScale: 1, length: 4.2, width: 1.8,
    maxSpeed: 33, maxReverse: 5, accel: 5.2, brake: 9.5, wheelbase: 2.6, maxSteer: 0.6, steerFalloff: 8, steerRate: 9,
    eye: { height: 1.2, forward: 0.2, right: 0.35 }, engine: { idle: 38, peak: 150, type: 'sawtooth', gears: 5 },
  },
  {
    id: 'kei', name: '軽自動車', desc: '小さくて細い路地向き', model: 'cars/kei.glb', modelScale: 1, length: 3.4, width: 1.48,
    maxSpeed: 28, maxReverse: 4.5, accel: 4.0, brake: 8.5, wheelbase: 2.4, maxSteer: 0.68, steerFalloff: 7, steerRate: 10,
    eye: { height: 1.3, forward: 0.1, right: 0.32 }, engine: { idle: 46, peak: 190, type: 'square', gears: 4 },
  },
  {
    id: 'sports', name: 'スポーツ', desc: '速い・低い・よく曲がる', model: 'cars/sports.glb', modelScale: 1, length: 4.4, width: 1.9,
    maxSpeed: 44, maxReverse: 5, accel: 8.5, brake: 13, wheelbase: 2.5, maxSteer: 0.52, steerFalloff: 12, steerRate: 12,
    eye: { height: 1.0, forward: 0.1, right: 0.35 }, engine: { idle: 34, peak: 210, type: 'sawtooth', gears: 6 },
  },
  {
    id: 'minivan', name: 'ミニバン', desc: '背が高く見晴らし良好', model: 'cars/minivan.glb', modelScale: 1, length: 4.8, width: 1.8,
    maxSpeed: 33, maxReverse: 5, accel: 4.4, brake: 8.5, wheelbase: 2.9, maxSteer: 0.55, steerFalloff: 8, steerRate: 8,
    eye: { height: 1.5, forward: 0.7, right: 0.4 }, engine: { idle: 32, peak: 120, type: 'sawtooth', gears: 5 },
  },
  {
    id: 'bus', name: '市バス', desc: '大きくて重い。曲がるのは大変', model: 'cars/bus.glb', modelScale: 1, length: 10.5, width: 2.5,
    maxSpeed: 24, maxReverse: 3.5, accel: 2.4, brake: 7, wheelbase: 5.6, maxSteer: 0.5, steerFalloff: 6, steerRate: 5,
    eye: { height: 2.4, forward: 4.2, right: 0.6 }, engine: { idle: 26, peak: 90, type: 'sawtooth', gears: 5 },
  },
];

export const carById = (id: string | null | undefined): CarSpec => CARS.find((c) => c.id === id) ?? CARS[0];
