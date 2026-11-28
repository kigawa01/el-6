import type { Attr, PieceType, TeamId } from "../types";

// 設計書 §2〜§3 / サーバー config.ts の既定値。UI 用の複製（サーバーを変えたらここも合わせる）。
export { RANGE } from "./legalTargets";
export const COOLDOWN_MS: Record<PieceType, number> = {
  R: 2400,
  N: 1600,
  P: 1100,
};
/** 1 チームの枠数と枠の左端 x（枠 i は x = SLOT_X0 + i） */
export const SLOTS_PER_TEAM = 15;
export const SLOT_X0 = 3;
export const TYPE_DESC: Record<PieceType, string> = {
  P: "射程1・速い",
  N: "射程2・機動力",
  R: "射程6・直線のみ",
};
/** 硬直（被弾・敗北後に動けない時間）の下限判定用。勝ち 2000ms / あいこ 1500ms */
export const STUN_MS = 1500;

export const TYPE_LABEL: Record<PieceType, string> = {
  R: "飛",
  N: "走",
  P: "歩",
};
export const TYPE_ORDER: PieceType[] = ["P", "N", "R"];
export const TYPE_NAME: Record<PieceType, string> = { P: "歩（射程1）", N: "走（射程2）", R: "飛（射程6）" };
/** 王（駒ではなくチームに 1 つ） */
export const KING_LABEL = "王";
export const ATTR_LABEL: Record<Attr, string> = { G: "グー", C: "チョキ", P: "パー" };
export const ATTR_SHORT: Record<Attr, string> = { G: "グ", C: "チ", P: "パ" };
export const ATTR_ORDER: Attr[] = ["G", "C", "P"];
export const TEAM_LABEL: Record<TeamId, string> = { A: "青", B: "赤" };
export const TEAM_COLOR: Record<TeamId, string> = { A: "#4f86ff", B: "#ff5f7e" };
export const TEAM_DARK: Record<TeamId, string> = { A: "#27407d", B: "#7d2f3f" };
export const REASON_LABEL = {
  king: "王を撃破",
  score: "得点差",
  hits: "王の被弾数",
  alive: "生存駒数",
  draw: "同点",
} as const;

/** 自チームの枠マス（復活待ちの点滅表示用） */
export function slotCell(team: TeamId, slot: number, boardH: number): [number, number] {
  return [SLOT_X0 + slot, team === "A" ? boardH - 2 : 1];
}

export function fmtClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
