export type Side = "A" | "B";
export type Attr = "G" | "C" | "P";
export type PieceType = "K" | "R" | "N" | "P";
export type GameStatus = "waiting" | "playing" | "finished";
export type Difficulty = "easy" | "normal" | "hard";

export interface PublicPiece {
  id: string;
  side: Side;
  type: PieceType;
  x: number;
  y: number;
  dead: boolean;
  readyAt: number;
  deadUntil: number | null;
  attr: Attr | null;
}

export interface PublicEvent {
  id: number;
  at: number;
  kind: "combat" | "kinghit" | "respawn" | "win" | "timeout" | "move";
  text: string;
  side?: Side;
  x?: number;
  y?: number;
}

export interface PublicState {
  id: string;
  status: GameStatus;
  winner: Side | "draw" | null;
  endReason: string | null;
  startedAt: number | null;
  serverNow: number;
  you: Side | null;
  npc: boolean;
  npcDifficulty: Difficulty | null;
  players: { A: boolean; B: boolean };
  kingHits: Record<Side, Attr[]>;
  pieces: PublicPiece[];
  events: PublicEvent[];
  respawnDelay: number;
  boardSize: number;
}
