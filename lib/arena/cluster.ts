// 複数 Pod 構成の制御。
// 状態は 1 プロセスのメモリにあるため、engine を動かすのは「リーダー」1 つだけにする。
// リーダー以外の Pod は受けた HTTP リクエストをリーダーの Pod IP へそのまま転送する
// （SSE もストリーミングのまま通す）。リーダーが落ちると数秒で別の Pod が昇格し、
// Redis に退避された状態から復元する。

import os from "node:os";
import { randomUUID } from "node:crypto";
import { getArena, setArenaLeaderId, stopArena } from "./arena";
import { loadPersistedArena, persistEnabled } from "./persist";
import { redisCommand, redisTargetFromEnv, type RedisTarget } from "./redis";

export const LEADER_KEY = "arena:leader";
const TTL_MS = 1_500;
const RENEW_MS = 500;
const ADDR_CACHE_MS = 500;

type Global = typeof globalThis & {
  __cluster?: Elector;
  __arenaSeed?: unknown;
};

export class Elector {
  readonly id: string;
  readonly ip: string;
  readonly port: string;
  leader = false;
  /** 昇格処理（Redis からの復元）が終わるまで false。終わるまでリクエストは 503 */
  ready = false;
  /** 最後にリース更新へ成功した時刻 + TTL。これを過ぎたらリーダーとして振る舞わない */
  leaseUntil = 0;
  private addr: string | null = null;
  private addrAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;

  constructor(
    private readonly target: RedisTarget,
    private readonly opts: {
      ip?: string;
      port?: string;
      ttlMs?: number;
      renewMs?: number;
      id?: string;
    } = {},
  ) {
    this.id = opts.id ?? `${os.hostname()}-${randomUUID().slice(0, 8)}`;
    this.ip = opts.ip ?? process.env.POD_IP ?? "";
    this.port = opts.port ?? process.env.ARENA_SELF_PORT ?? process.env.PORT ?? "3000";
  }

  /** 監視ループを開始する（多重起動しない） */
  start(onPromote?: () => Promise<void> | void): void {
    if (this.timer) return;
    void this.step(onPromote);
    this.timer = setInterval(() => void this.step(onPromote), this.opts.renewMs ?? RENEW_MS);
    this.timer.unref?.();
  }

  /** 1 回分の選出・更新。テストから直接呼べる */
  async step(onPromote?: () => Promise<void> | void): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const ttl = this.opts.ttlMs ?? TTL_MS;
      const value = `${this.id}|${this.ip}|${this.port}`;
      if (this.leader) {
        const cur = await redisCommand(this.target, ["GET", LEADER_KEY]);
        if (cur && cur.startsWith(`${this.id}|`)) {
          await redisCommand(this.target, ["SET", LEADER_KEY, value, "PX", String(ttl)]);
          this.addr = this.ip;
          this.addrAt = Date.now();
          this.leaseUntil = Date.now() + ttl;
        } else {
          this.demote();
        }
      } else {
        const r = await redisCommand(this.target, [
          "SET",
          LEADER_KEY,
          value,
          "NX",
          "PX",
          String(ttl),
        ]);
        if (r === "OK") {
          this.leader = true;
          this.ready = false;
          this.addr = this.ip;
          this.addrAt = Date.now();
          this.leaseUntil = Date.now() + ttl;
          setArenaLeaderId(this.id);
          console.log(`[arena] promoted to leader: ${this.ip || this.id}`);
          try {
            await onPromote?.();
          } catch (e) {
            console.error("[arena] promote failed:", e instanceof Error ? e.message : e);
          } finally {
            // 復元に失敗しても空のアリーナで開始する（fail-open）
            this.ready = true;
          }
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private demote(): void {
    this.leader = false;
    this.ready = false;
    this.leaseUntil = 0;
    setArenaLeaderId(null);
    stopArena();
    console.error("[arena] lost leadership: stopping engine");
  }

  /** リースが有効で、復元も終わっているか（古いリーダーは false） */
  isLeaderNow(): boolean {
    return this.leader && this.ready && Date.now() < this.leaseUntil;
  }

  /** 現在のリーダーの "ip:port"。取れなければ null */
  async leaderAddr(): Promise<string | null> {
    if (this.leader) return `${this.ip}:${this.port}`;
    if (this.addr && Date.now() - this.addrAt < ADDR_CACHE_MS) return this.addr;
    const v = await redisCommand(this.target, ["GET", LEADER_KEY]);
    const parts = v ? v.split("|") : [];
    const addr = parts[1] ? `${parts[1]}:${parts[2] ?? this.port}` : null;
    this.addr = addr;
    this.addrAt = Date.now();
    return addr;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function global_(): Global {
  return globalThis as Global;
}

export function getElector(): Elector | null {
  return global_().__cluster ?? null;
}

/** instrumentation から 1 回だけ呼ぶ。REDIS_URL が無ければ単一プロセスとして動く */
export function startCluster(): void {
  const target = redisTargetFromEnv();
  if (!target) return;
  if (global_().__cluster) return;
  const elector = new Elector(target);
  global_().__cluster = elector;
  elector.start(promote);
}

/** リーダーになったとき: Redis から復元してエンジンを起動する */
async function promote(): Promise<void> {
  const seed = await loadPersistedArena();
  if (seed) {
    global_().__arenaSeed = seed;
    console.log(`[arena] restored persisted arena: phase=${seed.phase} round=${seed.round}`);
  }
  getArena();
}

/**
 * リーダー以外ならリクエストをリーダーへ転送して Response を返す。
 * リーダー（または単一プロセス構成）なら null を返し、呼び出し側がそのまま処理する。
 */export async function forwardIfFollower(req: Request): Promise<Response | null> {
  const elector = getElector();
  if (!elector) return null;
  const retry = () =>
    new Response(JSON.stringify({ error: "起動中です。少し待って再試行してください。" }), {
      status: 503,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Retry-After": "1",
      },
    });
  // 昇格処理（Redis からの復元）が終わるまでは、空のアリーナを作らず待たせる
  if (elector.leader) return elector.isLeaderNow() ? null : retry();
  const addr = await elector.leaderAddr();
  if (!addr) return retry();
  // 自分自身へ転送するとループするので、その場合は待たせる
  if (addr === `${elector.ip}:${elector.port}`) return retry();
  const url = new URL(req.url);
  const target = `http://${addr}${url.pathname}${url.search}`;
  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.delete("content-length");
  const init: RequestInit = { method: req.method, headers, redirect: "manual", signal: req.signal };
  if (req.method !== "GET" && req.method !== "HEAD") init.body = await req.arrayBuffer();
  try {
    const res = await fetch(target, init);
    return new Response(res.body, {
      status: res.status,
      headers: new Headers(res.headers),
    });
  } catch {
    // リーダーが落ちた直後など。クライアントは EventSource / フォームで再試行する
    return retry();
  }
}

/** SIGTERM 時にロックを手放す（保存後に呼ぶ）。待機 Pod の昇格が最大 1 秒早くなる */
export async function releaseLeadership(): Promise<void> {
  const elector = getElector();
  const target = redisTargetFromEnv();
  if (!elector || !target || !elector.leader) return;
  try {
    const cur = await redisCommand(target, ["GET", LEADER_KEY]);
    if (cur && cur.startsWith(`${elector.id}|`)) {
      await redisCommand(target, ["DEL", LEADER_KEY]);
      console.log("[arena] released leadership");
    }
  } catch {
    /* ロックは TTL で消える */
  }
  elector.leader = false;
  elector.ready = false;
  elector.leaseUntil = 0;
  setArenaLeaderId(null);
  stopArena();
}
