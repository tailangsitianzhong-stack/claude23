// 低ポリの車を glTF 2.0 (GLB) として生成する。拡張機能なし・PBR コアのみ（Maps 3D の要件）。
// 座標: Y-up / 車体の前方 = +Z / 単位 = メートル。 使い方: npm run make-car
// 新しい車種はここに定義を足して再生成するか、自作の .glb を public/cars/ に置いて src/cars.ts に登録する。
import { writeFileSync, mkdirSync } from 'node:fs';

const DEFS = {
  compact: { L: 4.2, W: 1.8, bh: 0.62, ch: 0.52, cl: 2.1, cz: -0.25, wr: 0.33, color: [0.85, 0.12, 0.1] },
  kei: { L: 3.4, W: 1.48, bh: 0.75, ch: 0.7, cl: 2.0, cz: -0.15, wr: 0.28, color: [1.0, 0.78, 0.1] },
  sports: { L: 4.4, W: 1.9, bh: 0.5, ch: 0.42, cl: 1.5, cz: -0.35, wr: 0.34, color: [0.08, 0.25, 0.85] },
  minivan: { L: 4.8, W: 1.8, bh: 0.8, ch: 0.85, cl: 3.2, cz: -0.45, wr: 0.34, color: [0.9, 0.9, 0.93] },
  bus: { L: 10.5, W: 2.5, bh: 2.1, ch: 0.95, cl: 10.0, cz: 0, wr: 0.5, color: [0.1, 0.55, 0.35], axles: [3.2, -3.0], glassW: 2.52 },
};

function boxesFor(d) {
  const y0 = d.wr * 0.7, top = y0 + d.bh;
  const gw = d.glassW ?? d.W - 0.1;
  const axles = d.axles ?? [d.L * 0.32, -d.L * 0.32];
  const b = [
    [0, y0 + d.bh / 2, 0, d.W, d.bh, d.L, 0],                        // 車体
    [0, top + d.ch / 2, d.cz, gw, d.ch, d.cl, 1],                    // キャビン(ガラス)
    [0, top + d.ch + 0.04, d.cz, gw - 0.1, 0.08, d.cl - 0.1, 0],     // ルーフ
    [-d.W * 0.3, y0 + d.bh * 0.7, d.L / 2 + 0.01, 0.4, 0.18, 0.05, 3],
    [d.W * 0.3, y0 + d.bh * 0.7, d.L / 2 + 0.01, 0.4, 0.18, 0.05, 3],
    [-d.W * 0.3, y0 + d.bh * 0.7, -d.L / 2 - 0.01, 0.4, 0.18, 0.05, 4],
    [d.W * 0.3, y0 + d.bh * 0.7, -d.L / 2 - 0.01, 0.4, 0.18, 0.05, 4],
  ];
  for (const z of axles) for (const sx of [-1, 1]) b.push([sx * (d.W / 2 - 0.08), d.wr, z, 0.25, d.wr * 2, d.wr * 2, 2]);
  return b;
}

const faces = [ // [法線, 4頂点(ccw)]
  [[1, 0, 0], [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]]],
  [[-1, 0, 0], [[-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, -1, -1]]],
  [[0, 1, 0], [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1]]],
  [[0, -1, 0], [[-1, -1, 1], [-1, -1, -1], [1, -1, -1], [1, -1, 1]]],
  [[0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]],
  [[0, 0, -1], [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]]],
];


function buildGlb(def) {
  const mats = [
    { name: 'body', color: [...def.color, 1], metal: 0.3, rough: 0.5 },
    { name: 'glass', color: [0.12, 0.16, 0.22, 1], metal: 0.5, rough: 0.2 },
    { name: 'tire', color: [0.05, 0.05, 0.05, 1], metal: 0.0, rough: 0.9 },
    { name: 'light', color: [1, 0.95, 0.7, 1], metal: 0.0, rough: 0.3 },
    { name: 'tail', color: [0.6, 0.0, 0.0, 1], metal: 0.0, rough: 0.4 },
  ];
  const boxes = boxesFor(def);
  const prims = mats.map(() => ({ pos: [], nor: [], idx: [] }));
  for (const [cx, cy, cz, w, h, l, m] of boxes) {
    const p = prims[m];
    for (const [n, vs] of faces) {
      const base = p.pos.length / 3;
      for (const v of vs) { p.pos.push(cx + v[0] * w / 2, cy + v[1] * h / 2, cz + v[2] * l / 2); p.nor.push(...n); }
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
return Buffer.concat([head, jh, jb, bh, bin]);
}

mkdirSync(new URL('../public/cars/', import.meta.url), { recursive: true });
for (const [id, def] of Object.entries(DEFS)) {
  const glb = buildGlb(def);
  writeFileSync(new URL(`../public/cars/${id}.glb`, import.meta.url), glb);
  console.log(`wrote public/cars/${id}.glb`, glb.length, 'bytes');
}
