import { CONFIG as C } from "../lib/arena/config";
import * as E from "../lib/arena/engine";
import type { Attr, TeamId } from "../lib/arena/types";

export const T0 = 1_000_000;

/** 再現可能な乱数（mulberry32） */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function newArena(seed = 1): E.ArenaState {
  return E.createArena({ rng: seeded(seed) });
}

export function joinN(s: E.ArenaState, n: number, now = T0): E.Player[] {
  const out: E.Player[] = [];
  for (let i = 0; i < n; i += 1) {
    const r = E.join(s, undefined, now);
    if (!r.ok) throw new Error(r.error);
    out.push(s.players.get(r.token) as E.Player);
  }
  return out;
}

/** 先頭から playing まで進める。戻り値は開始時刻 */
export function startRound(s: E.ArenaState, now = T0): number {
  const t = now + C.lobbyDelayMs;
  E.tick(s, t);
  if (s.phase !== "playing") throw new Error("round did not start");
  return t;
}

/** A 側 1 人・B 側 1 人の対戦セットアップ */
export function duel(seed = 1): { s: E.ArenaState; a: E.Player; b: E.Player; now: number } {
  const s = newArena(seed);
  const ps = joinN(s, 2);
  const a = ps.find((p) => p.team === "A") as E.Player;
  const b = ps.find((p) => p.team === "B") as E.Player;
  if (!a || !b) throw new Error("teams not balanced");
  const now = startRound(s);
  return { s, a, b, now };
}

export function piece(s: E.ArenaState, p: E.Player, i: number): E.Piece {
  return s.pieces.get(p.pieceIds[i]) as E.Piece;
}

/** テスト用：駒を任意マスへ（occupancy も更新）。空きでなければ例外 */
export function teleport(s: E.ArenaState, p: E.Piece, x: number, y: number): void {
  const k = y * C.boardW + x;
  if (s.occupancy.has(k) && s.occupancy.get(k) !== p.id) throw new Error(`cell ${x},${y} occupied`);
  if (p.deadUntil === null) s.occupancy.delete(p.y * C.boardW + p.x);
  p.x = x;
  p.y = y;
  p.deadUntil = null;
  p.readyAt = 0;
  p.protectedUntil = 0;
  s.occupancy.set(k, p.id);
}

export function setAttr(p: E.Piece, a: Attr): void {
  p.attr = a;
}

export const TEAMS: TeamId[] = ["A", "B"];
