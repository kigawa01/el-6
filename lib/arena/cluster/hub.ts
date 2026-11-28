// ClusterHub: 複数ノードで 1 つのアリーナを共有するためのハブ（arena-multiprocess.md §2〜§8）。
// リーダーだけが ArenaState を所有して tick / flush し、フォロワーは状態を持たず、操作を LeaderClient へ転送し、
// SSE は PatchBus の patch を中継する。HTTP / route への接続はここでは行わない（依存はすべて注入）。
//
// 役割と状態:
//   stopped --start--> follower --acquire--> leader(promoting) --snapshot 復元・新 epoch・ログ reset--> leader(ready)
//   leader --lost / unreachable / stop--> follower（tick / flush 停止。購読者は維持）
//
// seq / epoch:
//   * epoch はリーダーになるたびに新しく採番する（復元で状態が巻き戻るため。§6）。
//   * seq は復元した snapshot の seq から再開し、flush ごとに +1。リーダー就任直後に「空 patch」を 1 つ流し、
//     新 epoch をフォロワーとその購読者に知らせる（epoch が違う購読者は snapshot を取り直す）。
//   * 旧リーダーの遅延配信は term で弾く（PatchLog は append を fencing、PatchBus は購読側で term を比較）。
//
// 操作は Node の単一スレッド前提で同期処理する（await の後に状態を触らない）。

import { randomUUID } from "node:crypto";
import type { Sink } from "../arena";
import { CONFIG as C } from "../config";
import * as engine from "../engine";
import { driveNpcs } from "../npc";
import {
  PatchRing,
  buildPatchRecord,
  frameFor,
  makeSnapshot,
  parseLastEventId,
  sseFrame,
  type PatchRecord,
} from "../protocol";
import type { Op } from "../types";
import { ClusterError, type LeaderClient, type LeaderOps, type LeaderSnapshot } from "./leaderClient";
import { LeaderElector, type Role, type RoleChange } from "./leader";
import { restoreArena, serializeArena } from "./snapshot";
import type { Lease, LeaseInfo, PatchBus, PatchLog, SnapshotStore, Timers, WirePatch } from "./types";

export interface ClusterBackend {
  lease: Lease;
  snapshots: SnapshotStore;
  patches: PatchLog;
  bus: PatchBus;
}

export type LogLevel = "info" | "warn" | "error";

export interface ClusterHubOptions {
  /** 自ノード ID（リース・presence・ログに使う）。リース自体は backend.lease が nodeId / url に束縛済み */
  nodeId: string;
  backend: ClusterBackend;
  client: LeaderClient;
  timers: Timers;
  /** 新 epoch の採番（`[0-9a-z]+`）。既定は時刻 + 乱数 */
  newEpoch?: () => string;
  rng?: () => number;
  newToken?: () => string;
  teamLobby?: boolean;
  ttlMs?: number;
  tickMs?: number;
  flushMs?: number;
  /** snapshot 保存間隔（既定 5000。`ARENA_SNAPSHOT_MS` は接続フェーズで渡す） */
  snapshotMs?: number;
  heartbeatMs?: number;
  /** フォロワーの presence 通知間隔（既定 5000） */
  presenceMs?: number;
  /** 不変条件検査を何 tick ごとに行うか（0 で無効。既定 20） */
  checkEvery?: number;
  log?: (level: LogLevel, msg: string, err?: unknown) => void;
}

export interface ClusterSubscription {
  token: string | null;
  pub: string | null;
  sink: Sink;
  strikes: number;
  closed: boolean;
  /** 最後に送った patch / snapshot の epoch と seq（購読者ごとの順序保証） */
  epoch: string | null;
  seq: number;
  /** snapshot / 再生の取得中。この間に届いた patch は buffer へ */
  syncing: boolean;
  buffer: WirePatch[];
  /** buffer が溢れた（欠番あり）。snapshot の取り直しが必要 */
  stale: boolean;
}

const BUFFER_MAX = 500;
const PRESENCE_TTL_MS = 15_000;
const PUB_CACHE_MAX = 5_000;

export function toWire(rec: PatchRecord, epoch: string, term: number): WirePatch {
  return { epoch, seq: rec.seq, term, patch: rec.patch, attr: Object.fromEntries(rec.attr) };
}

export function toRecord(w: WirePatch): PatchRecord {
  return {
    seq: w.seq,
    patch: w.patch,
    attr: new Map<string, Op[]>(Object.entries(w.attr)),
    shared: sseFrame(`${w.epoch}-${w.seq}`, w.patch),
  };
}

function defaultEpoch(): string {
  return Date.now().toString(36) + Math.floor(Math.random() * 36 ** 4).toString(36);
}

export class ClusterHub {
  private readonly o: ClusterHubOptions;
  private readonly elector: LeaderElector;
  private readonly tickMs: number;
  private readonly flushMs: number;
  private readonly snapshotMs: number;
  private readonly checkEvery: number;

  private running = false;
  private gen = 0; // 就任 / 降格のたびに進める（await をまたいだ古い処理の打ち切り用）
  private eng: engine.ArenaState | null = null;
  private _epoch = "";
  private _seq = 0;
  private _term = 0;
  private ring = new PatchRing();
  private lastFlush = 0;
  private lastSnapshotAt = 0;
  private snapshotUrgent = false;
  private saving = false;
  private tickCount = 0;
  private lastPresenceSweep = 0;
  private stopTick: (() => void) | null = null;
  private stopBeat: (() => void) | null = null;
  private stopPresence: (() => void) | null = null;
  private offBus: (() => void) | null = null;
  private pubChain: Promise<void> = Promise.resolve();

  private readonly subs = new Set<ClusterSubscription>();
  private readonly conns = new Map<string, number>(); // token -> このノードの SSE 接続数
  private readonly remote = new Map<string, { at: number; conns: Map<string, number> }>(); // leader 用
  private sentPresence = false;
  private readonly pubCache = new Map<string, string>(); // token -> 公開 ID（フォロワーの viewer attr 用）
  private knownEpoch: string | null = null;
  private maxTerm = 0;
  private readonly warned = new Map<string, number>();

  constructor(opts: ClusterHubOptions) {
    this.o = opts;
    this.tickMs = opts.tickMs ?? C.tickMs;
    this.flushMs = opts.flushMs ?? C.flushMs;
    this.snapshotMs = opts.snapshotMs ?? 5_000;
    this.checkEvery = opts.checkEvery ?? 20;
    this.elector = new LeaderElector({
      lease: opts.backend.lease,
      timers: opts.timers,
      ttlMs: opts.ttlMs,
      onRole: (c) => this.onRole(c),
      onError: (e) => this.warn("lease", "lease operation failed", e),
    });
  }

  // ---- 状態の参照 ----

  get role(): Role {
    return this.elector.role;
  }
  /** リーダーで、かつ復元・新 epoch の準備が済んでいる */
  get isLeader(): boolean {
    return this.eng !== null && this.elector.isLeader;
  }
  get epoch(): string {
    return this._epoch;
  }
  get seq(): number {
    return this._seq;
  }
  get term(): number {
    return this.isLeader ? this._term : 0;
  }
  /** リーダーのみ。フォロワーは null（状態を持たない） */
  get state(): engine.ArenaState | null {
    return this.isLeader ? this.eng : null;
  }
  get subscriberCount(): number {
    return this.subs.size;
  }

  // ---- 起動・停止 ----

  /** Redis に届かなければ reject（起動時に PatchBus を購読できない）。以後の障害は縮退して再試行する */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      this.offBus = await this.o.backend.bus.subscribe((w) => this.onWire(w));
    } catch (e) {
      this.running = false;
      throw e;
    }
    this.stopBeat = this.o.timers.every(() => this.heartbeat(), this.o.heartbeatMs ?? C.heartbeatMs);
    this.stopPresence = this.o.timers.every(() => void this.sendPresence(), this.o.presenceMs ?? 5_000);
    this.elector.start();
  }

  /** graceful 停止。リーダーなら最後の flush と snapshot を保存してからリースを解放する */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.isLeader) {
      try {
        this.flush(this.o.timers.now());
        await this.pubChain;
        await this.saveSnapshot(this.o.timers.now());
      } catch (e) {
        this.warn("stop", "final snapshot failed", e);
      }
    }
    this.stopBeat?.();
    this.stopPresence?.();
    this.stopBeat = this.stopPresence = null;
    this.offBus?.();
    this.offBus = null;
    await this.elector.stop(); // onRole(stopped) で tick 停止
    for (const sub of [...this.subs]) this.unsubscribe(sub);
    await this.pubChain;
  }

  // ---- 役割遷移 ----

  private onRole(c: RoleChange): void {
    if (c.role === "leader") void this.promote(c.term);
    else this.demote();
  }

  private demote(): void {
    this.gen += 1;
    this.stopTick?.();
    this.stopTick = null;
    this.eng = null; // tick / flush / 操作はここで止まる。購読者は維持（以後は PatchBus の中継）
    this.ring = new PatchRing();
    this.remote.clear();
    this.snapshotUrgent = false;
  }

  /** 就任: snapshot から復元 → 新 epoch → PatchLog を新 term でリセット → 空 patch で epoch を通知 → tick 開始 */
  private async promote(term: number): Promise<void> {
    const gen = (this.gen += 1);
    let stored;
    try {
      stored = await this.o.backend.snapshots.load();
    } catch (e) {
      // 読めないだけ（Redis 障害）で空のアリーナを始めると状態を失う。リースを手放して出直す
      this.warn("promote", "snapshot load failed; abdicating", e);
      this.abdicate();
      return;
    }
    if (gen !== this.gen) return;

    let state: engine.ArenaState | null = null;
    let seq = 0;
    if (stored) {
      try {
        const r = restoreArena(stored.data, { rng: this.o.rng, newToken: this.o.newToken });
        state = r.state;
        seq = r.seq;
      } catch (e) {
        this.log("error", "snapshot restore failed; starting an empty arena", e); // 破損は捨てて空で開始（§10）
      }
    }
    state ??= engine.createArena({
      rng: this.o.rng,
      teamLobby: this.o.teamLobby ?? true,
      newToken: this.o.newToken ?? randomUUID,
    });

    let reset = false;
    try {
      reset = await this.o.backend.patches.reset(term);
    } catch (e) {
      this.warn("promote", "patch log reset failed", e);
    }
    if (gen !== this.gen) return;
    if (!reset) {
      this.log("warn", "patch log reset rejected; abdicating");
      this.abdicate();
      return;
    }

    const now = this.o.timers.now();
    this.eng = state;
    this._term = term;
    this._epoch = (this.o.newEpoch ?? defaultEpoch)();
    this._seq = seq;
    this.knownEpoch = this._epoch;
    this.maxTerm = term;
    this.ring = new PatchRing();
    this.lastFlush = now;
    this.lastSnapshotAt = now;
    this.tickCount = 0;
    for (const token of this.conns.keys()) this.recomputeOnline(token);
    this.stopTick = this.o.timers.every(() => this.tick(), this.tickMs);
    this.log("info", `leader term=${term} epoch=${this._epoch} seq=${seq}`);
    this.flush(now, true); // 空 patch: 新 epoch の通知（既存の購読者は epoch 不一致で snapshot を取り直す）
    void this.saveSnapshot(now); // 直後に保存（§6 手順 4）
  }

  /** 就任に失敗したら、リースを解放して出直す */
  private abdicate(): void {
    void (async () => {
      await this.elector.stop();
      if (this.running) this.elector.start();
    })();
  }

  // ---- tick / flush / snapshot（リーダーのみ） ----

  private tick(): void {
    const e = this.eng;
    if (!e || !this.elector.leaseValid) return; // 二重 tick 防止（降格後・リース失効後は動かさない）
    const now = this.o.timers.now();
    try {
      engine.tick(e, now);
      if (!e.teamLobby) driveNpcs(e, now);
      this.tickCount += 1;
      if (this.checkEvery > 0 && this.tickCount % this.checkEvery === 0) {
        const errs = engine.checkInvariants(e);
        if (errs.length > 0) this.log("error", `invariant violation: ${errs.slice(0, 5).join(" / ")}`);
      }
      if (engine.hasChanges(e) && now - this.lastFlush >= this.flushMs) this.flush(now);
      if (now - this.lastPresenceSweep >= 1_000) this.sweepPresence(now);
      const due = now - this.lastSnapshotAt >= this.snapshotMs;
      const urgent = this.snapshotUrgent && now - this.lastSnapshotAt >= this.flushMs;
      if (!this.saving && (due || urgent)) {
        this.flush(now); // journal を空にしてから保存する
        void this.saveSnapshot(now);
      }
    } catch (err) {
      this.warn("tick", "tick failed", err); // 1 回の失敗でループを止めない
    }
  }

  /** 溜まった変更を 1 patch にして seq を進め、PatchLog / PatchBus / ローカル購読者へ配る */
  private flush(now: number, force = false): PatchRecord | null {
    const e = this.eng;
    if (!e) return null;
    let ch = engine.takeChanges(e);
    this.lastFlush = now;
    if (!ch) {
      if (!force) return null;
      ch = { ops: [], attrOps: [], events: [] };
    }
    this._seq += 1;
    const rec = buildPatchRecord(ch, this._seq, this._epoch, e, now);
    this.ring.push(rec);
    const wire = toWire(rec, this._epoch, this._term);
    this.enqueuePublish(wire);
    this.deliver(wire, rec);
    return rec;
  }

  /** 追記 → publish を順序どおりに。追記が拒否（fencing）されたら publish しない */
  private enqueuePublish(w: WirePatch): void {
    this.pubChain = this.pubChain
      .then(async () => {
        if (!(await this.o.backend.patches.append(w))) {
          this.warn("append", "patch append rejected (fenced or out of order)");
          return;
        }
        await this.o.backend.bus.publish(w);
      })
      .catch((e) => this.warn("publish", "patch publish failed", e)); // フォロワーは欠番を検知して snapshot を取り直す
  }

  private async saveSnapshot(now: number): Promise<void> {
    const e = this.eng;
    if (!e || this.saving || engine.hasChanges(e)) return;
    this.snapshotUrgent = false;
    this.lastSnapshotAt = now;
    this.saving = true;
    try {
      const data = serializeArena(e, { epoch: this._epoch, seq: this._seq, at: now });
      const ok = await this.o.backend.snapshots.save({
        epoch: this._epoch,
        seq: this._seq,
        term: this._term,
        savedAt: now,
        data,
      });
      if (!ok) this.warn("snapshot", "snapshot save rejected (fenced)");
    } catch (err) {
      this.warn("snapshot", "snapshot save failed", err); // tick は止めない
    } finally {
      this.saving = false;
    }
  }

  // ---- 操作 ----

  /** リーダーが受け付ける操作（フォロワーからの転送先）。リーダーでなければ ClusterError */
  readonly serve: LeaderOps = {
    join: async (token, name) => {
      const e = this.ready();
      const r = engine.join(e, token, this.o.timers.now(), name);
      if (r.ok) this.snapshotUrgent = true;
      return r;
    },
    move: async (token, x, y) => {
      const e = this.ready();
      const now = this.o.timers.now();
      engine.tick(e, now);
      const r = engine.move(e, token, x, y, now);
      return r.ok ? { ...r, seq: this._seq } : r;
    },
    dir: async (token, dx, dy) => {
      const e = this.ready();
      const now = this.o.timers.now();
      engine.tick(e, now);
      const r = engine.setDir(e, token, dx, dy, now);
      return r.ok ? { ...r, seq: this._seq } : r;
    },
    hand: async (token, hand) => {
      const e = this.ready();
      return engine.chooseHand(e, token, hand, this.o.timers.now());
    },
    loadout: async (token, attr) => {
      const e = this.ready();
      const now = this.o.timers.now();
      engine.tick(e, now);
      return engine.setLoadout(e, token, attr, now);
    },
    leave: async (token) => {
      const e = this.ready();
      const r = engine.leave(e, token, this.o.timers.now());
      if (r) this.snapshotUrgent = true;
      return r;
    },
    snapshot: async (viewerToken) => this.localSnapshot(viewerToken),
    presence: async (nodeId, conns) => {
      this.ready();
      this.applyPresence(nodeId, conns);
    },
  };

  private ready(): engine.ArenaState {
    if (!this.eng || !this.elector.leaseValid) throw new ClusterError(`${this.o.nodeId} is not the leader`);
    return this.eng;
  }

  async join(token: string | undefined, name?: unknown): Promise<engine.JoinResult> {
    const r = await this.dispatch((ops) => ops.join(token, name));
    if (r.ok) this.cachePub(r.token, r.pub);
    return r;
  }
  move(token: string, x: number, y: number): Promise<engine.MoveResult & { seq?: number }> {
    return this.dispatch((ops) => ops.move(token, x, y));
  }
  dir(token: string, dx: number, dy: number): Promise<engine.MoveResult & { seq?: number }> {
    return this.dispatch((ops) => ops.dir(token, dx, dy));
  }
  hand(token: string, hand: unknown): Promise<boolean> {
    return this.dispatch((ops) => ops.hand(token, hand));
  }
  loadout(token: string, attr: unknown): Promise<engine.MoveResult> {
    return this.dispatch((ops) => ops.loadout(token, attr));
  }
  async leave(token: string): Promise<boolean> {
    const r = await this.dispatch((ops) => ops.leave(token));
    this.pubCache.delete(token);
    return r;
  }
  /** viewer 別 snapshot（`/state` 相当）。フォロワーはリーダーから取得する */
  async snapshotFor(token: string | null): Promise<LeaderSnapshot> {
    const s = await this.dispatch((ops) => ops.snapshot(token));
    if (token && s.state.you) this.cachePub(token, s.state.you);
    return s;
  }

  /** リーダーならローカル、フォロワーなら LeaderClient 経由。転送先が古ければ 1 回だけ引き直す */
  private async dispatch<T>(f: (ops: LeaderOps) => Promise<T>): Promise<T> {
    if (this.isLeader) return f(this.serve);
    if (this.elector.isLeader) throw new ClusterError("leader is starting");
    let to: LeaseInfo | null = this.elector.leader;
    try {
      to ??= await this.o.backend.lease.current();
    } catch (e) {
      throw new ClusterError(`leader lookup failed: ${e instanceof Error ? e.message : e}`);
    }
    if (!to) throw new ClusterError("no leader");
    if (to.nodeId === this.o.nodeId) throw new ClusterError("leader is starting");
    try {
      return await f(this.o.client.to(to));
    } catch (e) {
      if (!(e instanceof ClusterError)) throw e;
      let cur: LeaseInfo | null = null;
      try {
        cur = await this.o.backend.lease.current();
      } catch {
        /* 元のエラーを返す */
      }
      if (cur && cur.nodeId === this.o.nodeId && this.isLeader) return f(this.serve);
      if (cur && cur.nodeId !== to.nodeId && cur.nodeId !== this.o.nodeId) return f(this.o.client.to(cur));
      throw e;
    }
  }

  private localSnapshot(viewerToken: string | null): LeaderSnapshot {
    const e = this.ready();
    const now = this.o.timers.now();
    engine.tick(e, now);
    this.flush(now); // snapshot と seq を一致させる
    return { type: "snapshot", epoch: this._epoch, seq: this._seq, state: makeSnapshot(e, viewerToken, now) };
  }

  private cachePub(token: string, pub: string): void {
    if (this.pubCache.size >= PUB_CACHE_MAX) this.pubCache.delete(this.pubCache.keys().next().value as string);
    this.pubCache.set(token, pub);
  }

  // ---- SSE ----

  /**
   * 購読開始。Last-Event-ID が再生可能なら差分、不可なら snapshot を送る。
   * リーダー不在・転送失敗は ClusterError（503 相当。何も書かずに閉じる）。
   */
  async subscribe(token: string | null, lastEventId: string | null, sink: Sink): Promise<ClusterSubscription> {
    const sub: ClusterSubscription = {
      token,
      pub: null,
      sink,
      strikes: 0,
      closed: false,
      epoch: null,
      seq: 0,
      syncing: true,
      buffer: [],
      stale: false,
    };
    if (this.isLeader) return this.subscribeLocal(sub, lastEventId);
    this.subs.add(sub); // 先に購読（buffer 開始）してから snapshot / 再生を取る
    this.addConn(sub);
    try {
      if (!(await this.replayRemote(sub, lastEventId))) await this.syncSub(sub, true);
    } catch (e) {
      this.unsubscribe(sub);
      throw e;
    }
    return sub;
  }

  private subscribeLocal(sub: ClusterSubscription, lastEventId: string | null): ClusterSubscription {
    const e = this.ready();
    const now = this.o.timers.now();
    const player = sub.token ? e.players.get(sub.token) : undefined;
    sub.token = player ? sub.token : null;
    sub.pub = player ? player.pub : null;
    this.addConn(sub);
    engine.tick(e, now);
    this.flush(now);
    const after = parseLastEventId(lastEventId, this._epoch);
    const replay = after === null ? null : this.ring.since(after, this._seq);
    if (replay === null) {
      const snap = makeSnapshot(e, sub.token, now);
      this.write(sub, "retry: 2000\n\n");
      this.write(sub, sseFrame(`${this._epoch}-${this._seq}`, { type: "snapshot", seq: this._seq, state: snap }));
    } else {
      for (const rec of replay) this.write(sub, frameFor(rec, this._epoch, sub.pub));
    }
    sub.epoch = this._epoch;
    sub.seq = this._seq;
    sub.syncing = false;
    if (!sub.closed) this.subs.add(sub);
    return sub;
  }

  /** フォロワーの差分再生: 既知 epoch と一致し PatchLog が連続再生できるときだけ。true なら完了 */
  private async replayRemote(sub: ClusterSubscription, lastEventId: string | null): Promise<boolean> {
    const epoch = this.knownEpoch;
    if (!epoch) return false;
    const after = parseLastEventId(lastEventId, epoch);
    if (after === null) return false;
    const token = sub.token;
    if (token && !this.pubCache.has(token)) return false; // viewer の公開 ID が分からない → snapshot で引く
    sub.pub = token ? (this.pubCache.get(token) ?? null) : null;
    let recs: WirePatch[] | null;
    try {
      recs = await this.o.backend.patches.since(after);
    } catch {
      return false;
    }
    if (sub.closed) return true;
    if (!recs || recs.some((r) => r.epoch !== epoch)) return false;
    sub.epoch = epoch;
    sub.seq = after;
    for (const w of recs) {
      if (w.seq !== sub.seq + 1) return false;
      this.write(sub, frameFor(toRecord(w), w.epoch, sub.pub));
      sub.seq = w.seq;
    }
    if (!this.drain(sub)) return false;
    sub.syncing = false;
    return true;
  }

  /** snapshot を取得して送り、取得中にバッファした patch のうち後続のものを適用する */
  private async syncSub(sub: ClusterSubscription, initial: boolean): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (sub.closed) return;
      const snap = await this.dispatch((ops) => ops.snapshot(sub.token));
      if (sub.closed) return;
      if (initial && attempt === 0) this.write(sub, "retry: 2000\n\n");
      this.write(sub, sseFrame(`${snap.epoch}-${snap.seq}`, { type: "snapshot", seq: snap.seq, state: snap.state }));
      sub.epoch = snap.epoch;
      sub.seq = snap.seq;
      sub.pub = snap.state.you;
      this.knownEpoch = snap.epoch;
      if (sub.token) {
        if (snap.state.you) this.cachePub(sub.token, snap.state.you);
        else this.pubCache.delete(sub.token);
      }
      if (this.drain(sub)) {
        sub.syncing = false;
        return;
      }
    }
    throw new ClusterError("could not synchronize the stream");
  }

  /**
   * バッファした patch を順に送る。epoch が違う・欠番があれば false（snapshot の取り直しが必要）。
   * バッファは常に空にする: 取り直す snapshot は、バッファ済みの patch より後の seq を含むため。
   */
  private drain(sub: ClusterSubscription): boolean {
    const buf = sub.buffer.sort((a, b) => a.seq - b.seq);
    sub.buffer = [];
    const stale = sub.stale;
    sub.stale = false;
    if (stale) return false;
    for (const w of buf) {
      if (w.epoch !== sub.epoch) return false;
      if (w.seq <= sub.seq) continue;
      if (w.seq !== sub.seq + 1) return false;
      this.write(sub, frameFor(toRecord(w), w.epoch, sub.pub));
      sub.seq = w.seq;
    }
    return true;
  }

  /** PatchBus から届いた patch。旧リーダー（term が小さい）の遅延配信は捨てる */
  private onWire(w: WirePatch): void {
    if (w.term < this.maxTerm) return;
    if (this.eng && w.term === this._term && w.epoch === this._epoch) return; // 自分が流した patch のエコー
    this.maxTerm = w.term;
    this.knownEpoch = w.epoch;
    this.deliver(w);
  }

  /** WirePatch を購読者へ。リーダーの flush とフォロワーの中継で同じ経路（frameFor）を通す */
  private deliver(w: WirePatch, rec?: PatchRecord): void {
    let record = rec;
    for (const sub of [...this.subs]) {
      if (sub.closed) continue;
      if (sub.syncing) {
        if (sub.buffer.length < BUFFER_MAX) sub.buffer.push(w);
        else sub.stale = true;
        continue;
      }
      if (w.epoch === sub.epoch && w.seq <= sub.seq) continue; // 重複（エコー・再配信）
      if (w.epoch !== sub.epoch || w.seq !== sub.seq + 1) {
        this.resync(sub, w); // 新 epoch（リーダー交代）または欠番 → snapshot を取り直す
        continue;
      }
      record ??= toRecord(w);
      this.write(sub, frameFor(record, w.epoch, sub.pub));
      sub.seq = w.seq;
    }
  }

  private resync(sub: ClusterSubscription, trigger: WirePatch): void {
    sub.syncing = true;
    sub.buffer = [trigger];
    this.syncSub(sub, false).catch((e) => {
      this.warn("resync", "stream resync failed; closing for client reconnect", e);
      this.unsubscribe(sub); // クライアントは再接続して snapshot から復帰する
    });
  }

  unsubscribe(sub: ClusterSubscription): void {
    this.subs.delete(sub);
    if (sub.closed) return;
    sub.closed = true;
    this.removeConn(sub);
    try {
      sub.sink.close();
    } catch {
      /* すでに閉じている */
    }
  }

  private write(sub: ClusterSubscription, chunk: string): void {
    if (sub.closed) return;
    const ds = sub.sink.desiredSize();
    if (ds !== null && ds <= 0) {
      sub.strikes += 1;
      if (sub.strikes >= C.backpressureStrikes) {
        this.unsubscribe(sub); // クライアントは自動再接続し snapshot から復帰する
        return;
      }
    } else {
      sub.strikes = 0;
    }
    try {
      sub.sink.send(chunk);
    } catch {
      this.unsubscribe(sub);
    }
  }

  private heartbeat(): void {
    for (const sub of [...this.subs]) if (!sub.syncing) this.write(sub, ": hb\n\n");
  }

  // ---- online / presence（§7） ----

  private addConn(sub: ClusterSubscription): void {
    if (!sub.token) return;
    this.conns.set(sub.token, (this.conns.get(sub.token) ?? 0) + 1);
    this.connChanged(sub.token);
  }

  private removeConn(sub: ClusterSubscription): void {
    if (!sub.token) return;
    const n = (this.conns.get(sub.token) ?? 1) - 1;
    if (n <= 0) this.conns.delete(sub.token);
    else this.conns.set(sub.token, n);
    this.connChanged(sub.token);
  }

  private connChanged(token: string): void {
    if (this.eng) this.recomputeOnline(token);
    else void this.sendPresence();
  }

  /** 自ノードの接続 + 各フォロワーの報告のいずれかがあれば online */
  private recomputeOnline(token: string): void {
    const e = this.eng;
    if (!e) return;
    let on = (this.conns.get(token) ?? 0) > 0;
    for (const r of this.remote.values()) if ((r.conns.get(token) ?? 0) > 0) on = true;
    engine.setOnline(e, token, on);
  }

  private applyPresence(nodeId: string, conns: Record<string, number>): void {
    const prev = this.remote.get(nodeId);
    const next = new Map(Object.entries(conns).filter(([, n]) => n > 0));
    this.remote.set(nodeId, { at: this.o.timers.now(), conns: next });
    for (const t of new Set([...(prev?.conns.keys() ?? []), ...next.keys()])) this.recomputeOnline(t);
  }

  /** 一定時間沈黙したノードの接続数を破棄する */
  private sweepPresence(now: number): void {
    this.lastPresenceSweep = now;
    for (const [id, r] of [...this.remote]) {
      if (now - r.at <= PRESENCE_TTL_MS) continue;
      this.remote.delete(id);
      for (const t of r.conns.keys()) this.recomputeOnline(t);
    }
  }

  private async sendPresence(): Promise<void> {
    if (!this.running || this.eng || this.elector.isLeader) return;
    if (this.conns.size === 0 && !this.sentPresence) return;
    const conns = Object.fromEntries(this.conns);
    try {
      await this.dispatch((ops) => ops.presence(this.o.nodeId, conns));
      this.sentPresence = this.conns.size > 0;
    } catch (e) {
      this.warn("presence", "presence report failed", e);
    }
  }

  // ---- ログ ----

  private log(level: LogLevel, msg: string, err?: unknown): void {
    if (this.o.log) return this.o.log(level, msg, err);
    const text = `[arena:${this.o.nodeId}] ${msg}${err ? `: ${err instanceof Error ? err.message : String(err)}` : ""}`;
    if (level === "error") console.error(text);
    else if (level === "warn") console.warn(text);
    else console.log(text);
  }

  /** 障害時に 10Hz でログが溢れないよう、種類ごとに 5 秒に 1 回 */
  private warn(kind: string, msg: string, err?: unknown): void {
    const now = this.o.timers.now();
    const last = this.warned.get(kind);
    if (last !== undefined && now - last < 5_000) return;
    this.warned.set(kind, now);
    this.log("warn", msg, err);
  }
}
