import type { TeamId } from "./types";

export function formationCell(
  team: TeamId, index: number, w: number, h: number, kingX = Math.floor(w / 2),
): [number, number] {
  let x: number;
  let row: number;
  if (index < w) {
    x = index;
    row = 2;
  } else if (index < w + 2) {
    x = index === w ? 1 : w - 2;
    row = 1;
  } else {
    const back = index - w - 2;
    x = back < kingX ? back : back + 1;
    return [x, team === "A" ? h - 1 : 0];
  }
  return team === "A" ? [x, h - 1 - row] : [w - 1 - x, row];
}
