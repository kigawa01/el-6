// Redis 実装（フェーズ B）。MemoryBackend と同じ契約（Lease / SnapshotStore / PatchLog / PatchBus / Timers）。
// 原子性が要る操作はすべて Lua（ioredis の defineCommand: EVALSHA + NOSCRIPT 時の自動 EVAL）。
// 接続失敗・コマンド失敗は例外を投げる。リトライ/縮退は呼び出し側（LeaderElector 等）の責務。
// ログ・例外メッセージに URL（認証情報を含み得る）は出さない。

import { Redis } from "ioredis";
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

export interface RedisBackendOptions {
  url: string;
  /** すべてのキー / チャンネル名の先頭に付ける（テストの分離用）。既定は空 */
  keyPrefix?: string;
  /** このノードの識別子（リース値） */
  nodeId: string;
  /** フォロワーが内部 API を叩く先（`arena:leader-url`） */
  leaderUrl: string;
  /** リース TTL の既定値（ms）。Lease.acquire / renew は呼び出し時に ttlMs を渡す */
  ttlMs?: number;
  timers?: Timers;
  /** Stream の MAXLEN ~（既定 1000） */
  maxPatches?: number;
  /** 個々のコマンドのタイムアウト（ms、既定 2000）。ハングした Redis を失敗として扱う */
  commandTimeoutMs?: number;
}

export const DEFAULT_TTL_MS = 5_000;
const DEFAULT_MAX_PATCHES = 1000;

export const realTimers: Timers = {
  now: () => Date.now(),
  every: (fn, ms) => {
    const id = setInterval(fn, ms);
    id.unref?.();
    return () => clearInterval(id);
  },
};

// ---- Lua（KEYS / ARGV の意味は各スクリプト先頭のコメント） ----

/** KEYS: leader, leader-url, term / ARGV: nodeId, url, ttlMs → 0=他者が保持 / それ以外=term */
const ACQUIRE = `
local cur = redis.call('GET', KEYS[1])
if cur then
  if cur ~= ARGV[1] then return 0 end
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
  return tonumber(redis.call('GET', KEYS[3]) or '0')
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return redis.call('INCR', KEYS[3])
`;

/** KEYS: leader, leader-url / ARGV: nodeId, ttlMs → 1=延長 / 0=自分の値ではない */
const RENEW = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  redis.call('PEXPIRE', KEYS[2], ARGV[2])
  return 1
end
return 0
`;

/** KEYS: leader, leader-url / ARGV: nodeId → 1=解放 / 0=自分の値ではない */
const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('DEL', KEYS[1], KEYS[2])
  return 1
end
return 0
`;

/** KEYS: snapshot / ARGV: data, epoch, seq, term, savedAt → 1=保存 / 0=fencing で拒否 */
const SNAP_SAVE = `
local cur = redis.call('HMGET', KEYS[1], 'term', 'seq')
if cur[1] then
  local ct, cs = tonumber(cur[1]), tonumber(cur[2])
  local t, s = tonumber(ARGV[4]), tonumber(ARGV[3])
  if t < ct or (t == ct and s < cs) then return 0 end
end
redis.call('HSET', KEYS[1], 'data', ARGV[1], 'epoch', ARGV[2], 'seq', ARGV[3], 'term', ARGV[4], 'savedAt', ARGV[5])
return 1
`;

/**
 * KEYS: patches, patches-term / ARGV: seq, term, body, maxLen
 * stream の ID は "<seq>-0"。→ 1=追記 / 0=term が古い・seq が連続しない
 */
const APPEND = `
local ct = tonumber(redis.call('GET', KEYS[2]) or '0')
local term = tonumber(ARGV[2])
if term < ct then return 0 end
local seq = tonumber(ARGV[1])
local last = redis.call('XREVRANGE', KEYS[1], '+', '-', 'COUNT', 1)
if #last > 0 then
  local lastSeq = tonumber(string.match(last[1][1], '^(%d+)-'))
  if seq ~= lastSeq + 1 then return 0 end
end
redis.call('SET', KEYS[2], ARGV[2])
redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[4], ARGV[1] .. '-0', 'term', ARGV[2], 'seq', ARGV[1], 'body', ARGV[3])
return 1
`;

/**
 * KEYS: patches / ARGV: afterSeq → 再生できなければ nil、できれば body の配列（空配列もあり）
 * 判定は MemoryBackend.since と同じ。
 */
const SINCE = `
local after = tonumber(ARGV[1])
local last = redis.call('XREVRANGE', KEYS[1], '+', '-', 'COUNT', 1)
local lastSeq = 0
if #last > 0 then lastSeq = tonumber(string.match(last[1][1], '^(%d+)-')) end
if after == lastSeq then return {} end
if after > lastSeq or after < 0 or #last == 0 then return false end
local first = redis.call('XRANGE', KEYS[1], '-', '+', 'COUNT', 1)
local firstSeq = tonumber(string.match(first[1][1], '^(%d+)-'))
if after < firstSeq - 1 then return false end
local out = {}
local rows = redis.call('XRANGE', KEYS[1], (after + 1) .. '-0', '+')
for i = 1, #rows do
  local f = rows[i][2]
  for j = 1, #f, 2 do
    if f[j] == 'body' then out[#out + 1] = f[j + 1] end
  end
end
return out
`;

/** KEYS: patches, patches-term / ARGV: term → 1=空にした / 0=term が古い。新リーダーが新 epoch 開始時に使う */
const RESET = `
local ct = tonumber(redis.call('GET', KEYS[2]) or '0')
local term = tonumber(ARGV[1])
if term < ct then return 0 end
redis.call('DEL', KEYS[1])
redis.call('SET', KEYS[2], ARGV[1])
return 1
`;

interface Scripts {
  arenaAcquire(...a: (string | number)[]): Promise<number>;
  arenaRenew(...a: (string | number)[]): Promise<number>;
  arenaRelease(...a: (string | number)[]): Promise<number>;
  arenaSnapSave(...a: (string | number | Buffer)[]): Promise<number>;
  arenaAppend(...a: (string | number)[]): Promise<number>;
  arenaSince(...a: (string | number)[]): Promise<string[] | null>;
  arenaReset(...a: (string | number)[]): Promise<number>;
}

function defineScripts(r: Redis): Redis & Scripts {
  r.defineCommand("arenaAcquire", { numberOfKeys: 3, lua: ACQUIRE });
  r.defineCommand("arenaRenew", { numberOfKeys: 2, lua: RENEW });
  r.defineCommand("arenaRelease", { numberOfKeys: 2, lua: RELEASE });
  r.defineCommand("arenaSnapSave", { numberOfKeys: 1, lua: SNAP_SAVE });
  r.defineCommand("arenaAppend", { numberOfKeys: 2, lua: APPEND });
  r.defineCommand("arenaSince", { numberOfKeys: 1, lua: SINCE });
  r.defineCommand("arenaReset", { numberOfKeys: 2, lua: RESET });
  return r as Redis & Scripts;
}

function sanitize(err: unknown): Error {
  const code = (err as { code?: string } | null)?.code;
  return new Error(`redis connect failed${code ? ` (${code})` : ""}`);
}

export class RedisBackend {
  readonly lease: Lease;
  readonly snapshots: SnapshotStore;
  readonly patches: PatchLog;
  readonly bus: PatchBus;
  readonly clock: Timers;
  readonly ttlMs: number;
  readonly nodeId: string;

  private readonly redis: Redis & Scripts;
  private readonly redisBase: Redis;
  private sub: Redis | null = null;
  private subReady: Promise<Redis> | null = null;
  private readonly handlers = new Set<(rec: WirePatch) => void>();
  private readonly lostCbs = new Set<() => void>();
  private closed = false;

  private readonly k: {
    leader: string;
    leaderUrl: string;
    term: string;
    snapshot: string;
    patches: string;
    patchesTerm: string;
    channel: string;
  };

  /** 直接は使わず createRedisBackend を使う（接続済みの client を受け取る） */
  constructor(redis: Redis, opts: Omit<RedisBackendOptions, "url">) {
    this.redis = defineScripts(redis);
    this.clock = opts.timers ?? realTimers;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.nodeId = opts.nodeId;
    const p = opts.keyPrefix ?? "";
    this.k = {
      leader: `${p}arena:leader`,
      leaderUrl: `${p}arena:leader-url`,
      term: `${p}arena:term`,
      snapshot: `${p}arena:snapshot`,
      patches: `${p}arena:patches`,
      patchesTerm: `${p}arena:patches-term`, // fencing 用（Stream が空でも term を覚える）
      channel: `${p}arena:patch`,
    };
    this.redisBase = redis;
    const maxLen = opts.maxPatches ?? DEFAULT_MAX_PATCHES;
    const nodeId = opts.nodeId;
    const url = opts.leaderUrl;
    const k = this.k;
    const r = this.redis;

    this.lease = {
      acquire: async (ttlMs) => {
        const term = Number(await r.arenaAcquire(k.leader, k.leaderUrl, k.term, nodeId, url, ttlMs));
        return term > 0 ? { nodeId, url, term } : null;
      },
      renew: async (ttlMs) => {
        const ok = Number(await r.arenaRenew(k.leader, k.leaderUrl, nodeId, ttlMs)) === 1;
        if (!ok) for (const cb of [...this.lostCbs]) cb();
        return ok;
      },
      release: async () => {
        await r.arenaRelease(k.leader, k.leaderUrl, nodeId);
      },
      onLost: (cb) => {
        this.lostCbs.add(cb);
        return () => {
          this.lostCbs.delete(cb);
        };
      },
      current: async () => {
        const [holder, holderUrl, term] = await r.mget(k.leader, k.leaderUrl, k.term);
        if (!holder) return null;
        return { nodeId: holder, url: holderUrl ?? "", term: Number(term ?? 0) } satisfies LeaseInfo;
      },
    };

    this.snapshots = {
      save: async (s) => {
        const res = await r.arenaSnapSave(
          k.snapshot,
          Buffer.from(s.data.buffer, s.data.byteOffset, s.data.byteLength),
          s.epoch,
          s.seq,
          s.term,
          s.savedAt,
        );
        return Number(res) === 1;
      },
      load: async () => {
        const [data, epoch, seq, term, savedAt] = await r.hmgetBuffer(
          k.snapshot,
          "data",
          "epoch",
          "seq",
          "term",
          "savedAt",
        );
        if (!data || !epoch || !seq || !term || !savedAt) return null;
        return {
          epoch: epoch.toString(),
          seq: Number(seq.toString()),
          term: Number(term.toString()),
          savedAt: Number(savedAt.toString()),
          data: new Uint8Array(data), // Buffer ではなく独立した Uint8Array にする
        } satisfies StoredSnapshot;
      },
    };

    this.patches = {
      append: async (rec) => {
        if (!Number.isInteger(rec.seq) || rec.seq < 1) return false; // stream ID "<seq>-0" は 0-0 を許さない
        const res = await r.arenaAppend(k.patches, k.patchesTerm, rec.seq, rec.term, JSON.stringify(rec), maxLen);
        return Number(res) === 1;
      },
      since: async (afterSeq) => {
        if (!Number.isInteger(afterSeq)) return null;
        const rows = await r.arenaSince(k.patches, afterSeq);
        if (rows === null) return null;
        return rows.map((b) => JSON.parse(b) as WirePatch);
      },
      lastSeq: async () => {
        const last = await r.xrevrange(k.patches, "+", "-", "COUNT", 1);
        if (last.length === 0) return 0;
        return Number(last[0][0].split("-")[0]);
      },
      reset: (term) => this.resetPatches(term),
    };

    this.bus = {
      publish: async (rec) => {
        await r.publish(k.channel, JSON.stringify(rec));
      },
      subscribe: async (handler) => {
        await this.ensureSubscriber();
        this.handlers.add(handler);
        return () => {
          this.handlers.delete(handler);
        };
      },
    };
  }

  /** Pub/Sub 用の別接続（購読中の接続は通常コマンドを使えない）。初回 subscribe で作る */
  private ensureSubscriber(): Promise<Redis> {
    if (this.closed) return Promise.reject(new Error("redis backend closed"));
    if (this.subReady) return this.subReady;
    const sub = this.redisBase.duplicate({ enableOfflineQueue: true });
    sub.on("error", () => {});
    sub.on("message", (_ch: string, msg: string) => {
      let rec: WirePatch;
      try {
        rec = JSON.parse(msg) as WirePatch;
      } catch {
        return; // 壊れた payload は捨てる（patch 全体はログに出さない）
      }
      for (const h of [...this.handlers]) {
        try {
          h(rec);
        } catch {
          /* 購読側の失敗は配信に影響させない */
        }
      }
    });
    this.sub = sub;
    this.subReady = (async () => {
      try {
        await sub.connect();
        await sub.subscribe(this.k.channel);
        return sub;
      } catch (e) {
        this.subReady = null;
        this.sub = null;
        sub.disconnect();
        throw sanitize(e);
      }
    })();
    return this.subReady;
  }

  /** 新リーダーが新 epoch を開始するとき Stream を空にする（term が古ければ false）。`patches.reset` の実体 */
  async resetPatches(term: number): Promise<boolean> {
    return Number(await this.redis.arenaReset(this.k.patches, this.k.patchesTerm, term)) === 1;
  }

  async ping(): Promise<void> {
    await this.redis.ping();
  }

  /** すべての接続を閉じる。リースは触らない（必要なら先に lease.release()） */
  async close(): Promise<void> {
    this.closed = true;
    this.handlers.clear();
    this.lostCbs.clear();
    const sub = this.sub;
    this.sub = null;
    this.subReady = null;
    if (sub) sub.disconnect();
    this.redisBase.disconnect();
  }
}

/** 接続を確立して RedisBackend を返す。接続できなければ例外（リトライしない） */
export async function createRedisBackend(opts: RedisBackendOptions): Promise<RedisBackend> {
  let everReady = false;
  const redis = new Redis(opts.url, {
    lazyConnect: true,
    enableReadyCheck: true,
    // 起動時の接続失敗は即エラー。確立後の切断は自動再接続（復帰後に選出し直せる）
    retryStrategy: (times) => (everReady ? Math.min(times * 200, 2000) : null),
    // 切断中・未接続のコマンドは待たせず即失敗（リースの更新などをハングさせない）
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: opts.commandTimeoutMs ?? 2000,
    connectTimeout: 5000,
  });
  redis.on("error", () => {}); // 'error' の未処理でプロセスを落とさない（失敗は各コマンドの reject で伝わる）
  redis.once("ready", () => {
    everReady = true;
  });
  try {
    await redis.connect();
    await redis.ping();
  } catch (e) {
    redis.disconnect();
    throw sanitize(e);
  }
  return new RedisBackend(redis, opts);
}
