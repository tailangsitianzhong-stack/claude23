import type { CarSpec } from './cars.ts';

/** Web Audio で作るエンジン音。ブラウザの仕様でユーザー操作後に開始される */
export class EngineSound {
  private ctx: AudioContext | null = null;
  private o1!: OscillatorNode; private o2!: OscillatorNode; private lp!: BiquadFilterNode; private gain!: GainNode;
  muted = localStorage.getItem('mute') === '1';

  constructor() {
    const unlock = () => { this.start(); };
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
  }

  private start(): void {
    if (this.ctx) return;
    const Ctor = window.AudioContext ?? (window as any).webkitAudioContext;
    if (!Ctor) return;
    this.ctx = new Ctor() as AudioContext;
    this.o1 = this.ctx.createOscillator(); this.o2 = this.ctx.createOscillator();
    this.lp = this.ctx.createBiquadFilter(); this.lp.type = 'lowpass';
    this.gain = this.ctx.createGain(); this.gain.gain.value = 0;
    this.o1.connect(this.lp); this.o2.connect(this.lp); this.lp.connect(this.gain); this.gain.connect(this.ctx.destination);
    this.o1.start(); this.o2.start();
  }

  toggleMute(): boolean {
    this.muted = !this.muted; localStorage.setItem('mute', this.muted ? '1' : '0'); return this.muted;
  }

  update(spec: CarSpec, rpm: number, gas: number): void {
    if (!this.ctx) return;
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    const t = this.ctx.currentTime;
    const f = spec.engine.idle + (spec.engine.peak - spec.engine.idle) * rpm;
    this.o1.type = spec.engine.type; this.o2.type = 'square';
    this.o1.frequency.setTargetAtTime(f, t, 0.05);
    this.o2.frequency.setTargetAtTime(f * 0.5, t, 0.05);
    this.lp.frequency.setTargetAtTime(350 + 1800 * rpm * (0.4 + 0.6 * gas), t, 0.08);
    this.gain.gain.setTargetAtTime(this.muted ? 0 : 0.035 + 0.06 * gas + 0.02 * rpm, t, 0.08);
  }
}
