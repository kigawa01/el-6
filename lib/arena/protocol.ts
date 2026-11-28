// snapshot / patch の組み立て、リングバッファ再生、クライアント側の patch 適用。
// 属性は所有者（viewer）の駒にだけ載せる。

import { CONFIG as C } from "./config";
import {
  toPublicKings,
  toPublicPiece,
  toPublicPlayer,
  type ArenaState,
  type AttrOp,
  type Changes,
} from "./engine";
import type { Op, Patch, ServerMessage, Snapshot } from "./types";

export function makeSnapshot(
  s: ArenaState,
  viewerToken: string | null,
  now: number,
): Snapshot {
  const viewer = viewerToken ? (s.players.get(viewerToken) ?? null) : null;
  const players = [...s.players.values()].map(toPublicPlayer);
  return {
    serverNow: now,
    phase: s.phase,
    phaseEndsAt: s.phaseEndsAt,
    round: s.round,
    you: viewer ? viewer.pub : null,
    scores: { ...s.scores },
    players,
    pieces: [...s.pieces.values()].map((p) => toPublicPiece(p, viewer)),
    kings: toPublicKings(s),
    events: s.events.slice(-C.eventKeep),
    result: s.phase === "result" && s.result ? { ...s.result } : null,
    board: { w: C.boardW, h: C.boardH },
    respawnDelay: C.respawnMs,
  };
}

// ------------------------------------------------------------ patch

/** リングに保存する 1 patch。公開部分と、所有者別の attr op を分けて持つ */
export interface PatchRecord {
  seq: number;
  patch: Patch;
  attr: Map<string, Op[]>; // 公開プレイヤー ID -> attr ops
  shared: string; // 属性を含まない共有フレーム（SSE 文字列）
}

export function sseFrame(id: string, msg: ServerMessage): string {
  return `id: ${id}\ndata: ${JSON.stringify(msg)}\n\n`;
}

export function buildPatchRecord(
  ch: Changes,
  seq: number,
  epoch: string,
  s: ArenaState,
  now: number,
): PatchRecord {
  const patch: Patch = {
    type: "patch",
    seq,
    serverNow: now,
    ops: ch.ops,
    events: ch.events,
    scores: { ...s.scores },
    phase: s.phase,
  };
  const attr = new Map<string, Op[]>();
  for (const a of ch.attrOps as AttrOp[]) {
    let list = attr.get(a.owner);
    if (!list) attr.set(a.owner, (list = []));
    list.push({ op: "attr", id: a.id, attr: a.attr });
  }
  return { seq, patch, attr, shared: sseFrame(`${epoch}-${seq}`, patch) };
}

/** viewer 向けフレーム。本人の attr op があるときだけ個別に組み立てる */
export function frameFor(rec: PatchRecord, epoch: string, viewerPub: string | null): string {
  const mine = viewerPub ? rec.attr.get(viewerPub) : undefined;
  if (!mine || mine.length === 0) return rec.shared;
  return sseFrame(`${epoch}-${rec.seq}`, { ...rec.patch, ops: [...rec.patch.ops, ...mine] });
}

// ------------------------------------------------------------ リング

export class PatchRing {
  private buf: PatchRecord[] = [];
  constructor(private readonly cap: number = C.ringSize) {}

  push(rec: PatchRecord): void {
    this.buf.push(rec);
    if (this.buf.length > this.cap) this.buf.shift();
  }

  get size(): number {
    return this.buf.length;
  }

  /** afterSeq より後の patch。連続して再生できなければ null（snapshot が必要） */
  since(afterSeq: number, currentSeq: number): PatchRecord[] | null {
    if (afterSeq === currentSeq) return [];
    if (afterSeq > currentSeq || afterSeq < 0) return null;
    if (this.buf.length === 0) return null;
    const oldest = this.buf[0].seq;
    if (afterSeq < oldest - 1) return null;
    return this.buf.filter((r) => r.seq > afterSeq);
  }
}

/** "<epoch>-<seq>" を解釈する。epoch が違う（サーバー再起動）・不正なら null */
export function parseLastEventId(raw: string | null | undefined, epoch: string): number | null {
  if (!raw) return null;
  const m = /^([0-9a-z]+)-(\d+)$/.exec(raw.trim());
  if (!m || m[1] !== epoch) return null;
  const n = Number(m[2]);
  return Number.isSafeInteger(n) ? n : null;
}

// ------------------------------------------------------------ クライアント側適用

/** patch を snapshot に適用する（クライアント実装の参照。テストでも使う） */
export function applyPatch(st: Snapshot, patch: Patch): Snapshot {
  for (const op of patch.ops) {
    switch (op.op) {
      case "move": {
        const p = st.pieces.find((x) => x.id === op.id);
        if (p) {
          p.x = op.x;
          p.y = op.y;
          p.readyAt = op.readyAt;
          p.protectedUntil = 0;
        }
        break;
      }
      case "dir": {
        const p = st.pieces.find((x) => x.id === op.id);
        if (p) p.dir = op.dir ? { ...op.dir } : null;
        break;
      }
      case "dead": {
        const p = st.pieces.find((x) => x.id === op.id);
        if (p) {
          p.dead = true;
          p.deadUntil = op.until;
          p.boostedUntil = 0;
          p.dir = null;
        }
        break;
      }
      case "spawn": {
        const i = st.pieces.findIndex((x) => x.id === op.piece.id);
        const piece = { ...op.piece };
        if (i >= 0) st.pieces[i] = piece;
        else st.pieces.push(piece);
        break;
      }
      case "remove":
        st.pieces = st.pieces.filter((x) => x.id !== op.id);
        break;
      case "attr": {
        const p = st.pieces.find((x) => x.id === op.id);
        if (p) p.attr = op.attr;
        break;
      }
      case "phase":
        // ラウンドが変わって playing に入ったら王をリセットする
        if (op.phase === "playing" && op.round !== st.round) {
          for (const t of ["A", "B"] as const) {
            st.kings[t].hits = [];
            st.kings[t].dead = false;
          }
        }
        st.phase = op.phase;
        st.phaseEndsAt = op.endsAt;
        st.round = op.round;
        st.result = op.result ? { ...op.result } : null;
        break;
      case "king":
        st.kings[op.king.team] = { ...op.king };
        break;
      case "kinghit":
        st.kings[op.team].hits = [...op.hits];
        break;
      case "kingdown":
        st.kings[op.team].dead = true;
        break;
      case "score":
        st.scores = { ...op.scores };
        break;
      case "player": {
        const i = st.players.findIndex((x) => x.id === op.player.id);
        if (i >= 0) st.players[i] = op.player;
        else st.players.push(op.player);
        break;
      }
      case "playerGone":
        st.players = st.players.filter((x) => x.id !== op.id);
        break;
    }
  }
  st.scores = { ...patch.scores };
  st.phase = patch.phase;
  st.serverNow = patch.serverNow;
  st.events = [...st.events, ...patch.events].slice(-C.eventKeep);
  return st;
}
