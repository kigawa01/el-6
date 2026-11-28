/**
 * 盤の 1 マスを「端末ピクセルで整数」になるように選ぶ。
 *
 * マス幅が半端だと、グリッドの境界が半ピクセルに落ちてアンチエイリアスでにじむ。
 * CSS px で整数でも、devicePixelRatio が 1.25 などの端数倍率だと端末ピクセルでは
 * 半端になるため、端末ピクセル基準で探す。
 *
 * @param availCss 盤に使える幅（CSS px）
 * @param cols 横のマス数
 * @param maxCell 1 マスの上限（CSS px）
 * @param dpr window.devicePixelRatio
 */
export function fitCell(
  availCss: number,
  cols: number,
  maxCell: number,
  dpr: number,
): { cell: number; board: number } {
  const byAvail = Math.floor(availCss / cols);
  const max = Math.max(1, Math.min(maxCell, byAvail));
  const scale = dpr > 0 ? dpr : 1;
  // 最大から数マス下まで探せば、1.25 / 1.5 / 1.333... などの主要な倍率は見つかる
  for (let cell = max; cell >= Math.max(1, max - 8); cell -= 1) {
    const dev = cell * scale;
    if (Math.abs(dev - Math.round(dev)) < 0.01) {
      return { cell, board: cell * cols };
    }
  }
  return { cell: max, board: max * cols };
}
