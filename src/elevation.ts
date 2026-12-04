// 国土地理院の標高API（無料・Google課金なし）。京都市内は5m/1mメッシュで十分な精度。
// 失敗した場合は直前値を使い続ける。
export class GroundElevation {
  value = 55; // 京都盆地の目安(m)
  private lastX = NaN; private lastY = NaN;
  private busy = false;

  /** 一定距離動いたら標高を更新(最大1リクエスト同時) */
  poll(lat: number, lng: number, x: number, y: number): void {
    if (this.busy) return;
    if (Number.isFinite(this.lastX) && Math.hypot(x - this.lastX, y - this.lastY) < 25) return;
    this.busy = true; this.lastX = x; this.lastY = y;
    fetch(`https://cyberjapandata2.gsi.go.jp/general/dem/scripts/getelevation.php?lon=${lng}&lat=${lat}&outtype=JSON`, { signal: AbortSignal.timeout(8000) })
      .then((r) => r.json())
      .then((j: { elevation: number | string }) => { if (typeof j.elevation === 'number') this.value = j.elevation; })
      .catch(() => {})
      .finally(() => { this.busy = false; });
  }
}
