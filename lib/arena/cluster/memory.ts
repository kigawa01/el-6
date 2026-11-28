// テスト用のインメモリ実装。1 つの MemoryBackend を複数ノードで共有して Redis 1 台を模す。
// 時計は注入できる（ManualClock）。実 Redis・実タイマーには触れない。

import type {
  Lease,
  LeaseInfo,
  PatchBus,
  PatchLog,
  SnapshotStore,
  StoredSnapshot,
  Timers,
  WirePatch,
} from "./types";

/** 手動で進める時計。タイマーは advance で期限順に発火する */
export class ManualClock implements Timers {
  private t: number;
  private nextId = 1;
  private timers = new Map<number, { fn: () => void; ms: number; at: number }>();

  constructor(start = 0) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  every(fn: () => void, ms: number): () => void {
    const id = this.nextId++;
    this.timers.set(id, { fn, ms, at: this.t + ms });
    return () => {
      this.timers.delete(id);
    };
  }

  get timerCount(): number {
    return this.timers.size;
  }

  /** 時刻だけ進める（タイマーは発火しない）。リース失効の再現用 */
  set(to: number): void {
    this.t = to;
  }

  /** 時刻を進め、その間に期限が来たタイマーを順に発火する。非同期コールバックは flush で待つ */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      let nextId = -1;
      let nextAt = Infinity;
      for (const [id, tm] of this.timers) {
        if (tm.at <= target && tm.at < nextAt) {
          nextAt = tm.at;
          nextId = id;
        }
      }
      if (nextId < 0) break;
      const tm = this.timers.get(nextId)!;
      this.t = Math.max(this.t, tm.at);
      tm.at += tm.ms;
      tm.fn();
      await flush();
    }
    this.t = target;
  }
}

/** マイクロタスク / 即時キューを流して、未解決の Promise 連鎖を進める */
export function flush(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

interface LeaseRecord extends LeaseInfo {
  expiresAt: number;
}

export interface MemoryBackendOptions {
  /** 保存する patch の最大件数（Stream の MAXLEN 相当） */
  maxPatches?: number;
}

export class MemoryBackend {
  /** true の間はすべての操作が reject する（Redis 障害の再現） */
  down = false;

  readonly snapshots: SnapshotStore;
  readonly patches: PatchLog;
  readonly bus: PatchBus;

  private leaseRec: LeaseRecord | null = null;
  private termCounter = 0;
  private listeners = new Map<string, Set<() => void>>(); // nodeId -> onLost
  private snap: StoredSnapshot | null = null;
  private log: WirePatch[] = [];
  private logTerm = 0;
  private handlers = new Set<(rec: WirePatch) => void>();
  private readonly maxPatches: number;

  constructor(
    readonly clock: Timers,
    opts: MemoryBackendOptions = {},
  ) {
    this.maxPatches = opts.maxPatches ?? 1000;
    this.snapshots = {
      save: async (s) => {
        this.check();
        const cur = this.snap;
        if (cur && (s.term < cur.term || (s.term === cur.term && s.seq < cur.seq))) return false;
        this.snap = { ...s, data: s.data.slice() };
        return true;
      },
      load: async () => {
        this.check();
        return this.snap ? { ...this.snap, data: this.snap.data.slice() } : null;
      },
    };
    this.patches = {
      append: async (rec) => {
        this.check();
        if (rec.term < this.logTerm) return false;
        const last = this.log.length ? this.log[this.log.length - 1].seq : null;
        // 新リーダーも snapshot + ログ再生で末尾まで復元してから続きを書くので、seq は常に連続する
        if (last !== null && rec.seq !== last + 1) return false;
        this.logTerm = rec.term;
        this.log.push(structuredClone(rec));
        while (this.log.length > this.maxPatches) this.log.shift();
        return true;
      },
      since: async (afterSeq) => {
        this.check();
        const last = this.log.length ? this.log[this.log.length - 1].seq : 0;
        if (afterSeq === last) return [];
        if (afterSeq > last || afterSeq < 0 || this.log.length === 0) return null;
        if (afterSeq < this.log[0].seq - 1) return null;
        return this.log.filter((r) => r.seq > afterSeq).map((r) => structuredClone(r));
      },
      lastSeq: async () => {
        this.check();
        return this.log.length ? this.log[this.log.length - 1].seq : 0;
      },
      reset: async (term) => {
        this.check();
        if (term < this.logTerm) return false;
        this.log = [];
        this.logTerm = term;
        return true;
      },
    };
    this.bus = {
      publish: async (rec) => {
        this.check();
        for (const h of [...this.handlers]) {
          try {
            h(structuredClone(rec));
          } catch {
            /* 購読側の失敗は配信に影響させない */
          }
        }
      },
      subscribe: async (handler) => {
        this.check();
        this.handlers.add(handler);
        return () => {
          this.handlers.delete(handler);
        };
      },
    };
  }

  /** ノード 1 台分のリース（Lease は nodeId / url に束縛される） */
  lease(nodeId: string, url = `http://${nodeId}:3000`): Lease {
    return {
      acquire: async (ttlMs) => {
        this.check();
        const now = this.clock.now();
        const cur = this.leaseRec;
        if (cur && cur.expiresAt > now) {
          if (cur.nodeId !== nodeId) return null;
          cur.expiresAt = now + ttlMs;
          return { nodeId: cur.nodeId, url: cur.url, term: cur.term };
        }
        this.termCounter += 1;
        this.leaseRec = { nodeId, url, term: this.termCounter, expiresAt: now + ttlMs };
        return { nodeId, url, term: this.termCounter };
      },
      renew: async (ttlMs) => {
        this.check();
        const now = this.clock.now();
        const cur = this.leaseRec;
        if (cur && cur.nodeId === nodeId && cur.expiresAt > now) {
          cur.expiresAt = now + ttlMs;
          return true;
        }
        this.fireLost(nodeId);
        return false;
      },
      release: async () => {
        this.check();
        if (this.leaseRec && this.leaseRec.nodeId === nodeId) this.leaseRec = null;
      },
      onLost: (cb) => {
        let set = this.listeners.get(nodeId);
        if (!set) this.listeners.set(nodeId, (set = new Set()));
        set.add(cb);
        return () => {
          set.delete(cb);
        };
      },
      current: async () => {
        this.check();
        const cur = this.leaseRec;
        if (!cur || cur.expiresAt <= this.clock.now()) return null;
        return { nodeId: cur.nodeId, url: cur.url, term: cur.term };
      },
    };
  }

  private fireLost(nodeId: string): void {
    for (const cb of [...(this.listeners.get(nodeId) ?? [])]) cb();
  }

  private check(): void {
    if (this.down) throw new Error("backend down");
  }
}
