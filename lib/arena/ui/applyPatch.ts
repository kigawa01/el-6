import type { Op, Patch, PlayerPublic, PublicEvent, PublicPiece, Snapshot, TeamId } from "../types";

export interface ApplyResult {
  snap: Snapshot;
  /** 未知の駒など、patch だけでは整合できないものがあった */
  needResync: boolean;
}

/** サーバーの eventKeep と揃える */
const MAX_EVENTS = 30;

/** ops を順に適用して新しい Snapshot を返す（入力は変更しない）。 */
export function applyOps(snap: Snapshot, ops: Op[], serverNow: number): ApplyResult {
  let needResync = false;
  const pieces = snap.pieces.slice();
  const pieceIdx = new Map<string, number>();
  pieces.forEach((p, i) => pieceIdx.set(p.id, i));
  const players = snap.players.slice();
  const kings = { A: { ...snap.kings.A }, B: { ...snap.kings.B } };
  let scores = snap.scores;
  let phase = snap.phase;
  let phaseEndsAt = snap.phaseEndsAt;
  let round = snap.round;
  let result = snap.result;

  const patchPiece = (id: string, fn: (p: PublicPiece) => PublicPiece) => {
    const i = pieceIdx.get(id);
    if (i === undefined) {
      needResync = true;
      return;
    }
    pieces[i] = fn(pieces[i]);
  };

  for (const op of ops) {
    switch (op.op) {
      case "move":
        patchPiece(op.id, (p) => ({
          ...p,
          x: op.x,
          y: op.y,
          readyAt: op.readyAt,
          protectedUntil: 0, // 移動で出現保護は解除（§2.6）
        }));
        break;
      case "dir":
        patchPiece(op.id, (p) => ({ ...p, dir: op.dir ? { ...op.dir } : null }));
        break;
      case "dead":
        patchPiece(op.id, (p) => ({ ...p, dead: true, deadUntil: op.until, boostedUntil: 0, dir: null }));
        break;
      case "spawn": {
        const piece = { ...op.piece };
        const i = pieceIdx.get(piece.id);
        if (i === undefined) {
          pieceIdx.set(piece.id, pieces.length);
          pieces.push(piece);
        } else {
          pieces[i] = piece;
        }
        break;
      }
      case "remove": {
        const i = pieceIdx.get(op.id);
        if (i !== undefined) {
          pieces.splice(i, 1);
          pieceIdx.clear();
          pieces.forEach((p, k) => pieceIdx.set(p.id, k));
        }
        break;
      }
      case "attr":
        patchPiece(op.id, (p) => ({ ...p, attr: op.attr }));
        break;
      case "king":
        kings[op.king.team] = { ...op.king };
        break;
      case "kinghit":
        kings[op.team] = { ...kings[op.team], hits: [...op.hits] };
        break;
      case "kingdown":
        kings[op.team] = { ...kings[op.team], dead: true };
        break;
      case "score":
        scores = { ...op.scores };
        break;
      case "phase":
        // ラウンドが変わって playing に入ったら王をリセットする
        if (op.phase === "playing" && op.round !== round) {
          for (const t of ["A", "B"] as TeamId[]) kings[t] = { ...kings[t], hits: [], dead: false };
        }
        phase = op.phase;
        phaseEndsAt = op.endsAt;
        round = op.round;
        result = op.result ? { ...op.result } : null;
        break;
      case "player": {
        const np: PlayerPublic = { ...op.player, stats: { ...op.player.stats } };
        const i = players.findIndex((p) => p.id === np.id);
        if (i >= 0) players[i] = np;
        else players.push(np);
        break;
      }
      case "playerGone": {
        const i = players.findIndex((p) => p.id === op.id);
        if (i >= 0) players.splice(i, 1);
        break;
      }
    }
  }

  // 所有者不明の駒は patch だけでは整合できない（player op の後に判定する）
  for (const p of pieces) {
    if (!players.some((pl) => pl.id === p.owner)) {
      needResync = true;
      break;
    }
  }

  return {
    snap: { ...snap, pieces, players, kings, scores, phase, phaseEndsAt, round, result, serverNow },
    needResync,
  };
}

/** 新しいイベントだけを追記（id 重複を除去、直近 MAX_EVENTS 件） */
export function mergeEvents(current: PublicEvent[], incoming: PublicEvent[]): PublicEvent[] {
  if (incoming.length === 0) return current;
  let maxId = -Infinity;
  for (const e of current) if (e.id > maxId) maxId = e.id;
  const fresh = incoming.filter((e) => e.id > maxId);
  if (fresh.length === 0) return current;
  return [...current, ...fresh].slice(-MAX_EVENTS);
}

/** patch メッセージ全体（ops + 上位フィールド + events）を適用する。 */
export function applyPatch(snap: Snapshot, patch: Patch): ApplyResult {
  const res = applyOps(snap, patch.ops, patch.serverNow);
  res.snap = {
    ...res.snap,
    // パッチの上位フィールドを最終値として採用
    scores: patch.scores ?? res.snap.scores,
    phase: patch.phase ?? res.snap.phase,
    events: mergeEvents(res.snap.events, patch.events ?? []),
  };
  return res;
}
