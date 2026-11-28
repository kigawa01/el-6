// 実 Redis に対する契約テスト（tests/cluster.test.ts の MemoryBackend と同じ観点）。
// REDIS_URL（または ARENA_TEST_REDIS_URL）があるときだけ実行し、無ければ全件 skip。
// キーは毎回ユニークな keyPrefix 配下に作り、前後で掃除する。

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Redis } from "ioredis";
import { createRedisBackend, type RedisBackend } from "../lib/arena/cluster/redis";
import type { WirePatch } from "../lib/arena/cluster/types";
import type { Patch } from "../lib/arena/types";

const URL_ = process.env.ARENA_TEST_REDIS_URL || process.env.REDIS_URL;
const TTL = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function wire(seq: number, term = 1): WirePatch {
  const patch: Patch = {
    type: "patch",
    seq,
    serverNow: seq,
    ops: [],
    events: [],
    scores: { A: 0, B: 0 },
    phase: "playing",
  };
  return { epoch: "e", seq, term, patch, attr: {} };
}

describe("RedisBackend（実 Redis）", { skip: URL_ ? false : "REDIS_URL 未設定のため skip" }, () => {
  const prefix = `test:${randomUUID()}:`;
  let cleaner: Redis;
  const opened: RedisBackend[] = [];

  async function node(nodeId: string, p = prefix): Promise<RedisBackend> {
    const b = await createRedisBackend({
      url: URL_!,
      keyPrefix: p,
      nodeId,
      leaderUrl: `http://${nodeId}:3000`,
    });
    opened.push(b);
    return b;
  }

  async function purge(): Promise<void> {
    const keys = await cleaner.keys(`${prefix}*`);
    if (keys.length) await cleaner.del(...keys);
  }

  before(async () => {
    cleaner = new Redis(URL_!);
    cleaner.on("error", () => {});
    await purge();
  });
  after(async () => {
    await purge();
    cleaner.disconnect();
    await Promise.all(opened.map((b) => b.close()));
  });

  // 各テストは purge 後に始める（キー共有のため直列実行）
  const fresh = async () => {
    await purge();
  };

  it("同時に取得を試みても 1 ノードだけが保持し、再 acquire は同じ term", async () => {
    await fresh();
    const bs = await Promise.all(["a", "b", "c"].map((n) => node(n)));
    const got = await Promise.all(bs.map((b) => b.lease.acquire(TTL * 10)));
    assert.equal(got.filter(Boolean).length, 1);
    const idx = got.findIndex(Boolean);
    const holder = got[idx]!;
    assert.equal(holder.term, 1);
    assert.deepEqual(await bs[0].lease.current(), holder);
    assert.equal((await bs[idx].lease.acquire(TTL * 10))!.term, holder.term);
    assert.equal(await bs[(idx + 1) % 3].lease.acquire(TTL * 10), null);
  });

  it("失効後に別ノードが取得（term+1）、旧保持者は renew できず onLost、release は新保持者を消さない", async () => {
    await fresh();
    const [a, b] = await Promise.all([node("a"), node("b")]);
    const first = (await a.lease.acquire(TTL))!;
    assert.equal(await b.lease.acquire(TTL), null);
    await sleep(TTL + 150);
    assert.equal(await a.lease.current(), null); // 失効
    const second = (await b.lease.acquire(TTL * 10))!;
    assert.equal(second.nodeId, "b");
    assert.equal(second.url, "http://b:3000");
    assert.equal(second.term, first.term + 1);
    let lost = 0;
    a.lease.onLost(() => (lost += 1));
    assert.equal(await a.lease.renew(TTL), false);
    assert.equal(lost, 1);
    await a.lease.release();
    assert.equal((await b.lease.current())?.nodeId, "b");
    assert.equal(await b.lease.renew(TTL * 10), true);
  });

  it("release すると即座に別ノードが取れる", async () => {
    await fresh();
    const [a, b] = await Promise.all([node("a"), node("b")]);
    await a.lease.acquire(TTL * 10);
    await a.lease.release();
    assert.equal(await b.lease.current(), null);
    assert.equal((await b.lease.acquire(TTL * 10))?.nodeId, "b");
  });

  it("旧 term の snapshot / patch は拒否される（fencing）", async () => {
    await fresh();
    const be = await node("a");
    const data = new Uint8Array([1]);
    assert.equal(await be.snapshots.save({ epoch: "e", seq: 5, term: 2, savedAt: 0, data }), true);
    assert.equal(await be.snapshots.save({ epoch: "e", seq: 9, term: 1, savedAt: 0, data }), false);
    assert.equal(await be.snapshots.save({ epoch: "e", seq: 4, term: 2, savedAt: 0, data }), false);
    assert.equal((await be.snapshots.load())?.seq, 5);
    assert.equal(await be.patches.append(wire(1, 2)), true);
    assert.equal(await be.patches.append(wire(2, 1)), false);
    assert.equal(await be.patches.append(wire(2, 2)), true);
  });

  it("snapshot はバイナリがそのまま往復し、空なら load は null", async () => {
    await fresh();
    const be = await node("a");
    assert.equal(await be.snapshots.load(), null);
    const data = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) data[i] = i; // 0x00 / 0xff / 改行など全バイト値
    const snap = { epoch: "ep-1", seq: 42, term: 3, savedAt: 1_700_000_000_123, data };
    assert.equal(await be.snapshots.save(snap), true);
    // 別ノードの接続から読む
    const got = (await (await node("b")).snapshots.load())!;
    assert.equal(got.epoch, "ep-1");
    assert.equal(got.seq, 42);
    assert.equal(got.term, 3);
    assert.equal(got.savedAt, 1_700_000_000_123);
    assert.deepEqual([...got.data], [...data]);
    // 同 term・同 seq の再保存は許可（seq が戻らなければよい）、新しい term は上書き
    assert.equal(await be.snapshots.save({ ...snap, savedAt: 1 }), true);
    assert.equal(await be.snapshots.save({ ...snap, term: 4, seq: 1 }), true);
    assert.equal((await be.snapshots.load())?.term, 4);
  });

  it("since は seq で正しく切れ、lastSeq は末尾を返す", async () => {
    await fresh();
    const be = await node("a");
    assert.equal(await be.patches.since(3), null); // 空で遅れている
    assert.deepEqual(await be.patches.since(0), []);
    assert.equal(await be.patches.lastSeq(), 0);
    for (let i = 1; i <= 5; i += 1) assert.equal(await be.patches.append(wire(i)), true);
    const seqs = (r: WirePatch[] | null) => r?.map((x) => x.seq) ?? null;
    assert.deepEqual(seqs(await be.patches.since(2)), [3, 4, 5]);
    assert.deepEqual(seqs(await be.patches.since(4)), [5]);
    assert.deepEqual(seqs(await be.patches.since(5)), []);
    assert.deepEqual(seqs(await be.patches.since(0)), [1, 2, 3, 4, 5]);
    assert.equal(await be.patches.since(6), null); // 未来
    assert.equal(await be.patches.since(-1), null);
    assert.equal(await be.patches.lastSeq(), 5);
    // 内容（term / epoch / patch）も往復する
    const [r3] = (await be.patches.since(2))!;
    assert.deepEqual(r3, wire(3));
  });

  it("seq が飛ぶ・戻る追記は拒否する", async () => {
    await fresh();
    const be = await node("a");
    assert.equal(await be.patches.append(wire(1)), true);
    assert.equal(await be.patches.append(wire(3)), false);
    assert.equal(await be.patches.append(wire(1)), false);
    assert.equal(await be.patches.append(wire(0)), false);
    assert.equal(await be.patches.append(wire(2)), true);
  });

  it("resetPatches は新 term でログを空にし、seq を別の値から再開できる。旧 term は拒否", async () => {
    await fresh();
    const be = await node("a");
    for (let i = 1; i <= 3; i += 1) await be.patches.append(wire(i, 1));
    assert.equal(await be.resetPatches(0), false);
    assert.equal(await be.resetPatches(2), true);
    assert.equal(await be.patches.lastSeq(), 0);
    assert.equal(await be.patches.append(wire(10, 1)), false); // 旧 term は term キーが覚えている
    assert.equal(await be.patches.append(wire(10, 2)), true); // snapshot の seq から再開
    assert.deepEqual((await be.patches.since(9))?.map((x) => x.seq), [10]);
    assert.equal(await be.patches.since(2), null);
  });

  it("publish は購読者全員（別ノード含む）に届き、解除後は届かない。private attr も同梱される", async () => {
    await fresh();
    const [pub, s1, s2] = await Promise.all([node("p"), node("s1"), node("s2")]);
    const got: number[][] = [[], []];
    const attrs: unknown[] = [];
    const off1 = await s1.bus.subscribe((r) => {
      got[0].push(r.seq);
      attrs.push(r.attr);
    });
    const off2 = await s2.bus.subscribe((r) => got[1].push(r.seq));
    void off1;
    const rec = wire(1);
    rec.attr = { p1: [{ op: "attr", id: "A1", attr: "G" }] };
    await pub.bus.publish(rec);
    await waitFor(() => got[0].length === 1 && got[1].length === 1);
    off2();
    await pub.bus.publish(wire(2));
    await waitFor(() => got[0].length === 2);
    await sleep(100);
    assert.deepEqual(got, [[1, 2], [1]]);
    assert.deepEqual(attrs[0], rec.attr);
  });

  it("keyPrefix が違えば互いに干渉しない", async () => {
    await fresh();
    const other = `${prefix}other:`;
    const a = await node("a");
    const b = await node("b", other);
    assert.ok(await a.lease.acquire(TTL * 10));
    assert.ok(await b.lease.acquire(TTL * 10)); // 別名前空間なので両方取れる
    await a.patches.append(wire(1));
    assert.equal(await b.patches.lastSeq(), 0);
  });
});

// 実 Redis 不要（接続拒否の経路）なので常時実行
describe("createRedisBackend（接続失敗）", () => {
  it("接続できない URL では createRedisBackend が例外を投げ、URL を含まない", async () => {
    await assert.rejects(
      createRedisBackend({
        url: "redis://user:secret-pw@127.0.0.1:1",
        nodeId: "x",
        leaderUrl: "http://x",
      }),
      (e: Error) => /redis connect failed/.test(e.message) && !/secret-pw/.test(e.message),
    );
  });
});

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("waitFor timeout");
    await sleep(10);
  }
}
