// アリーナ状態の保存・復元。
// 目的: Pod の入れ替えやクラッシュで試合が消えないよう、状態を Redis に退避する。
// 復元に失敗したら黙って新しいアリーナで始める（ゲームを止めないため fail-open）。
//
// 注意: エンジンの状態は Map / 参照を含むので、JSON に落とすときに
// - Players は 1 回だけ配列で書き、参照は token 文字列にする
// - journal（未配信の差分）は保存しない。復元後は空で始める

import { CONFIG as C } from "./config";
import * as engine from "./engine";
import { personaFromKey } from "./persona";
import { redisCommand, redisTargetFromEnv } from "./redis";

export const PERSIST_KEY = "arena:state";
/** v2 でチーム得点を廃止。v1 は得点を無視して読み込む（旧試合を消さない） */
export const PERSIST_VERSION = 2;
/** これを過ぎた状態は復元しない（古い試合を復活させない） */
export const PERSIST_TTL_MS = 60_000;
/** cluster.ts の LEADER_KEY と同じ。循環 import を避けるためここにも置く */
const LEADER_KEY = "arena:leader";

type PieceWire = Omit<engine.Piece, "owner"> & { owner: string };

interface WireState {
  v: number;
  id: string;
  teamLobby: boolean;
  nextBotAt: number;
  phase: engine.ArenaState["phase"];
  phaseEndsAt: number | null;
  round: number;
  players: engine.Player[];
  slots: { team: string; index: number; owner: string | null }[];
  waiting: string[];
  pieces: PieceWire[];
  occupancy: [number, string][];
  kings: engine.ArenaState["kings"];
  result: engine.ArenaState["result"];
  events: engine.ArenaState["events"];
  eventSeq: number;
  nextNum: number;
}

export function serializeArena(s: engine.ArenaState): WireState {
  return {
    v: PERSIST_VERSION,
    id: s.id,
    teamLobby: s.teamLobby,
    nextBotAt: s.nextBotAt,
    phase: s.phase,
    phaseEndsAt: s.phaseEndsAt,
    round: s.round,
    players: [...s.players.values()],
    slots: s.slots.map((x) => ({ team: x.team, index: x.index, owner: x.owner?.token ?? null })),
    waiting: s.waiting.map((p) => p.token),
    pieces: [...s.pieces.values()].map(({ owner, ...rest }) => ({ ...rest, owner: owner.token })),
    occupancy: [...s.occupancy.entries()],
    kings: { ...s.kings, A: { ...s.kings.A }, B: { ...s.kings.B } },
    result: s.result ? { ...s.result } : null,
    events: s.events.map((e) => ({ ...e })),
    eventSeq: s.eventSeq,
    nextNum: s.nextNum,
  };
}

/**
 * 保存データから ArenaState を組み立てる。不整合があれば null。
 * rng / newToken は保存できないので、呼び出し側が渡す。
 */
export function deserializeArena(
  wire: unknown,
  opts: { rng?: () => number; newToken?: () => string } = {},
): engine.ArenaState | null {
  const w = wire as WireState | null;
  if (!w || (w.v !== 1 && w.v !== PERSIST_VERSION)) return null;
  if (!Array.isArray(w.players) || !Array.isArray(w.pieces) || !Array.isArray(w.slots)) return null;
  if (w.phase !== "lobby" && w.phase !== "playing" && w.phase !== "result") return null;

  const players = new Map<string, engine.Player>();
  const byPub = new Map<string, engine.Player>();
  for (const p of w.players) {
    if (!p || typeof p.token !== "string" || typeof p.pub !== "string") return null;
    // 復元した直後は誰も接続していない。保存時の online を引き継ぐと、
    // ロビーの「オンライン全員が開始」判定が幽霊の参加者を待ってしまう。
    // NPC / bot はサーバーが動かすので online のまま。
    const restored: engine.Player = { ...p, online: p.npc === true || p.bot === true };
    // 旧バージョンで未入力だった人間は p{num} のままなので「名無し」に寄せる
    if (!restored.npc && !restored.bot && restored.name === restored.pub) {
      restored.name = engine.DEFAULT_NAME;
    }
    // 性格を保存していない古いデータの bot には、公開 ID から安定して性格を割り当てる
    if (restored.bot && restored.persona === undefined) restored.persona = personaFromKey(restored.pub);
    players.set(restored.token, restored);
    byPub.set(restored.pub, restored);
  }

  const slots: engine.Slot[] = [];
  for (const x of w.slots) {
    const owner = x.owner ? (players.get(x.owner) ?? null) : null;
    if (x.owner && !owner) return null;
    slots.push({ team: x.team as engine.Slot["team"], index: x.index, owner });
  }

  const pieces = new Map<string, engine.Piece>();
  for (const p of w.pieces) {
    const owner = players.get(p.owner);
    if (!owner) return null;
    pieces.set(p.id, { ...p, owner });
  }
  if (C.maxPlayers > 0) {
    let seated = 0;
    for (const x of slots) if (x.owner) seated += 1;
    if (seated > slots.length) return null;
  }

  const waiting: engine.Player[] = [];
  for (const token of w.waiting) {
    const p = players.get(token);
    if (!p) return null;
    waiting.push(p);
  }

  const kings: engine.ArenaState["kings"] = {
    A: { ...w.kings.A, hitBy: w.kings.A.hitBy ?? {} },
    B: { ...w.kings.B, hitBy: w.kings.B.hitBy ?? {} },
  };

  const state: engine.ArenaState = {
    id: String(w.id ?? "arena-1"),
    teamLobby: w.teamLobby === true,
    nextBotAt: Number(w.nextBotAt) || 0,
    phase: w.phase,
    phaseEndsAt: w.phaseEndsAt ?? null,
    round: Number(w.round) || 0,
    players,
    byPub,
    slots,
    waiting,
    pieces,
    occupancy: new Map(w.occupancy.map(([k, v]) => [Number(k), String(v)] as [number, string])),
    kings,
    result: w.result
      ? {
          winner: w.result.winner,
          // 旧データには reason が無い。王死なら kingdown、それ以外は引き分け扱い
          reason:
            w.result.reason ??
            (w.result.winner === "draw" ? "timeout" : "kingdown"),
          attackers: Array.isArray(w.result.attackers) ? w.result.attackers : [],
        }
      : null,
    events: w.events,
    eventSeq: Number(w.eventSeq) || 0,
    nextNum: Number(w.nextNum) || 1,
    rng: opts.rng ?? Math.random,
    newToken: opts.newToken ?? (() => `r${Math.random().toString(36).slice(2, 10)}`),
    journal: { ops: [], attrOps: [], events: [], dirty: new Set(), gone: [], touched: false },
  };

  // 位置と王の整合が取れていなければ使わない
  if (engine.checkInvariants(state).length > 0) return null;
  return state;
}

export function persistEnabled(): boolean {
  return redisTargetFromEnv() !== null;
}

/** 現在の状態を Redis に保存する。失敗しても例外は投げない。
 *  leaderId を渡すと、保存直前に arena:leader を確認し、自分がリーダーのときだけ書く
 *  （降格直後の旧リーダーが新しい状態を上書きするのを防ぐ）。 */
export async function savePersistedArena(
  s: engine.ArenaState,
  opts: { leaderId?: string | null } = {},
): Promise<boolean> {
  const target = redisTargetFromEnv();
  if (!target) return false;
  if (opts.leaderId) {
    const cur = await redisCommand(target, ["GET", LEADER_KEY]);
    if (!cur || !cur.startsWith(`${opts.leaderId}|`)) return false;
  }
  let payload: string;
  try {
    payload = JSON.stringify({ ...serializeArena(s), savedAt: Date.now() });
  } catch (e) {
    console.error("[arena] persist encode failed:", e instanceof Error ? e.message : e);
    return false;
  }
  const r = await redisCommand(target, ["SET", PERSIST_KEY, payload, "PX", String(PERSIST_TTL_MS)]);
  return r === "OK";
}

/** 保存済みの状態を読む。壊れている・古すぎる・欠けている場合は null */
export async function loadPersistedArena(opts: {
  rng?: () => number;
  newToken?: () => string;
} = {}): Promise<engine.ArenaState | null> {
  const target = redisTargetFromEnv();
  if (!target) return null;
  const raw = await redisCommand(target, ["GET", PERSIST_KEY]);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const savedAt = (parsed as { savedAt?: unknown }).savedAt;
  if (typeof savedAt === "number" && Date.now() - savedAt > PERSIST_TTL_MS) return null;
  return deserializeArena(parsed, opts);
}
