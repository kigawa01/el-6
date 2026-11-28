// クライアントと共有する型（v0.2 / 1 人 1 駒）。サーバー内部型（Player / Piece）は engine.ts にある。

export type TeamId = "A" | "B"; // A = 緑 / B = 紫
export type Attr = "G" | "C" | "P";
/** 自動前進の向き。dx / dy はそれぞれ -1, 0, 1（両方 0 にはしない） */
export interface Dir {
  dx: number;
  dy: number;
}
export type Phase = "lobby" | "playing" | "result";
export type PlayerStatus = "active" | "waiting" | "left" | "away";
export type Scores = Record<TeamId, number>;

export interface PublicPiece {
  /** "A3" / "B11"（チーム + 枠番号） */
  id: string;
  /** 公開プレイヤー ID（"p3"）。認証トークンとは別物 */
  owner: string;
  team: TeamId;
  x: number;
  y: number;
  dead: boolean;
  readyAt: number;
  boostedUntil?: number;
  deadUntil: number | null;
  protectedUntil: number;
  /** 戦闘・王被弾で属性が公開済みか */
  revealed: boolean;
  /** 盤面に公開される手の属性 */
  attr: Attr | null;
  /** 自動前進の向き。null は未設定（出現直後） */
  dir: Dir | null;
}

export interface TeamKing {
  team: TeamId;
  x: number;
  y: number;
  /** 被弾済みの属性（両チームに常時公開） */
  hits: Attr[];
  readyAt?: number;
  boostedUntil?: number;
  dead: boolean;
}

export interface PlayerStats {
  kills: number;
  kingHits: number;
  kingKills: number;
  deaths: number;
  sacrifices: number;
}

export interface PlayerPublic {
  /** 公開プレイヤー ID（"p3"） */
  id: string;
  /** 表示名（未入力なら p3 など） */
  name: string;
  team: TeamId | null;
  /** チーム内の枠番号。枠なし（観戦待ち・退出・撤収）は null */
  slot: number | null;
  status: PlayerStatus;
  online: boolean;
  /** サーバーが動かす NPC か */
  npc: boolean;
  stats: PlayerStats;
  handReady?: boolean;
  confirmed?: boolean;
  royal?: boolean;
  bot?: boolean;
}

export interface PublicEvent {
  id: number;
  at: number;
  kind: "combat" | "kinghit" | "kingdown" | "round";
  /** 属性そのものは含めない */
  text: string;
  effect?: "boost" | "tie";
  team?: TeamId;
  x?: number;
  y?: number;
}

export interface RoundResult {
  winner: TeamId | "draw";
  /** king=王撃破 / score=得点 / hits=王被弾数 / alive=生存駒数 / draw=引き分け */
  reason: "king" | "score" | "hits" | "alive" | "draw";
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
  kings: Record<TeamId, TeamKing>;
  events: PublicEvent[];
  result: RoundResult | null;
  board: { w: number; h: number };
  respawnDelay: number;
}

export type Op =
  | { op: "move"; id: string; x: number; y: number; readyAt: number } // 保護も解除される
  | { op: "dir"; id: string; dir: Dir | null } // 自動前進の向き
  | { op: "dead"; id: string; until: number }
  // 追加または置換（復活・ラウンド開始・属性公開）。属性は公開済みでなければ含まない
  | { op: "spawn"; piece: PublicPiece }
  | { op: "remove"; id: string }
  | { op: "king"; king: TeamKing }
  | { op: "kinghit"; team: TeamId; attr: Attr; by: string; hits: Attr[] }
  | { op: "kingdown"; team: TeamId; by: string }
  | { op: "score"; scores: Scores }
  // result は result フェーズ入りで設定、ラウンド開始で null。
  // round が変わる playing の phase op で、クライアントは王の被弾・死亡をリセットする
  | { op: "phase"; phase: Phase; endsAt: number | null; round: number; result: RoundResult | null }
  | { op: "player"; player: PlayerPublic } // 追加または置換（stats / online / 枠）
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
