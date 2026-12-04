export interface Spot { name: string; lat: number; lng: number; heading: number }
// 京都市内のスタート地点（heading は北=0の時計回り・度）
export const SPOTS: Spot[] = [
  { name: '京都駅', lat: 34.98587, lng: 135.75880, heading: 0 },
  { name: '京都市役所', lat: 35.01159, lng: 135.76810, heading: 0 },
  { name: '京都御所', lat: 35.02543, lng: 135.76210, heading: 90 },
  { name: '二条城', lat: 35.01420, lng: 135.74810, heading: 90 },
  { name: '祇園・八坂神社', lat: 35.00368, lng: 135.77860, heading: 270 },
  { name: '清水寺', lat: 34.99487, lng: 135.78505, heading: 0 },
  { name: '銀閣寺', lat: 35.02701, lng: 135.79826, heading: 180 },
  { name: '金閣寺', lat: 35.03940, lng: 135.72920, heading: 90 },
  { name: '嵐山・渡月橋', lat: 35.01289, lng: 135.67770, heading: 90 },
  { name: '伏見稲荷大社', lat: 34.96713, lng: 135.77270, heading: 0 },
];
