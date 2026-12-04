import type { Controls } from './vehicle.ts';

/** キーボード・タッチボタン・ゲームパッドを1つの Controls にまとめる */
export class Input {
  private keys = new Set<string>();
  private touch = new Set<string>();
  onKey: ((code: string) => void) | null = null;

  constructor() {
    window.addEventListener('keydown', (e) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault();
      if (!e.repeat) this.onKey?.(e.code);
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => { this.keys.clear(); this.touch.clear(); });

    document.querySelectorAll<HTMLElement>('[data-btn]').forEach((el) => {
      const name = el.dataset.btn!;
      const down = (e: PointerEvent) => { e.preventDefault(); el.setPointerCapture(e.pointerId); this.touch.add(name); el.classList.add('on'); };
      const up = (e: PointerEvent) => { e.preventDefault(); this.touch.delete(name); el.classList.remove('on'); };
      el.addEventListener('pointerdown', down);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
      el.addEventListener('contextmenu', (e) => e.preventDefault());
    });
  }

  read(): Controls {
    const k = (...codes: string[]) => codes.some((c) => this.keys.has(c));
    let throttle = k('ArrowUp', 'KeyW') || this.touch.has('gas') ? 1 : 0;
    let brake = k('ArrowDown', 'KeyS') || this.touch.has('brake') ? 1 : 0;
    let steer = (k('ArrowRight', 'KeyD') || this.touch.has('right') ? 1 : 0) - (k('ArrowLeft', 'KeyA') || this.touch.has('left') ? 1 : 0);
    const pad = navigator.getGamepads?.().find((p) => p && p.connected);
    if (pad) {
      const ax = Math.abs(pad.axes[0]) > 0.12 ? pad.axes[0] : 0;
      if (ax) steer = ax;
      throttle = Math.max(throttle, pad.buttons[7]?.value ?? 0, pad.buttons[0]?.pressed ? 1 : 0);
      brake = Math.max(brake, pad.buttons[6]?.value ?? 0, pad.buttons[1]?.pressed ? 1 : 0);
    }
    return { throttle, brake, steer, handbrake: k('Space') || this.touch.has('hand') };
  }
}
