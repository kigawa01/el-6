import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG as C } from "../lib/arena/config";
import type { Sink } from "../lib/arena/arena";
import { ClusterHub, type LogLevel } from "../lib/arena/cluster/hub";
import { ClusterError, MemoryLeaderClient } from "../lib/arena/cluster/leaderClient";
import { ManualClock, MemoryBackend, flush } from "../lib/arena/cluster/memory";
import type { Op, Patch, ServerMessage } from "../lib/arena/types";
import { T0, seeded } from "./helpers";

// ---- ハーネス ----

interface Frame {
  id: string;
  epoch: string;
  seq: number;
  msg: ServerMessage;
}

class Collector {
  chunks: string[] = [];
  closed = false;
  readonly sink: Sink = {
    send: (c) => void this.chunks.push(c),
    desiredSize: () => 1,
    close: () => void (this.closed = true),
  };

  get frames(): Frame[] {
    const out: Frame[] = [];
    for (const c of this.chunks) {
      const id = /^id: (.+)$/m.exec(c)?.[1];
      const data = /^data: (.+)$/m.exec(c)?.[1];
      if (!id || !data) continue;
      const m = /^([0-9a-z]+)-(\d+)$/.exec(id)!;
      out.push({ id, epoch: m[1], seq: Number(m[2]), msg: JSON.parse(data) as ServerMessage });
    }
    return out;
  }

  get patches(): Frame[] {
    return this.frames.filter((f) => f.msg.type === "patch");
  }

  get snapshots(): Frame[] {
    return this.frames.filter((f) => f.msg.type === "snapshot");
  }

  mark(): number {
    return this.chunks.length;
  }

  framesFrom(mark: number): Frame[] {
    const rest = new Collector();
    rest.chunks = this.chunks.slice(mark);
    return rest.frames;
  }
}

class Net {
  readonly clock = new ManualClock(T0);
  readonly backend = new MemoryBackend(this.clock);
  readonly hubs = new Map<string, ClusterHub>();
  readonly frozen = new Set<string>();
  readonly client = new MemoryLeaderClient((id) => this.hubs.get(id));
  readonly logs: { level: LogLevel; msg: string }[] = [];
  private epochs = 0;

  node(id: string): ClusterHub {
    const timers = {
      now: () => this.clock.now(),
      // 凍結中のノードはタイマーが発火しない（プロセス停止 / kill -9 の再現）
      every: (fn: () => void, ms: number) => this.clock.every(() => !this.frozen.has(id) && fn(), ms),
    };
    const hub = new ClusterHub({
      nodeId: id,
      backend: {
        lease: this.backend.lease(id),
        snapshots: this.backend.snapshots,
        patches: this.backend.patches,
        bus: this.backend.bus,
      },
      client: this.client,
      timers,
      newEpoch: () => `e${(this.epochs += 1)}`,
      rng: seeded(id.length * 7 + 1),
      newToken: ((n) => () => `${id}-tok${(n += 1)}`)(0),
      teamLobby: false, // NPC が補充され、ロビー待ちのあと自動で試合が始まる
      snapshotMs: 1_000,
      log: (level, msg) => this.logs.push({ level, msg }),
    });
    this.hubs.set(id, hub);
    return hub;
  }

  async run(ms: number): Promise<void> {
    await this.clock.advance(ms);
    await flush();
  }

  leaders(): ClusterHub[] {
    return [...this.hubs.values()].filter((h) => h.isLeader);
  }
}

/** 2 ノードを同時に起動してリーダーが決まるまで進める。a がリース競争で勝つとは限らない */
async function boot2(): Promise<{ net: Net; leader: ClusterHub; follower: ClusterHub }> {
  const net = new Net();
  const a = net.node("a");
  const b = net.node("b");
  await Promise.all([a.start(), b.start()]);
  await net.run(1_500);
  const [leader] = net.leaders();
  assert.ok(leader, "リーダーが決まる");
  return { net, leader, follower: leader === a ? b : a };
}

function must<T>(r: { ok: boolean } & T): asserts r is { ok: true } & T {
  assert.equal(r.ok, true, JSON.stringify(r));
}

/** 自分の駒を隣接する空きマスへ 1 回動かす（移動 API の疎通確認用） */
async function moveStep(hub: ClusterHub, token: string) {
  const { state } = await hub.snapshotFor(token);
  const mine = state.pieces.find((p) => p.owner === state.you && !p.dead);
  if (!mine) throw new Error("no own piece");
  const occupied = new Set<string>();
  for (const p of state.pieces) if (!p.dead) occupied.add(`${p.x},${p.y}`);
  for (const k of Object.values(state.kings)) occupied.add(`${k.x},${k.y}`);
  const dirs = [[0, -1], [0, 1], [-1, 0], [1, 0], [-1, -1], [1, -1], [-1, 1], [1, 1]] as const;
  for (const [dx, dy] of dirs) {
    const x = mine.x + dx;
    const y = mine.y + dy;
    if (x < 0 || y < 0 || x >= state.board.w || y >= state.board.h) continue;
    if (occupied.has(`${x},${y}`)) continue;
    const r = await hub.move(token, x, y);
    if (r.ok) return r;
  }
  throw new Error("no legal move");
}

async function joinVia(hub: ClusterHub, name: string) {
  const r = await hub.join(undefined, name);
  if (!r.ok) throw new Error(r.error);
  return r;
}

const attrIds = (frames: Frame[]): { id: string }[] =>
  frames
    .flatMap((f) => (f.msg as Patch).ops)
    .filter((o): o is Extract<Op, { op: "attr" }> => o.op === "attr");

// ---- テスト ----

describe("ClusterHub: リーダー選出", () => {
  it("2 ノード同時 start でリーダーは 1 つ。フォロワーは engine を持たない", async () => {
    const { net, leader, follower } = await boot2();
    assert.equal(net.leaders().length, 1);
    assert.equal(follower.role, "follower");
    assert.equal(follower.state, null);
    assert.ok(leader.state);
    assert.equal(leader.term, 1);
    assert.equal(leader.epoch, "e1");
  });

  it("リーダーでないノードは tick せず、seq が二重に進まない", async () => {
    const { net, leader, follower } = await boot2();
    await joinVia(follower, "x");
    const fs = new Collector();
    await follower.subscribe(null, null, fs.sink);
    await net.run(15_000);
    assert.equal(follower.seq, 0, "フォロワーは seq を進めない");
    assert.equal(follower.state, null);
    // リーダーの seq = PatchLog の末尾 = フォロワー購読者が受けた最後の seq（二重に進んでいない）
    assert.equal(await net.backend.patches.lastSeq(), leader.seq);
    const seqs = fs.patches.map((f) => f.seq);
    assert.ok(seqs.length >= 3);
    assert.equal(seqs.at(-1), leader.seq);
  });
});

describe("ClusterHub: フォロワー経由の操作", () => {
  it("フォロワー経由の join / move / loadout がリーダーに反映され、フォロワーの snapshot で見える", async () => {
    const { net, leader, follower } = await boot2();
    const j = await joinVia(follower, "alice");
    assert.ok(leader.state!.players.has(j.token), "リーダーの状態に入る");
    const leaderId = [...net.hubs].find(([, h]) => h === leader)![0];
    assert.deepEqual(net.client.calls[0], { nodeId: leaderId, op: "join" }, "リーダーへ転送された");

    await net.run(C.lobbyDelayMs + 2_000); // 試合開始
    assert.equal(leader.state!.phase, "playing");
    must(await moveStep(follower, j.token));
    const snap = await follower.snapshotFor(j.token);
    assert.equal(snap.state.you, j.pub);
    assert.equal(snap.state.phase, "playing");
    const mine = snap.state.pieces.find((p) => p.owner === j.pub);
    assert.ok(mine, "自分の駒が snapshot にある");
    assert.equal(snap.seq, leader.seq);
    assert.equal(snap.epoch, leader.epoch);

    const bad = await follower.move(j.token, 99, 99);
    assert.equal(bad.ok, false, "不正な操作はリーダーの判定が返る");
    assert.equal(await follower.leave(j.token), true);
    assert.equal(leader.state!.players.get(j.token)?.status, "left");
  });

  it("リーダー不在・転送失敗は 503 相当の ClusterError", async () => {
    const { net, leader, follower } = await boot2();
    const leaderId = [...net.hubs].find(([, h]) => h === leader)![0];
    net.client.unreachable.add(leaderId);
    await assert.rejects(follower.join(undefined, "x"), (e) => e instanceof ClusterError && e.status === 503);
    await assert.rejects(follower.snapshotFor(null), ClusterError);
    await assert.rejects(follower.subscribe(null, null, new Collector().sink), ClusterError);
    assert.equal(follower.subscriberCount, 0, "失敗した購読は残さない");

    const lone = new Net().node("solo");
    await assert.rejects(lone.join(undefined, "x"), ClusterError); // start 前・リーダー不明
  });
});

describe("ClusterHub: SSE 中継", () => {
  it("フォロワーの購読者が連続した seq の patch を受け取る。private attr は本人にだけ届く", async () => {
    const { net, follower } = await boot2();
    const a = await joinVia(follower, "alice");
    const b = await joinVia(follower, "bob");
    const ca = new Collector();
    const cb = new Collector();
    const cs = new Collector(); // 観戦者
    await follower.subscribe(a.token, null, ca.sink);
    await follower.subscribe(b.token, null, cb.sink);
    await follower.subscribe(null, null, cs.sink);
    for (const c of [ca, cb, cs]) assert.equal(c.snapshots.length, 1, "初回は snapshot");

    await net.run(C.lobbyDelayMs + 20_000);
    for (const c of [ca, cb, cs]) {
      const seqs = c.patches.map((f) => f.seq);
      assert.ok(seqs.length >= 5, `patch が届く: ${seqs.length}`);
      assert.equal(new Set(c.frames.map((f) => f.epoch)).size, 1);
      for (let i = 1; i < seqs.length; i += 1) assert.equal(seqs[i], seqs[i - 1] + 1, "seq は連続");
      assert.equal(seqs[0], c.snapshots[0].seq + 1, "snapshot の次から始まる");
    }
    // attr op は本人の駒にしか載らない
    const own = (pub: string) =>
      new Set([...net.leaders()[0].state!.pieces.values()].filter((p) => p.owner.pub === pub).map((p) => p.id));
    const aIds = attrIds(ca.patches);
    const bIds = attrIds(cb.patches);
    assert.ok(aIds.length > 0 && bIds.length > 0, "本人の attr が届く");
    const aPieces = own(a.pub);
    const bPieces = own(b.pub);
    for (const o of aIds) assert.ok(aPieces.has(o.id), `alice に届いた attr は alice の駒だけ: ${o.id}`);
    for (const o of bIds) assert.ok(bPieces.has(o.id), `bob に届いた attr は bob の駒だけ: ${o.id}`);
    assert.equal(attrIds(cs.patches).length, 0, "観戦者には attr は届かない");
  });

  it("Last-Event-ID で再接続すると、欠けた分だけ差分再生される（snapshot なし）", async () => {
    const { net, leader, follower } = await boot2();
    const a = await joinVia(follower, "alice");
    const c1 = new Collector();
    const sub1 = await follower.subscribe(a.token, null, c1.sink);
    await net.run(C.lobbyDelayMs + 3_000);
    const last = c1.patches.at(-1)!;
    follower.unsubscribe(sub1);
    assert.equal(c1.closed, true);
    await net.run(2_000); // 切断中も patch は進む
    const c2 = new Collector();
    await follower.subscribe(a.token, last.id, c2.sink);
    await net.run(1_000);
    assert.equal(c2.snapshots.length, 0, "snapshot は送らない");
    const seqs = c2.patches.map((f) => f.seq);
    assert.equal(seqs[0], last.seq + 1, "切断直後の次から再生");
    for (let i = 1; i < seqs.length; i += 1) assert.equal(seqs[i], seqs[i - 1] + 1);
    assert.ok(seqs.length >= 2, "切断中の分 + 接続後の分");
    assert.equal(seqs.at(-1), leader.seq, "最新まで追いつく");
    // 古すぎる ID・別 epoch は snapshot
    const c3 = new Collector();
    await follower.subscribe(a.token, "zzz-5", c3.sink);
    assert.equal(c3.snapshots.length, 1);
  });

  it("フォロワーの SSE 接続でプレイヤーが online になり、切断で offline になる（presence）", async () => {
    const { net, leader, follower } = await boot2();
    const a = await joinVia(follower, "alice");
    const sub = await follower.subscribe(a.token, null, new Collector().sink);
    await net.run(200);
    assert.equal(leader.state!.players.get(a.token)!.online, true);
    assert.ok(net.client.calls.some((c) => c.op === "presence"), "接続がリーダーへ報告される");
    follower.unsubscribe(sub);
    await net.run(200);
    assert.equal(leader.state!.players.get(a.token)!.online, false, "接続が 0 になったら offline");
    // 再接続すると再び online
    await follower.subscribe(a.token, null, new Collector().sink);
    await net.run(200);
    assert.equal(leader.state!.players.get(a.token)!.online, true);
  });

  it("リーダーのローカル購読者もフォロワーと同じ patch を受ける", async () => {
    const { net, leader, follower } = await boot2();
    const cl = new Collector();
    const cf = new Collector();
    await joinVia(follower, "alice");
    await leader.subscribe(null, null, cl.sink);
    await follower.subscribe(null, null, cf.sink);
    await net.run(C.lobbyDelayMs + 5_000);
    const byId = new Map(cf.patches.map((q) => [q.id, q.msg]));
    const common = cl.patches.filter((p) => byId.has(p.id));
    assert.ok(common.length >= 2, `共通の patch: ${common.length}`);
    for (const p of common) assert.deepEqual(p.msg, byId.get(p.id));
  });
});

describe("ClusterHub: フェイルオーバー", () => {
  it("リーダーが落ちる（リース失効）と follower が昇格し、snapshot からプレイヤー・王・盤が復元されて tick が進む", async () => {
    const { net, leader, follower } = await boot2();
    const leaderId = [...net.hubs].find(([, h]) => h === leader)![0];
    const a = await joinVia(follower, "alice");
    const b = await joinVia(follower, "bob");
    const cf = new Collector();
    await follower.subscribe(a.token, null, cf.sink);
    await net.run(C.lobbyDelayMs + 10_000);
    assert.equal(leader.state!.phase, "playing");
    await joinVia(follower, "carol"); // フォロワー経由の操作（転送）を 1 つ通す
    await net.run(3_000); // snapshot（1 秒ごと）に載せる

    const before = leader.state!;
    const stored = await net.backend.snapshots.load();
    assert.ok(stored && stored.epoch === "e1" && stored.term === 1);
    const oldEpoch = leader.epoch;
    const oldSeq = leader.seq;
    const oldKings = structuredClone(before.kings);
    const oldPieces = before.pieces.size;
    const oldTokens = [...before.players.keys()].sort();

    net.frozen.add(leaderId); // kill -9 相当: タイマーが止まりリースは更新されない
    await net.run(1_000);
    assert.equal(follower.isLeader, false, "TTL 内はまだ昇格しない");
    await net.run(8_000);

    assert.equal(follower.isLeader, true, "TTL 失効後に昇格");
    assert.equal(follower.term, 2);
    assert.notEqual(follower.epoch, oldEpoch, "新 epoch");
    assert.equal(follower.epoch, "e2");
    const s = follower.state!;
    assert.equal(s.players.has(a.token), true);
    assert.equal(s.players.has(b.token), true);
    for (const t of oldTokens) assert.ok(s.players.has(t), `復元: ${t}`);
    assert.equal(s.phase, "playing");
    assert.equal(s.pieces.size, oldPieces);
    assert.equal(s.kings.A.x, oldKings.A.x);
    assert.equal(s.kings.B.y, oldKings.B.y);
    assert.deepEqual((await net.backend.snapshots.load())!.term, 2, "新リーダーが直後に保存");
    assert.ok(follower.seq > 0 && follower.seq >= stored.seq, "seq は snapshot から再開");
    assert.ok(follower.seq < oldSeq + 200);

    // tick が進む（NPC の動きなどで patch が出る）
    const seqAfterPromote = follower.seq;
    await net.run(5_000);
    assert.ok(follower.seq > seqAfterPromote, "tick / flush が動いている");

    // フォロワー時代からの購読者は新 epoch の snapshot を受け、その後 patch が連続する
    assert.ok(cf.snapshots.length >= 2, "epoch が変わったので snapshot を取り直した");
    const frames = cf.frames;
    const snap2 = frames.filter((f) => f.msg.type === "snapshot").at(-1)!;
    assert.equal(snap2.epoch, "e2");
    assert.equal((snap2.msg as { state: { you: string | null } }).state.you, a.pub);
    const after = frames.slice(frames.indexOf(snap2) + 1);
    assert.ok(after.length > 5);
    for (const f of after) assert.equal(f.epoch, "e2");
    for (let i = 1; i < after.length; i += 1) assert.equal(after[i].seq, after[i - 1].seq + 1);
    assert.equal(after[0].seq, snap2.seq + 1);

    // 旧 epoch の Last-Event-ID は snapshot フォールバック
    const old = new Collector();
    await follower.subscribe(a.token, `${oldEpoch}-${oldSeq}`, old.sink);
    assert.equal(old.snapshots.length, 1);
    assert.equal(old.snapshots[0].epoch, "e2");
    // 復元後も操作できる
    await joinVia(follower, "dave");
  });

  it("旧リーダーが復帰しても降格済みで tick せず、新リーダーの PatchLog / snapshot を壊さない", async () => {
    const { net, leader, follower } = await boot2();
    const leaderId = [...net.hubs].find(([, h]) => h === leader)![0];
    await joinVia(follower, "alice");
    await net.run(C.lobbyDelayMs + 3_000);
    net.frozen.add(leaderId);
    await net.run(9_000);
    assert.equal(follower.isLeader, true);
    const zombieSeq = leader.seq;
    const newSeq = follower.seq;
    assert.equal(leader.isLeader, true, "凍結中の旧リーダーは自分が降りたことをまだ知らない");

    net.frozen.delete(leaderId); // 復帰: 次のタイマーで renew が失敗して降格、または tick 前に fencing
    await net.run(3_000);
    assert.equal(leader.isLeader, false);
    assert.equal(leader.state, null);
    assert.equal(leader.seq, zombieSeq, "旧リーダーは seq を進めない");
    assert.equal(net.leaders().length, 1);
    assert.equal(await net.backend.patches.lastSeq(), follower.seq);
    assert.ok(follower.seq >= newSeq);
    const snap = await net.backend.snapshots.load();
    assert.equal(snap!.term, 2);
  });

  it("graceful stop はリースを解放し、最後の snapshot から欠損なく引き継ぐ", async () => {
    const { net, leader, follower } = await boot2();
    const j = await joinVia(follower, "alice");
    await net.run(2_500);
    await leader.stop();
    await net.run(1_700); // TTL を待たず次の step で取得できる
    assert.equal(follower.isLeader, true);
    assert.equal(follower.state!.players.has(j.token), true);
  });

  it("snapshot が壊れていれば空のアリーナで開始してログに残す（読めないだけなら出直す）", async () => {
    const net = new Net();
    await net.backend.snapshots.save({
      epoch: "old",
      seq: 9,
      term: 0,
      savedAt: 0,
      data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]),
    });
    const a = net.node("a");
    await a.start();
    await net.run(1_000);
    assert.equal(a.isLeader, true);
    assert.equal(a.state!.players.size, 0);
    assert.ok(net.logs.some((l) => l.level === "error" && /restore failed/.test(l.msg)));
  });

  it("snapshot の保存に失敗しても tick は止まらない", async () => {
    const net = new Net();
    const be = net.backend;
    const hub = new ClusterHub({
      nodeId: "a",
      backend: {
        lease: be.lease("a"),
        snapshots: { load: be.snapshots.load, save: async () => Promise.reject(new Error("redis down")) },
        patches: be.patches,
        bus: be.bus,
      },
      client: net.client,
      timers: net.clock,
      newEpoch: () => "e1",
      teamLobby: false,
      snapshotMs: 500,
      log: (level, msg) => net.logs.push({ level, msg }),
    });
    net.hubs.set("a", hub);
    await hub.start();
    await net.run(1_000);
    await hub.join(undefined, "x");
    const s0 = hub.seq;
    await net.run(C.lobbyDelayMs + 5_000);
    assert.equal(hub.isLeader, true);
    assert.ok(hub.seq > s0, "保存失敗中も flush が進む");
    assert.ok(net.logs.some((l) => /snapshot save failed/.test(l.msg)));
  });
});
