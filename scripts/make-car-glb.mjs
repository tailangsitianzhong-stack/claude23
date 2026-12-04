// 低ポリの車を glTF 2.0 (GLB) として生成する。拡張機能なし・PBR コアのみ（Maps 3D の要件）。
// 座標: Y-up / 車体の前方 = +Z / 右 = -X / 単位 = メートル
import { writeFileSync } from 'node:fs';

const mats = [
  { name: 'body', color: [0.85, 0.12, 0.1, 1], metal: 0.3, rough: 0.5 },
  { name: 'glass', color: [0.12, 0.16, 0.22, 1], metal: 0.5, rough: 0.2 },
  { name: 'tire', color: [0.05, 0.05, 0.05, 1], metal: 0.0, rough: 0.9 },
  { name: 'light', color: [1, 0.95, 0.7, 1], metal: 0.0, rough: 0.3 },
  { name: 'tail', color: [0.6, 0.0, 0.0, 1], metal: 0.0, rough: 0.4 },
];
// [中心x,y,z, 幅x,高さy,長さz, 材質]
const boxes = [
  [0, 0.55, 0, 1.8, 0.6, 4.2, 0],        // 車体
  [0, 1.1, -0.2, 1.6, 0.55, 2.2, 1],     // キャビン(ガラス)
  [0, 1.42, -0.2, 1.5, 0.08, 2.0, 0],    // ルーフ
  [-0.78, 0.33, 1.35, 0.25, 0.66, 0.66, 2],
  [0.78, 0.33, 1.35, 0.25, 0.66, 0.66, 2],
  [-0.78, 0.33, -1.35, 0.25, 0.66, 0.66, 2],
  [0.78, 0.33, -1.35, 0.25, 0.66, 0.66, 2],
  [-0.6, 0.62, 2.11, 0.4, 0.18, 0.05, 3], // ヘッドライト
  [0.6, 0.62, 2.11, 0.4, 0.18, 0.05, 3],
  [-0.6, 0.62, -2.11, 0.4, 0.18, 0.05, 4], // テールランプ
  [0.6, 0.62, -2.11, 0.4, 0.18, 0.05, 4],
];

const faces = [ // [法線, 4頂点(ccw)]
  [[1, 0, 0], [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]]],
  [[-1, 0, 0], [[-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, -1, -1]]],
  [[0, 1, 0], [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1]]],
  [[0, -1, 0], [[-1, -1, 1], [-1, -1, -1], [1, -1, -1], [1, -1, 1]]],
  [[0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]],
  [[0, 0, -1], [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]]],
];

const prims = mats.map(() => ({ pos: [], nor: [], idx: [] }));
for (const [cx, cy, cz, w, h, l, m] of boxes) {
  const p = prims[m];
  for (const [n, vs] of faces) {
    const base = p.pos.length / 3;
    for (const v of vs) {
      p.pos.push(cx + v[0] * w / 2, cy + v[1] * h / 2, cz + v[2] * l / 2);
      p.nor.push(...n);
    }
    p.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

const chunks = [];
const bufferViews = [];
const accessors = [];
let offset = 0;
const pad4 = (b) => (b.length % 4 === 0 ? b : Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]));
function addView(buf, target) {
  const b = pad4(buf);
  bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: buf.length, target });
  chunks.push(b);
  offset += b.length;
  return bufferViews.length - 1;
}
const primitives = [];
prims.forEach((p, i) => {
  const pos = new Float32Array(p.pos), nor = new Float32Array(p.nor), idx = new Uint16Array(p.idx);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < pos.length; k += 3) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], pos[k + a]); max[a] = Math.max(max[a], pos[k + a]); }
  const vp = addView(Buffer.from(pos.buffer), 34962);
  const vn = addView(Buffer.from(nor.buffer), 34962);
  const vi = addView(Buffer.from(idx.buffer), 34963);
  accessors.push({ bufferView: vp, componentType: 5126, count: pos.length / 3, type: 'VEC3', min, max });
  accessors.push({ bufferView: vn, componentType: 5126, count: nor.length / 3, type: 'VEC3' });
  accessors.push({ bufferView: vi, componentType: 5123, count: idx.length, type: 'SCALAR' });
  const a = accessors.length - 3;
  primitives.push({ attributes: { POSITION: a, NORMAL: a + 1 }, indices: a + 2, material: i });
});

const json = {
  asset: { version: '2.0', generator: 'kyoto-drive make-car-glb' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0, name: 'car' }],
  meshes: [{ primitives }],
  materials: mats.map((m) => ({ name: m.name, pbrMetallicRoughness: { baseColorFactor: m.color, metallicFactor: m.metal, roughnessFactor: m.rough } })),
  accessors, bufferViews,
  buffers: [{ byteLength: offset }],
};
let jb = Buffer.from(JSON.stringify(json));
while (jb.length % 4) jb = Buffer.concat([jb, Buffer.from(' ')]);
const bin = Buffer.concat(chunks);
const total = 12 + 8 + jb.length + 8 + bin.length;
const head = Buffer.alloc(12); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(total, 8);
const jh = Buffer.alloc(8); jh.writeUInt32LE(jb.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
const bh = Buffer.alloc(8); bh.writeUInt32LE(bin.length, 0); bh.writeUInt32LE(0x004e4942, 4);
writeFileSync(new URL('../public/car.glb', import.meta.url), Buffer.concat([head, jh, jb, bh, bin]));
console.log('wrote public/car.glb', total, 'bytes');
