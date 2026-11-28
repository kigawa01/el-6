import { randomUUID } from "node:crypto";
import type {
  Attr,
  Difficulty,
  PieceType,
  PublicEvent,
  PublicPiece,
  PublicState,
  Side,
} from "./types";

export const BOARD = 8;
export const RESPAWN_DELAY = 15_000;
export const MATCH_MS = 5 * 60_000;

const SPAWN_STAGGER = 1_000;
const WIN_STAGGER = 3_000;
const TIE_STAGGER = 2_000;

const MOVE_CD: Record<PieceType, number> = {
  K: 2_000,
  R: 3_000,
  N: 2_000,
  P: 1_500,
};

const RANGE: Record<PieceType, number> = {
  K: 1,
  R: BOARD - 1,
  N: 2,
  P: 1,
};

const VALUE: Record<PieceType, number> = {
  K: 1000,
  R: 5,
  N: 3,
  P: 1,
};

const NPC_DELAY: Record<Difficulty, number> = {
  easy: 1_400,
  normal: 900,
  hard: 650,
};

const NPC_RANDOM: Record<Difficulty, number> = {
  easy: 0.5,
  normal: 0.18,
  hard: 0.04,
};

interface Piece {
  id: string;
  side: Side;
  type: PieceType;
  attr: Attr | null;
  x: number;
  y: number;
  readyAt: number;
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
  npc: { difficulty: Difficulty } | null;
  npcNextAt: number;
  /** 戦闘・王被弾で公開された属性。AI はこれだけを相手の情報として使う。 */
  revealed: Record<string, Attr>;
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

const A_LAYOUT: Array<[PieceType, number, number]> = [
  ["P", 1, 7],
  ["N", 2, 7],
  ["K", 3, 7],
  ["N", 4, 7],
  ["P", 5, 7],
  ["R", 6, 7],
  ["P", 0, 6],
  ["P", 1, 6],
  ["N", 2, 6],
];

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
  const layout: Array<[PieceType, number, number]> =
    side === "A"
      ? A_LAYOUT
      : A_LAYOUT.map(
          ([t, x, y]) =>
            [t, BOARD - 1 - x, BOARD - 1 - y] as [PieceType, number, number],
        );
  const attrs = shuffledAttrs();
  let ai = 0;
  return layout.map(([type, x, y], i) => ({
    id: `${side}${i}`,
    side,
    type,
    attr: type === "K" ? null : attrs[ai++],
    x,
    y,
    readyAt: 0,
    deadUntil: null,
  }));
}

export function createGame(
  vsNpc: Difficulty | null = null,
): { game: Game; playerId: string } {
  let id = "";
  do {
    id = makeCode();
  } while (store.has(id));
  const playerId = randomUUID();
  const now = Date.now();
  const game: Game = {
    id,
    createdAt: now,
    startedAt: vsNpc ? now : null,
    status: vsNpc ? "playing" : "waiting",
    winner: null,
    endReason: null,
    players: { A: playerId, B: vsNpc ? "npc" : null },
    pieces: [...buildPieces("A"), ...buildPieces("B")],
    kingHits: { A: [], B: [] },
    events: [],
    eventSeq: 0,
    npc: vsNpc ? { difficulty: vsNpc } : null,
    npcNextAt: vsNpc ? now + 1_500 : 0,
    revealed: {},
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
  if (game.npc) return null;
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

function sideName(s: Side, game?: Game): string {
  if (game?.npc && s === "B") return "CPU";
  return s === "A" ? "青" : "赤";
}

function typeName(t: PieceType): string {
  if (t === "K") return "王";
  if (t === "R") return "飛";
  if (t === "N") return "走";
  return "歩";
}

function enemyOf(side: Side): Side {
  return side === "A" ? "B" : "A";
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
    if (p.deadUntil === null) continue;
    if (now < p.deadUntil) continue;
    const spot = RESPAWN[p.side].find(([x, y]) => !aliveAt(game, x, y));
    if (!spot) continue;
    p.x = spot[0];
    p.y = spot[1];
    p.deadUntil = null;
    p.readyAt = now + SPAWN_STAGGER;
    pushEvent(game, {
      kind: "respawn",
      text: `${sideName(p.side, game)}の${typeName(p.type)}が復活`,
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

  if (game.npc && game.status === "playing" && now >= game.npcNextAt) {
    npcAct(game, now);
  }
}

function validateGeometry(
  game: Game,
  p: Piece,
  tx: number,
  ty: number,
): string | null {
  const dx = tx - p.x;
  const dy = ty - p.y;
  if (dx === 0 && dy === 0) return "同じマスです";
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (!(dx === 0 || dy === 0 || adx === ady)) return "8 方向にしか動けません";
  const dist = Math.max(adx, ady);
  if (dist > RANGE[p.type]) return "届きません";
  for (let i = 1; i < dist; i += 1) {
    const cx = p.x + Math.sign(dx) * i;
    const cy = p.y + Math.sign(dy) * i;
    if (aliveAt(game, cx, cy)) return "間に駒があります";
  }
  return null;
}

function resolveCombat(game: Game, p: Piece, target: Piece, now: number): void {
  const a = p.attr;
  const d = target.attr;
  if (!a || !d) return;

  game.revealed[p.id] = a;
  game.revealed[target.id] = d;

  if (beats(a, d)) {
    target.deadUntil = now + RESPAWN_DELAY;
    p.x = target.x;
    p.y = target.y;
    p.readyAt = now + WIN_STAGGER;
    pushEvent(game, {
      kind: "combat",
      text: `${sideName(p.side, game)}の${typeName(p.type)}が${sideName(
        target.side,
        game,
      )}の${typeName(target.type)}を撃破`,
      side: p.side,
      x: p.x,
      y: p.y,
    });
    return;
  }

  if (beats(d, a)) {
    p.deadUntil = now + RESPAWN_DELAY;
    pushEvent(game, {
      kind: "combat",
      text: `${sideName(target.side, game)}の${typeName(
        target.type,
      )}が${sideName(p.side, game)}の${typeName(p.type)}を返り討ち`,
      side: target.side,
      x: target.x,
      y: target.y,
    });
    return;
  }

  p.readyAt = now + TIE_STAGGER;
  target.readyAt = now + TIE_STAGGER;
  pushEvent(game, {
    kind: "combat",
    text: `あいこ（${sideName(p.side, game)}の${typeName(
      p.type,
    )} vs ${sideName(target.side, game)}の${typeName(target.type)}）`,
    x: p.x,
    y: p.y,
  });
}

function resolveKingHit(game: Game, p: Piece, king: Piece, now: number): void {
  const attr = p.attr;
  if (!attr) return;
  const hits = game.kingHits[king.side];
  p.deadUntil = now + RESPAWN_DELAY;
  game.revealed[p.id] = attr;

  if (!hits.includes(attr)) {
    hits.push(attr);
    pushEvent(game, {
      kind: "kinghit",
      text: `${sideName(king.side, game)}の王に${attrName(attr)}が命中（${
        hits.length
      }/3）`,
      side: p.side,
      x: king.x,
      y: king.y,
    });
    if (hits.length >= 3) {
      game.status = "finished";
      game.winner = p.side;
      game.endReason = "王将討ち";
      pushEvent(game, {
        kind: "win",
        text: `${sideName(p.side, game)}の勝利（王将討ち）`,
        side: p.side,
      });
    }
    return;
  }

  pushEvent(game, {
    kind: "kinghit",
    text: `${sideName(king.side, game)}の王は${attrName(attr)}に耐性。犠牲`,
    side: p.side,
    x: king.x,
    y: king.y,
  });
}

export type MoveResult = { ok: true } | { ok: false; error: string };

function performMove(
  game: Game,
  side: Side,
  pieceId: string,
  tx: number,
  ty: number,
  now: number,
): MoveResult {
  if (tx < 0 || tx >= BOARD || ty < 0 || ty >= BOARD) {
    return { ok: false, error: "盤の外です" };
  }

  const p = game.pieces.find((x) => x.id === pieceId);
  if (!p || p.side !== side) return { ok: false, error: "自分の駒ではありません" };
  if (p.deadUntil !== null) return { ok: false, error: "復活待ちです" };
  if (p.readyAt > now) return { ok: false, error: "クールダウン中です" };

  const geoError = validateGeometry(game, p, tx, ty);
  if (geoError) return { ok: false, error: geoError };

  const target = aliveAt(game, tx, ty);
  if (!target) {
    p.x = tx;
    p.y = ty;
    p.readyAt = now + MOVE_CD[p.type];
    return { ok: true };
  }
  if (target.side === p.side) return { ok: false, error: "味方の駒がいます" };
  if (p.type === "K") return { ok: false, error: "王は攻撃できません" };

  if (target.type === "K") {
    resolveKingHit(game, p, target, now);
    return { ok: true };
  }

  resolveCombat(game, p, target, now);
  return { ok: true };
}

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

  return performMove(game, side, pieceId, tx, ty, now);
}

interface Candidate {
  pieceId: string;
  x: number;
  y: number;
}

function enumerateMoves(game: Game, side: Side, now: number): Candidate[] {
  const out: Candidate[] = [];
  for (const p of game.pieces) {
    if (p.side !== side || p.deadUntil !== null || p.readyAt > now) continue;
    for (let dy = -(BOARD - 1); dy <= BOARD - 1; dy += 1) {
      for (let dx = -(BOARD - 1); dx <= BOARD - 1; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const tx = p.x + dx;
        const ty = p.y + dy;
        if (tx < 0 || tx >= BOARD || ty < 0 || ty >= BOARD) continue;
        if (validateGeometry(game, p, tx, ty)) continue;
        const target = aliveAt(game, tx, ty);
        if (target && target.side === side) continue;
        if (p.type === "K" && target) continue;
        out.push({ pieceId: p.id, x: tx, y: ty });
      }
    }
  }
  return out;
}

function dangerAt(
  game: Game,
  x: number,
  y: number,
  p: Piece,
  side: Side,
): number {
  let danger = 0;
  for (const e of game.pieces) {
    if (e.side === side || e.deadUntil !== null) continue;
    if (e.type === "K") continue;
    if (validateGeometry(game, e, x, y)) continue;
    if (p.type === "K") {
      danger += 1;
      continue;
    }
    const known = game.revealed[e.id];
    if (known && p.attr) {
      if (beats(known, p.attr)) danger += 1;
    } else {
      danger += 0.34;
    }
  }
  return danger;
}

function scoreMove(game: Game, m: Candidate, side: Side): number {
  const p = game.pieces.find((q) => q.id === m.pieceId);
  if (!p) return -Infinity;
  const foe = enemyOf(side);
  const enemyKing = game.pieces.find(
    (q) => q.side === foe && q.type === "K" && q.deadUntil === null,
  );
  const ownKing = game.pieces.find(
    (q) => q.side === side && q.type === "K" && q.deadUntil === null,
  );
  if (!enemyKing) return 0;

  const distBefore = Math.max(
    Math.abs(p.x - enemyKing.x),
    Math.abs(p.y - enemyKing.y),
  );
  const distAfter = Math.max(
    Math.abs(m.x - enemyKing.x),
    Math.abs(m.y - enemyKing.y),
  );
  const target = aliveAt(game, m.x, m.y);
  let score = Math.random() * 0.5;

  if (target && target.type === "K") {
    const needed = Boolean(p.attr && !game.kingHits[foe].includes(p.attr));
    score += needed ? 120 - VALUE[p.type] * 3 : -40 - VALUE[p.type] * 2;
    return score;
  }

  if (target) {
    const known = game.revealed[target.id];
    if (known && p.attr) {
      if (beats(p.attr, known)) score += VALUE[target.type] * 12;
      else if (beats(known, p.attr)) score -= VALUE[p.type] * 15;
      else score -= 1;
    } else {
      // 属性が不明な相手は期待値で見る（勝ち1/3・負け1/3・あいこ1/3）。
      score += (VALUE[target.type] - VALUE[p.type]) * 1.5;
    }
  } else {
    score += (distBefore - distAfter) * (p.type === "K" ? -4 : 2.2);
    const center = 3.5 - Math.max(Math.abs(m.x - 3.5), Math.abs(m.y - 3.5));
    score += center * 0.4;
    if (p.type !== "K") {
      const needed = Boolean(p.attr && !game.kingHits[foe].includes(p.attr));
      score += needed ? 2 : -1.2;
    }
  }

  const danger = dangerAt(game, m.x, m.y, p, side);
  score -= danger * VALUE[p.type] * (p.type === "K" ? 2 : 5);

  if (ownKing && p.type !== "K") {
    const d = Math.max(Math.abs(m.x - ownKing.x), Math.abs(m.y - ownKing.y));
    if (d <= 2) score += 1.5;
  }

  return score;
}

function npcAct(game: Game, now: number): void {
  if (!game.npc || game.status !== "playing") return;
  const difficulty = game.npc.difficulty;
  game.npcNextAt = now + NPC_DELAY[difficulty];

  const moves = enumerateMoves(game, "B", now);
  if (moves.length === 0) return;

  if (Math.random() < NPC_RANDOM[difficulty]) {
    const pick = moves[Math.floor(Math.random() * moves.length)];
    performMove(game, "B", pick.pieceId, pick.x, pick.y, now);
    return;
  }

  let best: Candidate | null = null;
  let bestScore = -Infinity;
  for (const move of moves) {
    const score = scoreMove(game, move, "B");
    if (score > bestScore) {
      bestScore = score;
      best = move;
    }
  }
  if (best) performMove(game, "B", best.pieceId, best.x, best.y, now);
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
    npc: Boolean(game.npc),
    npcDifficulty: game.npc?.difficulty ?? null,
    players: { A: Boolean(game.players.A), B: Boolean(game.players.B) },
    kingHits: { A: [...game.kingHits.A], B: [...game.kingHits.B] },
    pieces: game.pieces.map(
      (p): PublicPiece => ({
        id: p.id,
        side: p.side,
        type: p.type,
        x: p.x,
        y: p.y,
        dead: p.deadUntil !== null,
        readyAt: p.readyAt,
        deadUntil: p.deadUntil,
        attr: p.side === you || game.revealed[p.id] ? p.attr : null,
      }),
    ),
    events: game.events.slice(-10),
    respawnDelay: RESPAWN_DELAY,
    boardSize: BOARD,
  };
}
