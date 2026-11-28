import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { Elector, LEADER_KEY, forwardIfFollower, releaseLeadership } from "../lib/arena/cluster";
import { ArenaHub } from "../lib/arena/arena";
import { PERSIST_KEY, savePersistedArena } from "../lib/arena/persist";
import type { RedisTarget } from "../lib/arena/redis";

let fake: Awaited<ReturnType<typeof import("./fake-redis").startFakeRedis>>;

/** リーダーの代わりに応答する小さな HTTP サーバー */
let upstream: http.Server;
let upstreamPort = 0;
let hits = 0;

describe("リーダー選出と転送", () => {
  before(async () => {
    const { startFakeRedis } = await import("./fake-redis");
    fake = await startFakeRedis();
    process.env.ARENA_REDIS_URL = `redis://127.0.0.1:${fake.port}`;
    upstream = http.createServer((req, res) => {
      hits += 1;
      if (req.url?.startsWith("/sse")) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        res.write("data: one\n\n");
        setTimeout(() => {
          res.write("data: two\n\n");
          res.end();
        }, 20);
        return;
      }
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              proxied: true,
              method: req.method,
              body: Buffer.concat(chunks).toString(),
            }),
          );
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ proxied: true, url: req.url, lastEventId: req.headers["last-event-id"] ?? null }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    upstreamPort = (upstream.address() as { port: number }).port;
    process.env.ARENA_SELF_PORT = String(upstreamPort);
  });

  after(async () => {
    await new Promise<void>((r) => upstream.close(() => r()));
    await fake.close();
    delete process.env.ARENA_SELF_PORT;
    delete process.env.ARENA_REDIS_URL;
    const g = globalThis as { __cluster?: unknown };
    delete g.__cluster;
  });

  const target = (): RedisTarget => ({ host: "127.0.0.1", port: fake.port });

  it("最初に SET NX できた 1 つだけがリーダーになり、ロックは更新され続ける", async () => {
    const a = new Elector(target(), { id: "a", ip: "127.0.0.1", ttlMs: 3000 });
    const b = new Elector(target(), { id: "b", ip: "127.0.0.1", ttlMs: 3000 });
    await a.step();
    await b.step();
    assert.equal(a.leader, true);
    assert.equal(b.leader, false);
    assert.match(fake.store.get(LEADER_KEY)?.value ?? "", /^a\|/);

    // 更新で TTL が延びる（期限が未来）
    const before = fake.store.get(LEADER_KEY)!.expiresAt!;
    await new Promise((r) => setTimeout(r, 20));
    await a.step();
    assert.ok(fake.store.get(LEADER_KEY)!.expiresAt! >= before);

    // リーダーでない側から見たリーダーのアドレス（ポート付き）
    assert.equal(await b.leaderAddr(), `127.0.0.1:${process.env.ARENA_SELF_PORT}`);
  });

  it("リーダー以外はリクエストをリーダーへ転送する（SSE 用ヘッダも通す）", async () => {
    const b = new Elector(target(), { id: "b2", ip: "127.0.0.1", port: "4000", ttlMs: 3000 });
    (globalThis as { __cluster?: unknown }).__cluster = b;
    await b.step(); // a がロックを持っているので b2 は follower
    assert.equal(b.leader, false);

    const req = new Request("http://el-6.local/api/arena/state?x=1", {
      headers: { "Last-Event-ID": "abc-12" },
    });
    const res = await forwardIfFollower(req);
    assert.ok(res, "転送される");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { proxied: boolean; url: string; lastEventId: string | null };
    assert.equal(body.proxied, true);
    assert.equal(body.url, "/api/arena/state?x=1");
    assert.equal(body.lastEventId, "abc-12");
    assert.ok(hits >= 1);

    // リーダー自身は転送しない
    b.leader = true;
    b.ready = true;
    b.leaseUntil = Date.now() + 3000;
    assert.equal(await forwardIfFollower(req), null);
  });

  it("POST の本文と SSE のストリームをそのまま転送する", async () => {
    const e = new Elector(target(), { id: "e", ip: "127.0.0.1", port: "4001", ttlMs: 3000 });
    (globalThis as { __cluster?: unknown }).__cluster = e;
    await e.step();
    assert.equal(e.leader, false);

    const post = await forwardIfFollower(
      new Request("http://el-6.local/api/arena/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "x" }),
      }),
    );
    assert.ok(post);
    assert.equal(post.status, 200);
    const pb = (await post.json()) as { method: string; body: string };
    assert.equal(pb.method, "POST");
    assert.equal(pb.body, '{"name":"x"}');

    const sse = await forwardIfFollower(new Request("http://el-6.local/sse"));
    assert.ok(sse);
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = sse.body!.getReader();
    const dec = new TextDecoder();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      if (text.includes("data: two")) break;
    }
    assert.match(text, /data: one/);
    assert.match(text, /data: two/);
  });

  it("リーダーがロックを手放すと待機側が昇格する", async () => {
    const a = new Elector(target(), { id: "a3", ip: "127.0.0.1" });
    const b = new Elector(target(), { id: "b3", ip: "127.0.0.1" });
    (globalThis as { __cluster?: unknown }).__cluster = a;
    // 現状のロック（a）を掃除してから競争させる
    fake.store.delete(LEADER_KEY);
    await a.step();
    assert.equal(a.leader, true);
    await b.step();
    assert.equal(b.leader, false);

    await releaseLeadership(); // a が降りる
    assert.equal(fake.store.has(LEADER_KEY), false);
    await b.step();
    assert.equal(b.leader, true);
  });

  it("起動直後（ロック無し・未選出）は 503 で再試行を促す", async () => {
    const c = new Elector(target(), { id: "c", ip: "", ttlMs: 3000 });
    (globalThis as { __cluster?: unknown }).__cluster = c;
    fake.store.delete(LEADER_KEY);
    const res = await forwardIfFollower(new Request("http://el-6.local/api/arena/join", { method: "POST" }));
    assert.ok(res);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("Retry-After"), "1");
  });

  it("昇格処理（Redis からの復元）が終わるまで 503 を返す", async () => {
    const d = new Elector(target(), { id: "d", ip: "127.0.0.1", ttlMs: 3000 });
    (globalThis as { __cluster?: unknown }).__cluster = d;
    fake.store.delete(LEADER_KEY);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const step = d.step(() => gate);
    const end = Date.now() + 1000;
    while (!d.leader && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    assert.equal(d.leader, true);
    assert.equal(d.ready, false, "復元中は ready ではない");
    const res = await forwardIfFollower(new Request("http://el-6.local/api/arena/state"));
    assert.ok(res);
    assert.equal(res.status, 503, "復元中に空のアリーナで応答しない");

    release();
    await step;
    assert.equal(d.ready, true);
    fake.store.delete(LEADER_KEY);
    assert.equal(await forwardIfFollower(new Request("http://el-6.local/api/arena/state")), null);
  });

  it("降格・停止時に SSE 購読を閉じる", () => {
    const hub = new ArenaHub({ teamLobby: true });
    let closed = 0;
    const sink = {
      send: () => {},
      desiredSize: () => 1,
      close: () => {
        closed += 1;
      },
    };
    hub.subscribe(null, null, sink, Date.now());
    hub.closeAll();
    assert.equal(closed, 1);
  });

  it("リースが切れたリーダーは転送もせず 503 を返す", async () => {
    const f = new Elector(target(), { id: "f", ip: "127.0.0.1", port: "4002", ttlMs: 50 });
    (globalThis as { __cluster?: unknown }).__cluster = f;
    fake.store.delete(LEADER_KEY);
    await f.step();
    assert.equal(f.isLeaderNow(), true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(f.isLeaderNow(), false, "TTL 経過後はリーダーではない");
    const res = await forwardIfFollower(new Request("http://el-6.local/api/arena/state"));
    assert.ok(res);
    assert.equal(res.status, 503);
    fake.store.delete(LEADER_KEY);
  });

  it("旧リーダーは保存前のリーダー確認で書き込みを拒否される", async () => {
    const hub = new ArenaHub({ teamLobby: true });
    fake.store.set("arena:leader", {
      value: "other|127.0.0.1|3000",
      expiresAt: Date.now() + 5000,
    });
    assert.equal(await savePersistedArena(hub.state, { leaderId: "me" }), false);
    assert.equal(fake.store.has(PERSIST_KEY), false);

    fake.store.set("arena:leader", {
      value: "me|127.0.0.1|3000",
      expiresAt: Date.now() + 5000,
    });
    assert.equal(await savePersistedArena(hub.state, { leaderId: "me" }), true);
    assert.ok(fake.store.has(PERSIST_KEY));
    fake.store.delete(PERSIST_KEY);
    fake.store.delete("arena:leader");
  });
});
