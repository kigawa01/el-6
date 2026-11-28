// リーダー選出の状態機械。リースの取得・更新・失効検知と leader / follower の切替だけを担う。
// 時計・タイマーは注入（Timers）。step() を直接呼べば実タイマーなしでテストできる。
//
//   stopped --start--> follower --acquire 成功--> leader
//   leader --renew 失敗 / onLost / Redis 不通で fence 時刻超過--> follower
//   * --stop--> stopped（leader だった場合はリースを release）
//
// split-brain 対策: リーダーは「最後に renew 成功した時刻 + ttl」より前に自分から降りる
// （Redis に届かなくても、リースが他ノードに取られる前に tick を止める）。

import type { Lease, LeaseInfo, Timers } from "./types";

export type Role = "stopped" | "follower" | "leader";

export type RoleChange =
  | { role: "leader"; term: number; info: LeaseInfo }
  | { role: "follower"; reason: "start" | "lost" | "unreachable" }
  | { role: "stopped" };

export interface LeaderOptions {
  lease: Lease;
  timers: Timers;
  /** リース TTL（既定 5 秒） */
  ttlMs?: number;
  /** step の周期（既定 ttl/3） */
  intervalMs?: number;
  onRole?: (change: RoleChange) => void;
  /** step 内の例外（Redis 障害など）の通知。縮退判断やメトリクス用 */
  onError?: (err: unknown) => void;
}

export class LeaderElector {
  private _role: Role = "stopped";
  private _term = 0;
  private _leader: LeaseInfo | null = null;
  private leaseStartedAt = 0; // 最後に acquire / renew が成功した呼び出しの開始時刻
  private busy = false;
  private stopTimer: (() => void) | null = null;
  private offLost: (() => void) | null = null;
  private readonly ttlMs: number;
  private readonly intervalMs: number;

  constructor(private readonly o: LeaderOptions) {
    this.ttlMs = o.ttlMs ?? 5_000;
    this.intervalMs = o.intervalMs ?? Math.max(1, Math.floor(this.ttlMs / 3));
  }

  get role(): Role {
    return this._role;
  }

  get isLeader(): boolean {
    return this._role === "leader";
  }

  /**
   * leader で、かつ最後の更新成功 + TTL を過ぎていない。一時停止（GC・SIGSTOP）から復帰した旧リーダーが、
   * 降格の step が走る前に tick / 操作を受けないための確認（§10 重複 tick）
   */
  get leaseValid(): boolean {
    return this._role === "leader" && this.o.timers.now() < this.leaseStartedAt + this.ttlMs;
  }

  /** 自分が leader のときの term（fencing 用）。それ以外は 0 */
  get term(): number {
    return this._role === "leader" ? this._term : 0;
  }

  /** 最後に観測した保持者（フォロワーの転送先）。未観測なら null */
  get leader(): LeaseInfo | null {
    return this._leader;
  }

  start(): void {
    if (this._role !== "stopped") return;
    this._role = "follower";
    this.o.onRole?.({ role: "follower", reason: "start" });
    this.offLost = this.o.lease.onLost(() => this.demote("lost"));
    this.stopTimer = this.o.timers.every(() => void this.step(), this.intervalMs);
    void this.step();
  }

  async stop(): Promise<void> {
    if (this._role === "stopped") return;
    const wasLeader = this._role === "leader";
    this.stopTimer?.();
    this.stopTimer = null;
    this.offLost?.();
    this.offLost = null;
    this._role = "stopped";
    this._term = 0;
    this.o.onRole?.({ role: "stopped" });
    if (wasLeader) {
      try {
        await this.o.lease.release();
      } catch (e) {
        this.o.onError?.(e);
      }
    }
  }

  /** 1 回分の取得 / 更新。重複実行はスキップ（遅い Redis で積み上がらない） */
  async step(): Promise<void> {
    if (this._role === "stopped" || this.busy) return;
    this.busy = true;
    try {
      if (this._role === "leader") await this.renew();
      else await this.tryAcquire();
    } finally {
      this.busy = false;
    }
  }

  private async tryAcquire(): Promise<void> {
    const startedAt = this.o.timers.now();
    try {
      const got = await this.o.lease.acquire(this.ttlMs);
      if (this._role !== "follower") return; // await 中に stop された
      if (got) {
        this.leaseStartedAt = startedAt;
        this._term = got.term;
        this._leader = got;
        this._role = "leader";
        this.o.onRole?.({ role: "leader", term: got.term, info: got });
        return;
      }
      this._leader = await this.o.lease.current();
    } catch (e) {
      this.o.onError?.(e);
    }
  }

  private async renew(): Promise<void> {
    const startedAt = this.o.timers.now();
    try {
      const ok = await this.o.lease.renew(this.ttlMs);
      if (this._role !== "leader") return;
      if (ok) {
        this.leaseStartedAt = startedAt;
      } else {
        this.demote("lost");
      }
    } catch (e) {
      this.o.onError?.(e);
      if (this._role !== "leader") return;
      // 次の更新が間に合わない（リース失効後になる）なら、先に降りる
      if (this.o.timers.now() + this.intervalMs >= this.leaseStartedAt + this.ttlMs) {
        this.demote("unreachable");
      }
    }
  }

  private demote(reason: "lost" | "unreachable"): void {
    if (this._role !== "leader") return;
    this._role = "follower";
    this._term = 0;
    this._leader = null; // 次の step で観測し直す（自分の古い情報を転送先にしない）
    this.o.onRole?.({ role: "follower", reason });
  }
}
