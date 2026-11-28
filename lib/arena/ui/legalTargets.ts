import type { PieceType, PublicPiece, Snapshot, TeamId } from "../types";

// サーバー config.ts の既定値（射程）。node:test から拡張子なし import を避けるためここに置き、constants.ts から再公開する。
export const RANGE: Record<PieceType, number> = { R: 6, N: 2, P: 1 };

/** alive 駒の占有マップ（y * w + x → piece）。王は pieces に含まれない */
export function buildOccupancy(snap: Snapshot): Map<number, PublicPiece> {
  const occ = new Map<number, PublicPiece>();
  const w = snap.board.w;
  for (const p of snap.pieces) {
    if (!p.dead) occ.set(p.y * w + p.x, p);
  }
  return occ;
}

/**
 * 駒の移動可能マス（8 方向直線・射程・遮蔽・盤外・味方不可）。
 * 自軍の王セルは不可、敵軍の王セルは「犠牲」として含める（その先へは進めない）。
 * 最終判定はサーバー。ここは UI のハイライト用。
 */
export function legalTargets(
  snap: Snapshot,
  piece: PublicPiece,
  occ: Map<number, PublicPiece> = buildOccupancy(snap),
): Array<[number, number]> {
  const { w, h } = snap.board;
  const range = RANGE[piece.type];
  const kingAt = (x: number, y: number): TeamId | null => {
    for (const t of ["A", "B"] as const) {
      const k = snap.kings?.[t];
      if (k && k.x === x && k.y === y) return t;
    }
    return null;
  };
  const out: Array<[number, number]> = [];
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      for (let step = 1; step <= range; step += 1) {
        const tx = piece.x + dx * step;
        const ty = piece.y + dy * step;
        if (tx < 0 || tx >= w || ty < 0 || ty >= h) break;
        const kt = kingAt(tx, ty);
        if (kt) {
          // 自軍の王は進入不可・遮蔽。敵王は犠牲として進入でき、その先へは進めない
          if (kt !== piece.team) out.push([tx, ty]);
          break;
        }
        const target = occ.get(ty * w + tx);
        if (target) {
          // 敵駒には進入（攻撃）できるが、その先へは進めない
          if (target.team !== piece.team) out.push([tx, ty]);
          break;
        }
        out.push([tx, ty]);
      }
    }
  }
  return out;
}
