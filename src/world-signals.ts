import * as THREE from 'three';
import type { Terrain } from './terrain.ts';
import type { RoadNetwork } from './roads.ts';
import { SignalSystem, type Light } from './signals.ts';

const MAX_HEADS = 1200;
const COLORS: Record<Light, [THREE.Color, THREE.Color, THREE.Color]> = { // [赤, 黄, 緑] の点灯色
  red: [new THREE.Color(0xff3320), new THREE.Color(0x2a2200), new THREE.Color(0x002a12)],
  yellow: [new THREE.Color(0x330a05), new THREE.Color(0xffc400), new THREE.Color(0x002a12)],
  green: [new THREE.Color(0x330a05), new THREE.Color(0x2a2200), new THREE.Color(0x22ee77)],
};

interface Head { signal: number; group: number }

/** 信号機（支柱・灯器・3つのランプ）。車の周りの信号だけをインスタンス描画し、灯色を毎フレーム更新する */
export class SignalLayer {
  private pole: THREE.InstancedMesh; private body: THREE.InstancedMesh; private lamps: THREE.InstancedMesh[];
  private heads: Head[] = [];
  private lastCenter = { x: NaN, y: NaN };
  private lastLights: string[] = [];
  private dummy = new THREE.Object3D();
  radius = 450;
  count = 0;
  private scene: THREE.Scene; private terrain: Terrain; private system: SignalSystem; private net: RoadNetwork;

  constructor(scene: THREE.Scene, terrain: Terrain, system: SignalSystem, net: RoadNetwork) {
    this.scene = scene; this.terrain = terrain; this.system = system; this.net = net;
    this.pole = new THREE.InstancedMesh(new THREE.BoxGeometry(0.2, 5.4, 0.2), new THREE.MeshLambertMaterial({ color: 0x8a8d90 }), MAX_HEADS);
    this.body = new THREE.InstancedMesh(new THREE.BoxGeometry(1.35, 0.5, 0.4), new THREE.MeshLambertMaterial({ color: 0x1c1f22 }), MAX_HEADS);
    const lampGeo = new THREE.BoxGeometry(0.34, 0.34, 0.08), lampMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    this.lamps = [0, 1, 2].map(() => { const m = new THREE.InstancedMesh(lampGeo, lampMat, MAX_HEADS); m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_HEADS * 3), 3); return m; });
    for (const m of [this.pole, this.body, ...this.lamps]) { m.count = 0; m.frustumCulled = false; scene.add(m); }
  }

  /** 車が一定以上動いたら、周りの信号の灯器を作り直す */
  update(x: number, y: number, tSec: number): void {
    if (!(Math.hypot(x - this.lastCenter.x, y - this.lastCenter.y) < 60)) this.rebuild(x, y);
    // 灯色が変わった灯器だけ更新
    let dirty = false;
    for (let i = 0; i < this.heads.length; i++) {
      const h = this.heads[i], s = this.system.signals[h.signal];
      const L = this.system.light(s, h.group, tSec);
      if (this.lastLights[i] === L) continue;
      this.lastLights[i] = L; dirty = true;
      const c = COLORS[L];
      this.lamps[0].setColorAt(i, c[0]); this.lamps[1].setColorAt(i, c[1]); this.lamps[2].setColorAt(i, c[2]);
    }
    if (dirty) for (const l of this.lamps) l.instanceColor!.needsUpdate = true;
  }

  private rebuild(x: number, y: number): void {
    this.lastCenter = { x, y };
    this.heads = []; this.lastLights = [];
    const d = this.dummy, m = new THREE.Matrix4();
    let n = 0;
    const near: number[] = [];
    this.system.signals.forEach((s, i) => { if (Math.hypot(s.x - x, s.y - y) <= this.radius) near.push(i); });
    near.sort((a, b) => Math.hypot(this.system.signals[a].x - x, this.system.signals[a].y - y) - Math.hypot(this.system.signals[b].x - x, this.system.signals[b].y - y));
    for (const si of near) {
      const s = this.system.signals[si], axes = this.system.resolveAxes(s, this.net);
      if (!axes) continue;
      axes.forEach((ang, group) => {
        for (const sign of [1, -1]) {
          if (n >= MAX_HEADS) return;
          // 進行方向 d の車に向けた灯器: 交差点の先(8m)・道路の左端寄り(4m)に立てる
          const dx = Math.sin(ang) * sign, dy = Math.cos(ang) * sign;
          const px = s.x + dx * 8 - dy * 4, py = s.y + dy * 8 + dx * 4;
          const gz = this.terrain.heightAt(px, py);
          const face = Math.atan2(-dx, dy); // 灯器の正面(ローカル+Z)を運転手側(-d)へ向ける
          d.rotation.set(0, face, 0);
          d.position.set(px, gz + 2.7, -py); d.updateMatrix(); this.pole.setMatrixAt(n, d.matrix);
          d.position.set(px, gz + 5.4, -py); d.updateMatrix(); this.body.setMatrixAt(n, d.matrix);
          // ランプ: 運転手から見て 左=緑 / 中=黄 / 右=赤（右が +X）
          [0.42, 0, -0.42].forEach((lx, k) => {
            m.makeRotationY(face).setPosition(px + Math.cos(face) * lx + Math.sin(face) * 0.22, gz + 5.4, -py - Math.sin(face) * lx + Math.cos(face) * 0.22);
            this.lamps[k].setMatrixAt(n, m);
          });
          this.heads.push({ signal: si, group });
          n++;
        }
      });
    }
    for (const mesh of [this.pole, this.body, ...this.lamps]) { mesh.count = n; mesh.instanceMatrix.needsUpdate = true; }
    this.count = n;
  }
}
