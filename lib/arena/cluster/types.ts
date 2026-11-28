// クラスタ層の抽象。Redis 実装（次フェーズ）とテスト用メモリ実装が同じ契約を満たす。
// どれも非同期。実装は失敗時に reject してよい（呼び出し側が縮退を判断する）。

import type { Op, Patch } from "../types";

/** リース保持者の情報。term はリーダー交代ごとに増える fencing トークン */
export interface LeaseInfo {
  nodeId: string;
  /** フォロワーが内部 API を叩く先（`arena:leader-url`） */
  url: string;
  term: number;
}

/**
 * リーダーリース（Redis では SET arena:leader <nodeId> NX PX <ttl>）。
 * インスタンスは 1 ノード（nodeId / url）に束縛される。
 */
export interface Lease {
  /** 空き（または失効）なら取得して LeaseInfo を返す。自分が保持中なら延長して同じ term を返す。他者が保持中は null */
  acquire(ttlMs: number): Promise<LeaseInfo | null>;
  /** 自分が保持中なら延長して true。失効・奪取済みなら false（onLost も発火する） */
  renew(ttlMs: number): Promise<boolean>;
  /** 自分が保持中なら解放（ローリング更新での即時引き継ぎ用）。他者の保持は触らない */
  release(): Promise<void>;
  /** 保持を失ったと判明したときのコールバック。戻り値で購読解除 */
  onLost(cb: () => void): () => void;
  /** 現在の有効な保持者（`arena:leader` + `arena:leader-url`）。なければ null */
  current(): Promise<LeaseInfo | null>;
}

/** 保存済み snapshot（`arena:snapshot`）。data は snapshot.ts の serializeArena の出力 */
export interface StoredSnapshot {
  epoch: string;
  /** この snapshot が含む最後の patch seq */
  seq: number;
  /** 保存したリーダーの term */
  term: number;
  savedAt: number;
  data: Uint8Array;
}

export interface SnapshotStore {
  /**
   * 保存。古いリーダー（term が小さい）や seq の巻き戻りは拒否して false
   * （split-brain 時に旧リーダーが新しい snapshot を壊さないため）。
   */
  save(snap: StoredSnapshot): Promise<boolean>;
  load(): Promise<StoredSnapshot | null>;
}

/**
 * Stream / Pub/Sub に載せる 1 patch。公開 patch に加えて、所有者別の private attr op を
 * 同梱する（`arena:private:<owner>` は作らない）。内部専用で、クライアントへは frameFor 相当で
 * viewer 分だけ取り出して送る。
 */
export interface WirePatch {
  epoch: string;
  seq: number;
  term: number;
  patch: Patch;
  /** 公開プレイヤー ID -> その人にだけ送る attr op */
  attr: Record<string, Op[]>;
}

export interface PatchLog {
  /** 追記（XADD MAXLEN ~）。term が古い、または seq が連続しない場合は拒否して false */
  append(rec: WirePatch): Promise<boolean>;
  /**
   * afterSeq より後の patch を seq 昇順で返す。最新と同じなら []。
   * 連続して再生できない（古すぎる・未来・空のログで遅れている）なら null → snapshot が必要。
   */
  since(afterSeq: number): Promise<WirePatch[] | null>;
  /** ログ末尾の seq（空なら 0） */
  lastSeq(): Promise<number>;
  /**
   * 新リーダーが新 epoch を開始するときにログを空にし、以後 term 未満の追記を拒否する。
   * term が古ければ false。空になったログへは任意の seq（snapshot の seq + 1）から追記できる。
   */
  reset(term: number): Promise<boolean>;
}

export interface PatchBus {
  /** Pub/Sub（`arena:patch`）へ配信。取りこぼしは PatchLog.since で補う */
  publish(rec: WirePatch): Promise<void>;
  /** 購読。戻り値で解除 */
  subscribe(handler: (rec: WirePatch) => void): Promise<() => void>;
}

/** 時計とタイマーの注入点（leader.ts がこれだけに依存する） */
export interface Timers {
  now(): number;
  /** 周期実行。戻り値で停止 */
  every(fn: () => void, ms: number): () => void;
}
