// フォロワー → リーダーの操作転送の抽象。本番は内部 HTTP（次フェーズ）、テストは MemoryLeaderClient。
// 時刻はリーダーが自分の時計で決める（Pod 間の時計差をエンジンに持ち込まない）ので、引数に now は無い。

import type { JoinResult, MoveResult } from "../engine";
import type { Snapshot } from "../types";
import type { LeaseInfo } from "./types";

/** 503 相当（リーダー不在・交代中・転送失敗）。route は 503 + Retry-After: 1 にする */
export class ClusterError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = "ClusterError";
  }
}

/** リーダーが返す viewer 別 snapshot。epoch を含める（フォロワーが SSE の id を作る） */
export interface LeaderSnapshot {
  type: "snapshot";
  epoch: string;
  seq: number;
  state: Snapshot;
}

/** リーダーが受け付ける操作。ClusterHub.serve がこの形で公開する（leader でなければ ClusterError） */
export interface LeaderOps {
  join(token: string | undefined, name?: unknown): Promise<JoinResult>;
  move(token: string, x: number, y: number): Promise<MoveResult & { seq?: number }>;
  dir(token: string, dx: number, dy: number): Promise<MoveResult & { seq?: number }>;
  hand(token: string, hand: unknown): Promise<boolean>;
  loadout(token: string, attr: unknown): Promise<MoveResult>;
  leave(token: string): Promise<boolean>;
  snapshot(viewerToken: string | null): Promise<LeaderSnapshot>;
  /** フォロワーの SSE 接続数の報告（token -> 接続数）。nodeId 単位で丸ごと置き換える */
  presence(nodeId: string, conns: Record<string, number>): Promise<void>;
}

/** 転送先（`arena:leader` / `arena:leader-url`）を指定して LeaderOps を呼ぶ */
export interface LeaderClient {
  to(leader: LeaseInfo): LeaderOps;
}

/**
 * テスト用。nodeId -> ClusterHub の resolver で同一プロセス内のハブへ直接転送する。
 * 転送先が見つからない・落ちている・fail が設定されている場合は ClusterError（503 相当）。
 */
export class MemoryLeaderClient implements LeaderClient {
  /** 失敗させたい nodeId（ノード停止・ネットワーク断の再現） */
  readonly unreachable = new Set<string>();
  /** 転送の呼び出し記録（どのノードへ何を送ったか） */
  readonly calls: { nodeId: string; op: keyof LeaderOps }[] = [];

  constructor(private readonly resolve: (nodeId: string) => { serve: LeaderOps } | undefined) {}

  to(leader: LeaseInfo): LeaderOps {
    const call = <K extends keyof LeaderOps>(op: K): LeaderOps[K] =>
      (async (...args: unknown[]) => {
        this.calls.push({ nodeId: leader.nodeId, op });
        const hub = this.unreachable.has(leader.nodeId) ? undefined : this.resolve(leader.nodeId);
        if (!hub) throw new ClusterError(`leader ${leader.nodeId} unreachable`);
        const fn = hub.serve[op] as (...a: unknown[]) => Promise<unknown>;
        return fn.apply(hub.serve, args);
      }) as LeaderOps[K];
    return {
      join: call("join"),
      move: call("move"),
      dir: call("dir"),
      hand: call("hand"),
      loadout: call("loadout"),
      leave: call("leave"),
      snapshot: call("snapshot"),
      presence: call("presence"),
    };
  }
}
