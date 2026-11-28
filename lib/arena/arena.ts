// アリーナのシングルトン。状態保持・20Hz tick・patch 配信・購読者管理を担う。
// Node は単一スレッド。ハンドラ内の同期処理は原子的なので、await の後に状態を触らない。

import { randomUUID } from "node:crypto";
import { CONFIG as C } from "./config";
import * as engine from "./engine";
import { driveNpcs } from "./npc";
import { persistEnabled, savePersistedArena } from "./persist";
import {
  PatchRing,
  buildPatchRecord,
  frameFor,
  heartbeatFrame,
  makeSnapshot,
  parseLastEventId,
  sseFrame,
  type PatchRecord,
} from "./protocol";
import type { ServerMessage, Snapshot } from "./types";

/** SSE 出力先の抽象。route では ReadableStreamDefaultController に結ぶ */
export interface Sink {
  send(chunk: string): void;
  /** controller.desiredSize。取得できなければ null */
  desiredSize(): number | null;
  close(): void;
}

export interface Subscription {
  token: string | null;
  pub: string | null;
  sink: Sink;
  strikes: number;
  closed: boolean;
}

export interface HubOptions {
  rng?: () => number;
  newToken?: () => string;
  epoch?: string;
  /** 復元した状態で開始する（Redis から読み込んだもの） */
  seed?: engine.ArenaState;
  /** 不変条件の自己診断を何 tick ごとに行うか（0 で無効） */
  checkEvery?: number;
}

export class ArenaHub {
  readonly state: engine.ArenaState;
  readonly epoch: string;
  seq = 0;
  readonly ring = new PatchRing();
  private subs = new Set<Subscription>();
  private conns = new Map<string, number>(); // token -> 接続数
  private lastFlush = 0;
  private lastBeat = 0;
  private tickCount = 0;
  private readonly checkEvery: number;

  constructor(opts: HubOptions & { teamLobby?: boolean } = {}) {
    const teamLobby = opts.teamLobby === true;
    // 保存状態のモードが違うと枠数（19+王様 / 19）が食い違い不整合になるため復元しない
    const seed = opts.seed && opts.seed.teamLobby === teamLobby ? opts.seed : undefined;
    this.state =
      seed ??
      engine.createArena({
        rng: opts.rng,
        teamLobby,
        newToken: opts.newToken ?? randomUUID,
      });
    this.epoch = opts.epoch ?? Date.now().toString(36);
    this.checkEvery = opts.checkEvery ?? 20;
  }

  get subscriberCount(): number {
    return this.subs.size;
  }

  // ---- 操作（すべて同期） ----

  join(token: string | undefined, now: number, name?: unknown): engine.JoinResult {
    return engine.join(this.state, token, now, name);
  }

  leave(token: string, now: number): boolean {
    return engine.leave(this.state, token, now);
  }

  /** リザルト画面から次のゲーム準備へ（待ち時間を飛ばす） */
  nextGame(token: string | undefined, now: number): boolean {
    return engine.nextGame(this.state, token, now);
  }

  move(
    token: string,
    x: number,
    y: number,
    now: number,
  ): engine.MoveResult & { seq?: number } {
    // 直前までの時間経過（復活・フェーズ）を反映してから判定する
    engine.tick(this.state, now);
    const r = engine.move(this.state, token, x, y, now);
    return r.ok ? { ...r, seq: this.seq } : r;
  }

  /** 復活待ち中の属性の変更（次回復活に反映） */
  setLoadout(token: string, attr: unknown, now: number): engine.MoveResult {
    engine.tick(this.state, now);
    return engine.setLoadout(this.state, token, attr, now);
  }

  // ---- 配信 ----

  tick(now: number): void {
    engine.tick(this.state, now);
    // 旧モードの NPC 補充（teamLobby では engine 側のボットが埋める）
    if (!this.state.teamLobby) driveNpcs(this.state, now);
    this.tickCount += 1;
    if (this.checkEvery > 0 && this.tickCount % this.checkEvery === 0) {
      const errs = engine.checkInvariants(this.state);
      if (errs.length > 0) console.error("[arena] invariant violation:", errs.slice(0, 5));
    }
    if (engine.hasChanges(this.state) && now - this.lastFlush >= C.flushMs) {
      this.flush(now);
    }
    if (now - this.lastBeat >= C.heartbeatMs) {
      this.lastBeat = now;
      for (const sub of [...this.subs]) this.write(sub, heartbeatFrame(now));
    }
  }

  /** 溜まった変更を 1 patch にして seq を進め、リングと購読者へ配る */
  flush(now: number): PatchRecord | null {
    const ch = engine.takeChanges(this.state);
    this.lastFlush = now;
    if (!ch) return null;
    this.seq += 1;
    const rec = buildPatchRecord(ch, this.seq, this.epoch, this.state, now);
    this.ring.push(rec);
    for (const sub of [...this.subs]) {
      this.write(sub, frameFor(rec, this.epoch, sub.pub));
    }
    return rec;
  }

  snapshotFor(token: string | null, now: number): ServerMessage & { type: "snapshot" } {
    engine.tick(this.state, now);
    this.flush(now); // snapshot と seq を一致させる（未配信の変更を取り込む）
    const state: Snapshot = makeSnapshot(this.state, token, now);
    return { type: "snapshot", seq: this.seq, epoch: this.epoch, state };
  }

  /** 購読開始。Last-Event-ID が再生可能なら差分、不可なら snapshot を送る */
  subscribe(token: string | null, lastEventId: string | null, sink: Sink, now: number): Subscription {
    const player = token ? this.state.players.get(token) : undefined;
    const sub: Subscription = {
      token: player ? token : null,
      pub: player ? player.pub : null,
      sink,
      strikes: 0,
      closed: false,
    };
    if (sub.token) {
      const n = (this.conns.get(sub.token) ?? 0) + 1;
      this.conns.set(sub.token, n);
      engine.setOnline(this.state, sub.token, true);
    }
    engine.tick(this.state, now);
    this.flush(now);

    // 再接続間隔。リーダー交代中は後続の Pod が 503 を返すことがあるので短めにして素早く戻す。
    // EventSource は 503 を受けると自動再接続しないため、クライアント側でも開き直す。
    this.write(sub, "retry: 1000\n\n");
    const after = parseLastEventId(lastEventId, this.epoch);
    const replay = after === null ? null : this.ring.since(after, this.seq);
    if (replay === null) {
      const snap = makeSnapshot(this.state, sub.token, now);
      this.write(sub, sseFrame(`${this.epoch}-${this.seq}`, {
        type: "snapshot",
        seq: this.seq,
        epoch: this.epoch,
        state: snap,
      }));
    } else {
      for (const rec of replay) this.write(sub, frameFor(rec, this.epoch, sub.pub));
    }
    if (!sub.closed) this.subs.add(sub);
    return sub;
  }

  unsubscribe(sub: Subscription): void {
    if (sub.closed) {
      this.subs.delete(sub);
      return;
    }
    sub.closed = true;
    this.subs.delete(sub);
    if (sub.token) {
      const n = (this.conns.get(sub.token) ?? 1) - 1;
      if (n <= 0) {
        this.conns.delete(sub.token);
        engine.setOnline(this.state, sub.token, false);
      } else {
        this.conns.set(sub.token, n);
      }
    }
    try {
      sub.sink.close();
    } catch {
      /* すでに閉じている */
    }
  }

  /**
   * 全購読を閉じる。リーダーを降りた Pod が古い SSE を開いたままにすると、
   * クライアントが再接続せず盤面が固まるため、降格・停止時に呼ぶ。
   */
  closeAll(): void {
    for (const sub of [...this.subs]) this.unsubscribe(sub);
  }

  private write(sub: Subscription, chunk: string): void {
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
}

// ---- globalThis シングルトン（HMR・route ごとのバンドル分割でも 1 つ） ----

interface Holder {
  hub: ArenaHub;
  timer: ReturnType<typeof setInterval>;
}
const g = globalThis as unknown as { __arena?: Holder };

// ---- リーダー限定の保存 ----
// cluster から setArenaLeaderId で自分の ID を設定される。null の間は保存しない。
let leaderId: string | null = null;
let saveInFlight: Promise<void> | null = null;
let saveQueued = false;

export function setArenaLeaderId(id: string | null): void {
  leaderId = id;
}

/** 保存を直列化し、保存中に状態が変わったら最新で 1 回だけ追いかける */
function requestPersist(s: engine.ArenaState): void {
  if (leaderId === null) return;
  if (saveInFlight) {
    saveQueued = true;
    return;
  }
  saveInFlight = (async () => {
    do {
      saveQueued = false;
      await savePersistedArena(s, { leaderId });
    } while (saveQueued);
    saveInFlight = null;
  })();
}

export function getArena(): ArenaHub {
  if (!g.__arena) {
    const hub = new ArenaHub({ teamLobby: true, seed: takeSeed() });
    let lastSave = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      try {
        hub.tick(now);
      } catch (e) {
        console.error("[arena] tick failed:", e instanceof Error ? e.message : e);
      }
      if (persistEnabled() && now - lastSave >= C.persistMs) {
        lastSave = now;
        requestPersist(hub.state);
      }
    }, C.tickMs);
    timer.unref?.();
    g.__arena = { hub, timer };
  }
  return g.__arena.hub;
}

/** instrumentation が起動時に置いた復元用の状態を取り出す（1 回だけ） */
function takeSeed(): engine.ArenaState | undefined {
  const holder = globalThis as unknown as { __arenaSeed?: engine.ArenaState };
  const seed = holder.__arenaSeed;
  holder.__arenaSeed = undefined;
  return seed;
}

/** 今すぐ状態を保存する（SIGTERM 時の最終保存用） */
export async function saveNow(): Promise<boolean> {
  const hub = g.__arena?.hub;
  if (!hub || leaderId === null) return false;
  if (saveInFlight) await saveInFlight;
  return savePersistedArena(hub.state, { leaderId });
}

/** tick を止めてハブを捨てる（リーダーを降りたとき） */
export function stopArena(): void {
  if (!g.__arena) return;
  clearInterval(g.__arena.timer);
  // 開いたままの SSE を閉じ、クライアントを新しいリーダーへ再接続させる
  g.__arena.hub.closeAll();
  g.__arena = undefined;
}
