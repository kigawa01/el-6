import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as E from "../lib/arena/engine";
import { driveNpcs } from "../lib/arena/npc";
import { LeaderElector, type RoleChange } from "../lib/arena/cluster/leader";
import { ManualClock, MemoryBackend, flush } from "../lib/arena/cluster/memory";
import { SnapshotError, restoreArena, serializeArena } from "../lib/arena/cluster/snapshot";
import type { Timers, WirePatch } from "../lib/arena/cluster/types";
import type { Patch } from "../lib/arena/types";
import { T0, joinN, newArena, seeded, startRound } from "./helpers";

const TTL = 5_000;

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

/** 人間 n 人 + NPC で for ms だけ進める（hub.tick 相当）。journal は毎回 flush 済みにする */
function play(s: E.ArenaState, from: number, ms: number): number {
  let t = from;
  const end = from + ms;
  while (t < end) {
    t += 50;
    for (const p of s.players.values()) p.lastInputAt = t;
    E.tick(s, t);
    driveNpcs(s, t);
    E.takeChanges(s);
  }
  return t;
}

function livelyState(seed = 7): { s: E.ArenaState; now: number } {
  const s = newArena(seed);
  joinN(s, 6);
  const start = startRound(s);
  const now = play(s, start, 90_000);
  assert.equal(s.phase, "playing");
  assert.deepEqual(E.checkInvariants(s), []);
  return { s, now };
}

/** 比較用に関数と journal を除く（rng / newToken / journal は復元で別物になる） */
function comparable(s: E.ArenaState): unknown {
  const { rng: _r, newToken: _n, journal: _j, ...rest } = s;
  void _r;
  void _n;
  void _j;
  return rest;
}

describe("Lease（MemoryBackend）", () => {
  it("同時に取得を試みても 1 ノードだけが保持する", async () => {
    const be = new MemoryBackend(new ManualClock(1000));
    const ls = ["a", "b", "c"].map((n) => be.lease(n));
    const got = await Promise.all(ls.map((l) => l.acquire(TTL)));
    assert.equal(got.filter(Boolean).length, 1);
    const holder = got.find(Boolean)!;
    assert.deepEqual(await ls[0].current(), holder);
    // 保持者の再 acquire は同じ term のまま延長
    const mine = ls[["a", "b", "c"].indexOf(holder.nodeId)];
    assert.equal((await mine.acquire(TTL))!.term, holder.term);
  });

  it("失効後に別ノードが取得し、旧保持者は renew できず onLost が発火する", async () => {
    const clock = new ManualClock(0);
    const be = new MemoryBackend(clock);
    const a = be.lease("a");
    const b = be.lease("b");
    const first = (await a.acquire(TTL))!;
    assert.equal(await b.acquire(TTL), null);
    clock.set(TTL - 1);
    assert.equal(await b.acquire(TTL), null); // まだ有効
    clock.set(TTL);
    const second = (await b.acquire(TTL))!;
    assert.equal(second.nodeId, "b");
    assert.equal(second.term, first.term + 1);
    let lost = 0;
    a.onLost(() => (lost += 1));
    assert.equal(await a.renew(TTL), false);
    assert.equal(lost, 1);
    // 旧保持者の release は新保持者を消さない
    await a.release();
    assert.equal((await b.current())?.nodeId, "b");
  });

  it("release すると即座に別ノードが取れる", async () => {
    const be = new MemoryBackend(new ManualClock(0));
    const a = be.lease("a");
    const b = be.lease("b");
    await a.acquire(TTL);
    await a.release();
    assert.equal((await b.acquire(TTL))?.nodeId, "b");
  });

  it("旧 term の snapshot / patch は拒否される（fencing）", async () => {
    const be = new MemoryBackend(new ManualClock(0));
    const data = new Uint8Array([1]);
    assert.equal(await be.snapshots.save({ epoch: "e", seq: 5, term: 2, savedAt: 0, data }), true);
    assert.equal(await be.snapshots.save({ epoch: "e", seq: 9, term: 1, savedAt: 0, data }), false);
    assert.equal(await be.snapshots.save({ epoch: "e", seq: 4, term: 2, savedAt: 0, data }), false);
    assert.equal((await be.snapshots.load())?.seq, 5);
    assert.equal(await be.patches.append(wire(1, 2)), true);
    assert.equal(await be.patches.append(wire(2, 1)), false);
    assert.equal(await be.patches.append(wire(2, 2)), true);
  });
});

describe("LeaderElector", () => {
  const frozen = (clock: ManualClock): Timers => ({ now: () => clock.now(), every: () => () => {} });

  it("2 ノードを同時に起動してもリーダーは 1 つ。リーダー停止後はフォロワーが引き継ぐ", async () => {
    const clock = new ManualClock(0);
    const be = new MemoryBackend(clock);
    const ev: Record<string, RoleChange[]> = { a: [], b: [] };
    const mk = (id: string) =>
      new LeaderElector({
        lease: be.lease(id),
        timers: clock,
        ttlMs: TTL,
        onRole: (c) => ev[id].push(c),
      });
    const a = mk("a");
    const b = mk("b");
    a.start();
    b.start();
    await flush();
    assert.equal([a, b].filter((n) => n.isLeader).length, 1);
    const leader = a.isLeader ? a : b;
    const follower = a.isLeader ? b : a;
    await clock.advance(30_000); // 更新され続ける
    assert.equal(leader.isLeader, true);
    assert.equal(follower.isLeader, false);
    assert.equal(follower.leader?.nodeId, a.isLeader ? "a" : "b");
    const t1 = leader.term;
    await leader.stop(); // release → 次の周期で引き継ぎ
    await clock.advance(TTL / 3 + 1);
    assert.equal(follower.isLeader, true);
    assert.equal(follower.term, t1 + 1);
    await follower.stop();
  });

  it("クラッシュ（更新が止まる）後、TTL 経過で別ノードが引き継ぎ、旧リーダーは降格する", async () => {
    const clock = new ManualClock(0);
    const be = new MemoryBackend(clock);
    // a のタイマーは凍結（プロセス停止の再現）。step は手動で呼ぶ
    const a = new LeaderElector({ lease: be.lease("a"), timers: frozen(clock), ttlMs: TTL });
    a.start();
    await flush();
    assert.equal(a.isLeader, true);
    const b = new LeaderElector({ lease: be.lease("b"), timers: clock, ttlMs: TTL });
    b.start();
    await clock.advance(TTL - 1);
    assert.equal(b.isLeader, false);
    await clock.advance(TTL / 3 + 1);
    assert.equal(b.isLeader, true);
    await a.step(); // 再開した旧リーダーは renew に失敗して降格
    assert.equal(a.isLeader, false);
    assert.equal(a.role, "follower");
    assert.equal(a.leader, null);
    await a.step(); // 取得に失敗し、新リーダーを観測する
    assert.equal((a as LeaderElector).leader?.nodeId, "b");
    await b.stop();
    await a.stop();
  });

  it("Redis に届かなくなったリーダーは、リース失効より前に自分から降りる", async () => {
    const clock = new ManualClock(0);
    const be = new MemoryBackend(clock);
    const changes: Array<{ at: number; c: RoleChange }> = [];
    const errs: unknown[] = [];
    const a = new LeaderElector({
      lease: be.lease("a"),
      timers: clock,
      ttlMs: TTL,
      onRole: (c) => changes.push({ at: clock.now(), c }),
      onError: (e) => errs.push(e),
    });
    a.start();
    await flush();
    assert.equal(a.isLeader, true);
    be.down = true; // t=0 に最後の更新が成功した状態
    await clock.advance(TTL * 2);
    assert.equal(a.isLeader, false);
    const demoted = changes.find((x) => x.c.role === "follower" && (x.c as { reason?: string }).reason === "unreachable");
    assert.ok(demoted, "unreachable で降格する");
    assert.ok(demoted!.at < TTL, `リース失効(${TTL})より前: ${demoted!.at}`);
    assert.ok(errs.length > 0);
    await a.stop();
  });
});

describe("PatchLog / PatchBus（MemoryBackend）", () => {
  it("since は seq で正しく切れる", async () => {
    const be = new MemoryBackend(new ManualClock(0));
    for (let i = 1; i <= 5; i += 1) assert.equal(await be.patches.append(wire(i)), true);
    const seqs = (r: WirePatch[] | null) => r?.map((x) => x.seq) ?? null;
    assert.deepEqual(seqs(await be.patches.since(2)), [3, 4, 5]);
    assert.deepEqual(seqs(await be.patches.since(4)), [5]);
    assert.deepEqual(seqs(await be.patches.since(5)), []);
    assert.deepEqual(seqs(await be.patches.since(0)), [1, 2, 3, 4, 5]);
    assert.equal(await be.patches.since(6), null); // 未来
    assert.equal(await be.patches.since(-1), null);
    assert.equal(await be.patches.lastSeq(), 5);
  });

  it("MAXLEN を超えた古い patch は落ち、再生できない seq は null", async () => {
    const be = new MemoryBackend(new ManualClock(0), { maxPatches: 3 });
    for (let i = 1; i <= 6; i += 1) await be.patches.append(wire(i));
    assert.deepEqual((await be.patches.since(3))?.map((x) => x.seq), [4, 5, 6]);
    assert.equal(await be.patches.since(2), null);
    assert.equal(await be.patches.since(0), null);
  });

  it("seq が飛ぶ・戻る追記は拒否し、空のログで遅れている場合は null", async () => {
    const be = new MemoryBackend(new ManualClock(0));
    assert.equal(await be.patches.since(3), null);
    assert.deepEqual(await be.patches.since(0), []);
    assert.equal(await be.patches.append(wire(1)), true);
    assert.equal(await be.patches.append(wire(3)), false);
    assert.equal(await be.patches.append(wire(1)), false);
  });

  it("publish は購読者全員に届き、解除後は届かない。private attr も同梱される", async () => {
    const be = new MemoryBackend(new ManualClock(0));
    const got: number[][] = [[], []];
    const offs = await Promise.all(got.map((g) => be.bus.subscribe((r) => g.push(r.seq))));
    const rec = wire(1);
    rec.attr = { p1: [{ op: "attr", id: "A1", attr: "G" }] };
    await be.bus.publish(rec);
    offs[1]();
    await be.bus.publish(wire(2));
    assert.deepEqual(got, [[1, 2], [1]]);
  });
});

describe("snapshot（v8 シリアライズ）", () => {
  it("復元後に盤・プレイヤー・王・occupancy・参照関係が一致する", () => {
    const { s, now } = livelyState();
    const bytes = serializeArena(s, { epoch: "e1", seq: 42, at: now });
    const r = restoreArena(bytes);
    assert.equal(r.epoch, "e1");
    assert.equal(r.seq, 42);
    assert.equal(r.at, now);
    const t = r.state;

    assert.deepStrictEqual(comparable(t), comparable(s));
    assert.ok(t.pieces.size > 0 && t.players.size > 0);
    assert.ok(t.events.length > 0 || t.scores.A + t.scores.B >= 0);
    assert.notEqual(t.players, s.players); // 別インスタンス

    // 参照の同一性（コピーが二重化していない）
    for (const [token, p] of t.players) {
      assert.equal(t.byPub.get(p.pub), p, "byPub と players が同じ Player");
      assert.equal(p.token, token);
    }
    for (const pc of t.pieces.values()) {
      assert.equal(t.players.get(pc.owner.token), pc.owner, `${pc.id}.owner`);
    }
    for (const sl of t.slots) {
      if (sl.owner) assert.equal(t.players.get(sl.owner.token), sl.owner, "slot.owner");
    }
    for (const w of t.waiting) assert.equal(t.players.get(w.token), w);
    assert.deepEqual(E.checkInvariants(t), []);
  });

  it("rng / newToken は既定実装に戻り、注入もできる。journal は空", () => {
    const { s, now } = livelyState();
    const meta = { epoch: "e", seq: 1, at: now };
    const t = restoreArena(serializeArena(s, meta)).state;
    assert.equal(t.rng, Math.random);
    const tok = t.newToken();
    assert.match(tok, /^[0-9a-f-]{36}$/); // randomUUID（"t1" のような連番でない）
    assert.notEqual(tok, t.newToken());
    assert.equal(E.hasChanges(t), false);
    assert.deepEqual(t.journal.ops, []);
    assert.equal(t.journal.dirty.size, 0);

    const rng = seeded(3);
    const u = restoreArena(serializeArena(s, meta), { rng, newToken: () => "x" }).state;
    assert.equal(u.rng, rng);
    assert.equal(u.newToken(), "x");
  });

  it("journal に未配信の変更があると保存を拒否する（allowDirty なら journal を捨てて保存）", () => {
    const s = newArena();
    E.join(s, undefined, T0);
    assert.equal(E.hasChanges(s), true);
    const meta = { epoch: "e", seq: 0, at: T0 };
    assert.throws(() => serializeArena(s, meta), SnapshotError);
    const t = restoreArena(serializeArena(s, meta, { allowDirty: true })).state;
    assert.equal(E.hasChanges(t), false);
    assert.equal(t.players.size, 1);
  });

  it("壊れた snapshot は SnapshotError（チェックサム・形式・バージョン）", () => {
    const { s, now } = livelyState();
    const bytes = serializeArena(s, { epoch: "e", seq: 1, at: now });
    const flipped = Buffer.from(bytes);
    flipped[flipped.length - 5] ^= 0xff;
    assert.throws(() => restoreArena(flipped), SnapshotError);
    assert.throws(() => restoreArena(bytes.subarray(0, 10)), SnapshotError);
    assert.throws(() => restoreArena(new Uint8Array(100)), SnapshotError);
    const v2 = Buffer.from(bytes);
    v2[4] = 2;
    assert.throws(() => restoreArena(v2), /バージョン/);
  });

  it("復元後に tick を続けても不変条件が壊れず、参加・移動もできる", () => {
    const { s, now } = livelyState(11);
    const t = restoreArena(serializeArena(s, { epoch: "e", seq: 1, at: now }), { rng: seeded(99) }).state;
    let at = now;
    for (let i = 0; i < 6; i += 1) {
      at = play(t, at, 20_000);
      assert.deepEqual(E.checkInvariants(t), [], `${i} 回目`);
    }
    assert.ok(at > now);
    // 復元後に参加できる（新しい token が既存と衝突しない）
    const before = t.players.size;
    const j = E.join(t, undefined, at);
    assert.equal(j.ok, true);
    assert.equal(t.players.size, before + 1);
    assert.deepEqual(E.checkInvariants(t), []);
    // ラウンドをまたいでも壊れない
    at = play(t, at, 11 * 60_000);
    assert.deepEqual(E.checkInvariants(t), []);
    assert.ok(t.round >= s.round);

  });
});
