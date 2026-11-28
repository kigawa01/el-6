// クライアントと共有する型。サーバー内部型（Player / Piece）は engine.ts にある。

export type TeamId = "A" | "B"; // A = 青（下側）/ B = 赤（上側）
export type Attr = "G" | "C" | "P";
export type PieceType = "K" | "R" | "N" | "P";
export type Phase = "lobby" | "playing" | "result";
export type PlayerStatus = "active" | "waiting" | "left" | "away";
export type Scores = Record<TeamId, number>;

export interface PublicPiece {
  id: string;
  /** 公開プレイヤー ID（"p3"）。認証トークンとは別物 */
  owner: string;
  team: TeamId;
  type: PieceType;
  x: number;
  y: number;
  dead: boolean;
  readyAt: number;
  deadUntil: number | null;
  protectedUntil: number;
  /** 自分の駒だけ。それ以外は常に null */
  attr: Attr | null;
}

export interface PlayerStats {
  kills: number;
  kingHits: number;
  kingKills: number;
  deaths: number;
}

export interface PlayerPublic {
  /** 公開プレイヤー ID（"p3"） */
  id: string;
  team: TeamId | null;
  /** チーム内の枠番号。枠なし（観戦待ち・退出・休止）は null */
  slot: number | null;
  status: PlayerStatus;
  online: boolean;
  idle: boolean;
  kingHits: Attr[];
  kingDownUntil: number | null;
  stats: PlayerStats;
}

export interface PublicEvent {
  id: number;
  at: number;
  kind: "combat" | "kinghit" | "kingdown" | "kingreturn" | "round";
  /** 属性そのものは含めない */
  text: string;
  team?: TeamId;
  x?: number;
  y?: number;
}

export interface RoundResult {
  winner: TeamId | "draw";
  /** 個人 MVP（公開プレイヤー ID）。誰も得点していなければ null */
  mvp: string | null;
}

export interface Snapshot {
  serverNow: number;
  phase: Phase;
  phaseEndsAt: number | null;
  round: number;
  /** 自分の公開プレイヤー ID。観戦者・未参加は null */
  you: string | null;
  scores: Scores;
  players: PlayerPublic[];
  pieces: PublicPiece[];
  events: PublicEvent[];
  result: RoundResult | null;
  board: { w: number; h: number };
  respawnDelay: number;
}

export type Op =
  | { op: "move"; id: string; x: number; y: number; readyAt: number } // 保護も解除される
  | { op: "dead"; id: string; until: number }
  | { op: "spawn"; piece: PublicPiece } // 追加または置換（復活・王復帰・ラウンド開始）
  | { op: "remove"; id: string }
  | { op: "kinghit"; player: string; attr: Attr; attacker: string } // 演出用。状態は player op が正
  | { op: "phase"; phase: Phase; endsAt: number | null; round: number }
  | { op: "player"; player: PlayerPublic } // 追加または置換
  | { op: "playerGone"; id: string }
  | { op: "attr"; id: string; attr: Attr }; // 所有者にだけ送る

export interface Patch {
  type: "patch";
  seq: number;
  serverNow: number;
  ops: Op[];
  events: PublicEvent[];
  scores: Scores;
  phase: Phase;
}

export type ServerMessage =
  | { type: "snapshot"; seq: number; state: Snapshot }
  | Patch;
