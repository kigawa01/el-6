import { randomUUID } from "node:crypto";
import type {
  Attr,
  PublicEvent,
  PublicPiece,
  PublicState,
  Side,
} from "./types";

export const BOARD = 8;
export const RESPAWN_DELAY = 15_000;
export const MATCH_MS = 5 * 60_000;

const SPAWN_STAGGER = 1_000;
const MOVE_CD = 3_000;
const TIE_FREEZE = 5_000;
const BOOST_DURATION = 10_000;
const BOOSTED_MOVE_CD = 1_500;

interface Piece {
  id: string;
  side: Side;
  attr: Attr | null;
  x: number;
  y: number;
  readyAt: number;
  frozenUntil?: number;
  boostedUntil?: number;
  deadUntil: number | null;
}

interface Game {
  id: string;
  createdAt: number;
  startedAt: number | null;
  status: "waiting" | "playing" | "finished";
  winner: Side | "draw" | null;
  endReason: string | null;
  players: { A: string | null; B: string | null };
  pieces: Piece[];
  kingHits: Record<Side, Attr[]>;
  events: PublicEvent[];
  eventSeq: number;
}

type Store = Map<string, Game>;
const globalStore = globalThis as unknown as { __jankenStore?: Store };
const store: Store = (globalStore.__jankenStore ??= new Map());

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function makeCode(): string {
  let s = "";
  for (let i = 0; i < 4; i += 1) {
    s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  }
  return s;
}

const A_LAYOUT: Array<[number, number]> = [
  [1, 7],
  [2, 7],
  [3, 7],
  [4, 7],
  [5, 7],
  [6, 7],
  [0, 6],
  [1, 6],
  [2, 6],
];

const KING_INDEX = 2;

const RESPAWN: Record<Side, Array<[number, number]>> = {
  A: [
    [0, 7],
    [7, 7],
  ],
  B: [
    [0, 0],
    [7, 0],
  ],
};

function shuffledAttrs(): Attr[] {
  const a: Attr[] = ["G", "G", "G", "C", "C", "C", "P", "P"];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function buildPieces(side: Side): Piece[] {
  const attrs = shuffledAttrs();
  let ai = 0;
  return A_LAYOUT.map(([x, y], i) => ({
    id: `${side}${i}`,
    side,
    attr: i === KING_INDEX ? null : attrs[ai++],
    x: side === "A" ? x : BOARD - 1 - x,
    y: side === "A" ? y : BOARD - 1 - y,
    readyAt: 0,
    deadUntil: null,
  }));
}

export function createGame(): { game: Game; playerId: string } {
  let id = "";
  do {
    id = makeCode();
  } while (store.has(id));
  const playerId = randomUUID();
  const now = Date.now();
  const game: Game = {
    id,
    createdAt: now,
    startedAt: null,
    status: "waiting",
    winner: null,
    endReason: null,
    players: { A: playerId, B: null },
    pieces: [...buildPieces("A"), ...buildPieces("B")],
    kingHits: { A: [], B: [] },
    events: [],
    eventSeq: 0,
  };
  store.set(id, game);
  return { game, playerId };
}

export function getGame(id: string): Game | undefined {
  return store.get(id);
}

export function joinGame(
  id: string,
): { game: Game; playerId: string; side: Side } | null {
  const game = store.get(id);
  if (!game) return null;
  if (game.players.A === null) {
    const playerId = randomUUID();
    game.players.A = playerId;
    return { game, playerId, side: "A" };
  }
  if (game.players.B === null) {
    const playerId = randomUUID();
    game.players.B = playerId;
    game.startedAt = Date.now();
    game.status = "playing";
    return { game, playerId, side: "B" };
  }
  return null;
}

function sideOf(game: Game, playerId: string): Side | null {
  if (!playerId) return null;
  if (game.players.A === playerId) return "A";
  if (game.players.B === playerId) return "B";
  return null;
}

function aliveAt(game: Game, x: number, y: number): Piece | null {
  return (
    game.pieces.find(
      (p) => p.deadUntil === null && p.x === x && p.y === y,
    ) ?? null
  );
}

function beats(a: Attr, b: Attr): boolean {
  return (
    (a === "G" && b === "C") ||
    (a === "C" && b === "P") ||
    (a === "P" && b === "G")
  );
}

function attrName(a: Attr): string {
  if (a === "G") return "グー";
  if (a === "C") return "チョキ";
  return "パー";
}

function sideName(s: Side): string {
  return s === "A" ? "青" : "赤";
}

function pieceName(p: Piece): string {
  const role = p.attr === null ? "王様" : attrName(p.attr);
  return `${sideName(p.side)}の${role}`;
}

function defeat(piece: Piece, now: number): void {
  piece.deadUntil = now + RESPAWN_DELAY;
  piece.boostedUntil = 0;
  piece.frozenUntil = 0;
}

function startCooldown(piece: Piece, now: number): void {
  const boosted = now + BOOSTED_MOVE_CD < (piece.boostedUntil ?? 0);
  piece.readyAt = now + (boosted ? BOOSTED_MOVE_CD : MOVE_CD);
}

function pushEvent(
  game: Game,
  e: Omit<PublicEvent, "id" | "at">,
): void {
  game.eventSeq += 1;
  game.events.push({ id: game.eventSeq, at: Date.now(), ...e });
  if (game.events.length > 40) {
    game.events = game.events.slice(-40);
  }
}

function finishByTime(game: Game): void {
  const hA = game.kingHits.A.length;
  const hB = game.kingHits.B.length;
  let winner: Side | "draw";
  let reason: string;
  if (hA !== hB) {
    winner = hA > hB ? "B" : "A";
    reason = `時間切れ（被弾 ${hA}-${hB}）`;
  } else {
    const aliveA = game.pieces.filter(
      (p) => p.side === "A" && p.deadUntil === null,
    ).length;
    const aliveB = game.pieces.filter(
      (p) => p.side === "B" && p.deadUntil === null,
    ).length;
    if (aliveA !== aliveB) {
      winner = aliveA > aliveB ? "A" : "B";
      reason = `時間切れ（駒数 ${aliveA}-${aliveB}）`;
    } else {
      winner = "draw";
      reason = "時間切れ（引き分け）";
    }
  }
  game.status = "finished";
  game.winner = winner;
  game.endReason = reason;
  pushEvent(game, { kind: "timeout", text: reason });
}

export function tick(game: Game, now = Date.now()): void {
  if (game.status === "finished") return;

  for (const p of game.pieces) {
    if (p.attr === null || p.deadUntil === null) continue;
    if (now < p.deadUntil) continue;
    const spot = RESPAWN[p.side].find(([x, y]) => !aliveAt(game, x, y));
    if (!spot) continue;
    p.x = spot[0];
    p.y = spot[1];
    p.deadUntil = null;
    p.readyAt = now + SPAWN_STAGGER;
    pushEvent(game, {
      kind: "respawn",
      text: `${pieceName(p)}が復活`,
      side: p.side,
      x: p.x,
      y: p.y,
    });
  }

  if (
    game.status === "playing" &&
    game.startedAt !== null &&
    now - game.startedAt >= MATCH_MS
  ) {
    finishByTime(game);
  }
}

function resolveCombat(game: Game, attacker: Piece, defender: Piece, now: number): void {
  const a = attacker.attr;
  const d = defender.attr;
  if (a === null || d === null) return;

  if (a === d) {
    attacker.frozenUntil = now + TIE_FREEZE;
    defender.frozenUntil = now + TIE_FREEZE;
    attacker.readyAt = now + TIE_FREEZE;
    defender.readyAt = Math.max(defender.readyAt, now + TIE_FREEZE);
    pushEvent(game, {
      kind: "combat",
      text: `あいこ。両者が5秒間フリーズ（${pieceName(attacker)}・${pieceName(defender)}）`,
      x: defender.x,
      y: defender.y,
    });
    return;
  }

  const attackerWins = beats(a, d);
  const winner = attackerWins ? attacker : defender;
  const loser = attackerWins ? defender : attacker;
  defeat(loser, now);
  if (attackerWins) {
    attacker.x = defender.x;
    attacker.y = defender.y;
  }

  pushEvent(game, {
    kind: "combat",
    text: `${pieceName(winner)}が${pieceName(loser)}を${attackerWins ? "撃破" : "返り討ち"}`,
    side: winner.side,
    x: winner.x,
    y: winner.y,
  });
}

function resolveKingHit(game: Game, p: Piece, king: Piece, now: number): void {
  const attr = p.attr;
  if (!attr) return;
  const hits = game.kingHits[king.side];
  defeat(p, now);

  if (!hits.includes(attr)) {
    hits.push(attr);
    pushEvent(game, {
      kind: "kinghit",
      text: `${sideName(king.side)}の王様に${attrName(attr)}が命中（${hits.length}/3）`,
      side: p.side,
      x: king.x,
      y: king.y,
    });
    if (hits.length === 3) {
      king.deadUntil = Number.POSITIVE_INFINITY;
      game.status = "finished";
      game.winner = p.side;
      game.endReason = "王様を撃破";
      pushEvent(game, {
        kind: "win",
        text: `${sideName(p.side)}の勝利（王様を撃破）`,
        side: p.side,
      });
    }
    return;
  }

  pushEvent(game, {
    kind: "kinghit",
    text: `${sideName(king.side)}の王様は${attrName(attr)}に耐性。犠牲`,
    side: p.side,
    x: king.x,
    y: king.y,
  });
}

export type MoveResult = { ok: true } | { ok: false; error: string };

export function applyMove(
  id: string,
  playerId: string,
  pieceId: string,
  tx: number,
  ty: number,
): MoveResult {
  const game = store.get(id);
  if (!game) return { ok: false, error: "部屋がありません" };
  const side = sideOf(game, playerId);
  if (!side) return { ok: false, error: "参加者ではありません" };

  const now = Date.now();
  tick(game, now);

  if (game.status !== "playing") {
    return { ok: false, error: "試合中ではありません" };
  }
  if (
    !Number.isInteger(tx) || !Number.isInteger(ty) ||
    tx < 0 || tx >= BOARD || ty < 0 || ty >= BOARD
  ) {
    return { ok: false, error: "盤の外です" };
  }

  const p = game.pieces.find((x) => x.id === pieceId);
  if (!p || p.side !== side) return { ok: false, error: "自分の駒ではありません" };
  if (p.deadUntil !== null) return { ok: false, error: "復活待ちです" };
  if (p.readyAt > now) return { ok: false, error: "クールダウン中です" };

  const distance = Math.max(Math.abs(tx - p.x), Math.abs(ty - p.y));
  if (distance !== 1) return { ok: false, error: "隣のマスに移動してください" };

  const target = aliveAt(game, tx, ty);
  if (p.attr === null && target && target.side !== p.side) {
    return { ok: false, error: "王様は攻撃できません" };
  }

  startCooldown(p, now);
  if (!target) {
    p.x = tx;
    p.y = ty;
    return { ok: true };
  }

  if (target.side === p.side) {
    if (p.attr === null || target.attr === null) {
      pushEvent(game, {
        kind: "move",
        text: `${pieceName(p)}が味方の駒に当たり、元のマスに戻った`,
        side: p.side,
        x: tx,
        y: ty,
      });
      return { ok: true };
    }

    defeat(target, now);
    p.x = tx;
    p.y = ty;
    p.boostedUntil = now + BOOST_DURATION;
    startCooldown(p, now);
    pushEvent(game, {
      kind: "combat",
      text: `${pieceName(p)}が味方の${attrName(target.attr)}を食べ、10秒間加速`,
      side: p.side,
      x: tx,
      y: ty,
    });
    return { ok: true };
  }

  if (target.attr === null) {
    resolveKingHit(game, p, target, now);
    return { ok: true };
  }

  resolveCombat(game, p, target, now);
  return { ok: true };
}

export function sanitize(
  game: Game,
  playerId: string,
  now = Date.now(),
): PublicState {
  tick(game, now);
  const you = sideOf(game, playerId);
  return {
    id: game.id,
    status: game.status,
    winner: game.winner,
    endReason: game.endReason,
    startedAt: game.startedAt,
    serverNow: now,
    you,
    players: { A: Boolean(game.players.A), B: Boolean(game.players.B) },
    kingHits: { A: [...game.kingHits.A], B: [...game.kingHits.B] },
    pieces: game.pieces.map(
      (p): PublicPiece => ({
        id: p.id,
        side: p.side,
        x: p.x,
        y: p.y,
        dead: p.deadUntil !== null,
        readyAt: p.readyAt,
        frozenUntil: p.frozenUntil ?? 0,
        boostedUntil: p.boostedUntil ?? 0,
        deadUntil: p.attr === null ? null : p.deadUntil,
        attr: p.attr,
      }),
    ),
    events: game.events.slice(-10),
    respawnDelay: RESPAWN_DELAY,
    boardSize: BOARD,
  };
}
