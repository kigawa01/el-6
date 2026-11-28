// ArenaState の v8 シリアライズ / 復元。
// v8.serialize は構造化複製と同じで Map / Set / 循環・共有参照（Piece.owner など）を保つ。
// 関数（rng / newToken）は保存できないので、復元時に再注入する。
// journal（未配信の変更）は保存しない。flush の直後（journal が空）に取ること。

import { createHash, randomUUID } from "node:crypto";
import * as v8 from "node:v8";
import { checkInvariants, hasChanges, type ArenaState } from "../engine";

const MAGIC = "ARNS";
const VERSION = 1;
const HASH_LEN = 16;
const HEADER_LEN = MAGIC.length + 1 + HASH_LEN;

export class SnapshotError extends Error {}

export interface SnapshotMeta {
  epoch: string;
  /** この状態が反映している最後の patch seq */
  seq: number;
  /** 保存時刻（ms） */
  at: number;
}

type Stored = Omit<ArenaState, "rng" | "newToken" | "journal">;

interface Envelope extends SnapshotMeta {
  state: Stored;
}

export interface RestoreOptions {
  rng?: () => number;
  newToken?: () => string;
}

export interface SerializeOptions {
  /** journal に未配信の変更があっても保存する（その変更は失われる）。通常は使わない */
  allowDirty?: boolean;
}

const digest = (body: Uint8Array): Buffer =>
  createHash("sha256").update(body).digest().subarray(0, HASH_LEN);

export function serializeArena(
  s: ArenaState,
  meta: SnapshotMeta,
  opts: SerializeOptions = {},
): Uint8Array {
  if (hasChanges(s) && !opts.allowDirty) {
    throw new SnapshotError("journal に未配信の変更がある。flush してから保存する");
  }
  // 関数と journal を除いた浅いコピー（中身は同じ参照なので共有関係は保たれる）
  const { rng: _r, newToken: _n, journal: _j, ...state } = s;
  void _r;
  void _n;
  void _j;
  const body = v8.serialize({ ...meta, state } satisfies Envelope);
  return Buffer.concat([Buffer.from(MAGIC), Buffer.from([VERSION]), digest(body), body]);
}

export function restoreArena(
  data: Uint8Array,
  opts: RestoreOptions = {},
): { state: ArenaState } & SnapshotMeta {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buf.length <= HEADER_LEN || buf.subarray(0, MAGIC.length).toString() !== MAGIC) {
    throw new SnapshotError("snapshot の形式が不正");
  }
  if (buf[MAGIC.length] !== VERSION) {
    throw new SnapshotError(`未対応の snapshot バージョン: ${buf[MAGIC.length]}`);
  }
  const body = buf.subarray(HEADER_LEN);
  if (!digest(body).equals(buf.subarray(MAGIC.length + 1, HEADER_LEN))) {
    throw new SnapshotError("snapshot のチェックサムが一致しない");
  }
  let env: Envelope;
  try {
    env = v8.deserialize(body) as Envelope;
  } catch (e) {
    throw new SnapshotError(`snapshot を読み出せない: ${e instanceof Error ? e.message : e}`);
  }
  const state: ArenaState = {
    ...env.state,
    // 既定実装へ。newToken は cluster では衝突しない randomUUID（arena.ts と同じ）
    rng: opts.rng ?? Math.random,
    newToken: opts.newToken ?? randomUUID,
    journal: {
      ops: [],
      attrOps: [],
      events: [],
      dirty: new Set(),
      gone: [],
      touched: false,
    },
  };
  const errs = checkInvariants(state);
  if (errs.length > 0) throw new SnapshotError(`snapshot が不変条件を満たさない: ${errs[0]}`);
  return { state, epoch: env.epoch, seq: env.seq, at: env.at };
}
