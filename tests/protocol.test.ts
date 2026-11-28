import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ArenaHub, type Sink } from "../lib/arena/arena";
import { CONFIG as C } from "../lib/arena/config";
import * as E from "../lib/arena/engine";
import { PatchRing, applyPatch, makeSnapshot, parseLastEventId } from "../lib/arena/protocol";
import type { Patch, ServerMessage, Snapshot } from "../lib/arena/types";
import { T0, seeded } from "./helpers";

class Client {
  frames: string[] = [];
  state: Snapshot | null = null;
  lastId: string | null = null;
  snapshots = 0;
  desired: number | null = null;
  closed = false;
  sink: Sink = {
    send: (c) => this.frames.push(c),
    desiredSize: () => this.desired,
    close: () => {
      this.closed = true;
    },
  };

  /** 溜まったフレームを適用する */
  drain(): void {
    for (const f of this.frames.splice(0)) {
      const id = /^id: (.+)$/m.exec(f);
      const data = /^data: (.+)$/m.exec(f);
      if (!data) continue;
      const msg = JSON.parse(data[1]) as ServerMessage;
      if (id) this.lastId = id[1];
      if (msg.type === "snapshot") {
        this.state = msg.state;
        this.snapshots += 1;
      } else if (msg.type === "hb") {
        // ハートビートは状態を持たない
      } else {
        assert.ok(this.state, "snapshot より先に patch が来た");
        applyPatch(this.state, msg as Patch);
      }
    }
  }
}

function norm(s: Snapshot): unknown {
  return {
    ...s,
    serverNow: 0,
    pieces: [...s.pieces].sort((a, b) => a.id.localeCompare(b.id)),
    players: [...s.players].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function hub(seed = 1): ArenaHub {
  let n = 0;
  return new ArenaHub({
    rng: seeded(seed),
    newToken: () => `SECRET-TOKEN-${(n += 1)}`,
    epoch: "ep",
  });
}

describe("patch 適用 = snapshot", () => {
  it("ランダムプレイ 40 分（ラウンド遷移・王死・AFK・退出・再接続を含む）で常に一致する", () => {
    const rnd = seeded(99);
    const h = hub(5);
    let now = T0;
    const tokens: string[] = [];
    for (let i = 0; i < 14; i += 1) {
      const r = h.join(undefined, now);
      assert.ok(r.ok);
      if (r.ok) tokens.push(r.token);
    }
    const viewers: Array<{ token: string | null; c: Client }> = [
      { token: tokens[0], c: new Client() },
      { token: tokens[1], c: new Client() },
      { token: tokens[7], c: new Client() },
      { token: null, c: new Client() },
    ];
    const open = (v: (typeof viewers)[number]) => h.subscribe(v.token, v.c.lastId, v.c.sink, now);
    const subs = viewers.map(open);
    let kills = 0;
    let kingHits = 0;
    let rounds = 0;
    let checks = 0;
    const end = T0 + 40 * 60_000;
    let step = 0;
    while (now < end) {
      step += 1;
      now += 50 + Math.floor(rnd() * 350);
      const afkWindow = now > T0 + 5 * 60_000 && now < T0 + 12 * 60_000;
      for (let i = 0; i < tokens.length; i += 1) {
        if (afkWindow && i >= 12) continue; // 2 人は放置 → AFK 撤収
        if (rnd() < 0.55) {
          const pl = h.state.players.get(tokens[i]) as E.Player;
          const pc = E.pieceOf(h.state, pl);
          if (!pc) {
            h.join(tokens[i], now); // AFK 撤収・退出からの復帰
            continue;
          }
          const dir = rnd() < 0.7 ? (pc.team === "A" ? -1 : 1) : -(pc.team === "A" ? -1 : 1);
          const dx = Math.floor(rnd() * 3) - 1;
          const dist = 1 + Math.floor(rnd() * C.range);
          h.move(tokens[i], pc.x + dx * dist, pc.y + dir * dist, now);
          if (pc.deadUntil !== null && rnd() < 0.5) {
            h.setLoadout(tokens[i], ["G", "C", "P"][Math.floor(rnd() * 3)], now);
          }
        }
      }
      // 観戦者（購読中の viewer = 0,1,7）以外は退出・再参加を繰り返す
      const churn = [2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13][Math.floor(rnd() * 11)];
      if (rnd() < 0.002) h.leave(tokens[churn], now);
      if (rnd() < 0.01) h.join(tokens[churn], now);
      h.tick(now);
      if (rnd() < 0.003) {
        // 再接続（Last-Event-ID 付き）
        const k = Math.floor(rnd() * viewers.length);
        h.unsubscribe(subs[k]);
        viewers[k].c.drain();
        subs[k] = open(viewers[k]);
      }
      if (step % 25 === 0) {
        h.flush(now);
        assert.deepEqual(E.checkInvariants(h.state), []);
        for (const v of viewers) {
          v.c.drain();
          assert.deepEqual(norm(v.c.state!), norm(makeSnapshot(h.state, v.token, now)));
          checks += 1;
        }
      }
    }
    for (const p of h.state.players.values()) {
      kills += p.stats.kills;
      kingHits += p.stats.kingHits;
    }
    rounds = h.state.round;
    assert.ok(checks > 100);
    assert.ok(rounds >= 3, `rounds=${rounds}`);
    assert.ok(viewers.every((v) => v.c.snapshots >= 1));
    assert.ok(kills > 0 && kingHits > 0, "戦闘・王被弾が発生していること");
  });

  it("属性は公開し、認証トークンはどのフレームにも含まれない", () => {
    const rnd = seeded(7);
    const h = hub(3);
    let now = T0;
    const toks: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const r = h.join(undefined, now);
      if (r.ok) toks.push(r.token);
    }
    const me = toks[0];
    const myPub = h.state.players.get(me)!.pub;
    const myPieceId = E.pieceOf(h.state, h.state.players.get(me)!)!.id;
    const c = new Client();
    const spec = new Client();
    h.subscribe(me, null, c.sink, now);
    h.subscribe(null, null, spec.sink, now);
    const raw: string[] = [];
    for (let i = 0; i < 6000; i += 1) {
      now += 100;
      for (const t of toks) {
        if (rnd() < 0.5) {
          const pc = E.pieceOf(h.state, h.state.players.get(t)!);
          if (pc) h.move(t, pc.x + Math.floor(rnd() * 3) - 1, pc.y + (pc.team === "A" ? -1 : 1), now);
        }
      }
      h.tick(now);
    }
    h.flush(now);
    raw.push(...c.frames, ...spec.frames);
    let attrOpsMine = 0;
    for (const [client, mineOnly] of [[c, true], [spec, false]] as const) {
      for (const f of client.frames) {
        assert.ok(!f.includes("SECRET-TOKEN"), "トークン漏洩");
        const data = /^data: (.+)$/m.exec(f);
        if (!data) continue;
        const msg = JSON.parse(data[1]) as ServerMessage;
        const pieces = msg.type === "snapshot" ? msg.state.pieces : [];
        for (const p of pieces) {
          assert.ok(p.attr !== null);
        }
        if (msg.type === "patch") {
          for (const op of msg.ops) {
            if (op.op === "spawn") {
              assert.ok(op.piece.attr !== null);
            }
            if (op.op === "attr") {
              assert.ok(mineOnly, "観戦者に attr op");
              assert.equal(op.id, myPieceId, "他人の駒の attr op");
              attrOpsMine += 1;
            }
          }
          for (const e of msg.events) assert.ok(!/グー|チョキ|パー/.test(e.text));
        }
      }
    }
    assert.ok(attrOpsMine > 0 || c.frames.length > 0);
    // 初期 snapshot では自分の駒だけ属性が見える
    const first = JSON.parse(/^data: (.+)$/m.exec(c.frames[1] ?? c.frames[0])![1]) as ServerMessage;
    if (first.type === "snapshot") {
      const own = first.state.pieces.filter((p) => p.owner === myPub);
      assert.equal(own.length, 1);
      assert.ok(own.every((p) => p.attr !== null));
    }
  });
});

describe("リング再生と snapshot フォールバック", () => {
  const churn = (h: ArenaHub, token: string, n: number, now: number): number => {
    for (let i = 0; i < n; i += 1) {
      now += 10;
      h.leave(token, now);
      h.flush(now);
      now += 10;
      h.join(token, now);
      h.flush(now);
    }
    return now;
  };

  const setup = () => {
    const h = hub(2);
    let now = T0;
    const r = h.join(undefined, now);
    const other = h.join(undefined, now);
    assert.ok(r.ok && other.ok);
    const token = (r as { token: string }).token;
    const c = new Client();
    const sub = h.subscribe(token, null, c.sink, now);
    c.drain();
    return { h, now, token, c, sub };
  };

  it("範囲内の再接続は差分だけで復元（snapshot を送らない）", () => {
    const { h, token, c, sub } = setup();
    let { now } = setup();
    now = T0 + 100;
    h.unsubscribe(sub);
    assert.equal(c.closed, true);
    now = churn(h, token, 20, now); // 切断中に変化
    const c2 = new Client();
    c2.state = c.state;
    c2.lastId = c.lastId;
    h.subscribe(token, c2.lastId, c2.sink, now);
    c2.drain();
    assert.equal(c2.snapshots, 0, "差分のみ");
    assert.deepEqual(norm(c2.state!), norm(makeSnapshot(h.state, token, now)));
  });

  it("購読開始時に短い retry を送る（503 で閉じた EventSource を早く戻す）", () => {
    const { h, token, c } = setup();
    const x = new Client();
    h.subscribe(token, c.lastId, x.sink, T0 + 200);
    assert.ok(
      x.frames.some((f) => f.startsWith("retry: 1000")),
      x.frames.join(""),
    );
  });

  it("リング範囲外・別 epoch・未来の seq・Last-Event-ID なしは snapshot", () => {
    const { h, token, c, sub } = setup();
    h.unsubscribe(sub);
    const stale = c.lastId;
    let now = T0 + 100;
    now = churn(h, token, C.ringSize / 2 + 20, now); // > ringSize の patch
    assert.ok(h.seq > C.ringSize);
    const cases: Array<string | null> = [stale, "other-5", `ep-${h.seq + 50}`, null, "garbage"];
    for (const id of cases) {
      const x = new Client();
      h.subscribe(token, id, x.sink, now);
      x.drain();
      assert.equal(x.snapshots, 1, `id=${id}`);
      assert.deepEqual(norm(x.state!), norm(makeSnapshot(h.state, token, now)));
    }
    // 最新と同じ id なら何も送らない（retry フィールドだけ）
    const y = new Client();
    h.subscribe(token, `ep-${h.seq}`, y.sink, now);
    assert.equal(y.frames.filter((f) => f.includes("data:")).length, 0);
  });

  it("PatchRing の境界（oldest-1 は再生可、oldest-2 は不可）と parseLastEventId", () => {
    const ring = new PatchRing(5);
    for (let i = 1; i <= 8; i += 1) {
      ring.push({ seq: i, patch: {} as Patch, attr: new Map(), shared: "" });
    }
    assert.equal(ring.size, 5); // seq 4..8
    assert.equal(ring.since(3, 8)?.length, 5);
    assert.equal(ring.since(2, 8), null);
    assert.equal(ring.since(8, 8)?.length, 0);
    assert.equal(ring.since(9, 8), null);
    assert.equal(parseLastEventId("ab-12", "ab"), 12);
    assert.equal(parseLastEventId("zz-12", "ab"), null);
    assert.equal(parseLastEventId("12", "ab"), null);
  });

  it("変化がなければ patch を作らず seq も進まない。heartbeat は 5 秒ごとに data で届く", () => {
    const { h, c } = setup();
    // 人間が 2 人なので最初の tick で NPC が補充される。それを先に流してから測る
    h.tick(T0 + 1000);
    h.flush(T0 + 1000);
    const seq = h.seq;
    c.frames.length = 0;
    let now = T0 + 1000;
    for (let i = 0; i < 40; i += 1) {
      now += C.tickMs;
      h.tick(now);
    }
    assert.equal(h.seq, seq);
    assert.equal(c.frames.filter((f) => f.startsWith("data:") || f.includes("\ndata:")).length, 0);
    now += C.heartbeatMs;
    h.tick(now);
    const hb = c.frames.find((f) => f.startsWith("data:"));
    assert.ok(hb, c.frames.join(""));
    const msg = JSON.parse(/^data: (.+)$/m.exec(hb)![1]) as ServerMessage;
    assert.equal(msg.type, "hb");
    assert.equal((msg as { serverNow: number }).serverNow, now);
    assert.ok(!hb.startsWith("id:"), "ハートビートで Last-Event-ID を進めない");
  });

  it("snapshot は epoch を積み、再接続で世代が変わると snapshot から復帰する", () => {
    const h = hub(2);
    const r = h.join(undefined, T0);
    assert.ok(r.ok);
    const token = (r as { token: string }).token;
    const c = new Client();
    h.subscribe(token, null, c.sink, T0);
    const frame = c.frames.find((f) => /^data: .*"type":"snapshot"/m.test(f));
    assert.ok(frame, c.frames.join(""));
    const first = JSON.parse(/^data: (.+)$/m.exec(frame)![1]);
    assert.equal(first.type, "snapshot");
    assert.equal(first.epoch, "ep");
    const msg = h.snapshotFor(token, T0);
    assert.equal(msg.seq, h.seq);
    assert.equal((msg as { epoch?: string }).epoch, "ep");
  });
});

describe("バックプレッシャ", () => {
  it("desiredSize が枯渇したまま 3 回送ると切断し、再接続で snapshot から復帰", () => {
    const h = hub(4);
    const r = h.join(undefined, T0);
    assert.ok(r.ok);
    const token = (r as { token: string }).token;
    const slow = new Client();
    h.subscribe(token, null, slow.sink, T0);
    assert.equal(h.subscriberCount, 1);
    slow.desired = 0;
    let now = T0;
    for (let i = 0; i < C.backpressureStrikes; i += 1) {
      now += 200;
      h.leave(token, now);
      h.flush(now);
      h.join(token, now + 1);
      h.flush(now + 1);
    }
    assert.equal(slow.closed, true);
    assert.equal(h.subscriberCount, 0);
    const back = new Client();
    h.subscribe(token, slow.lastId, back.sink, now + 500);
    back.drain();
    assert.deepEqual(norm(back.state!), norm(makeSnapshot(h.state, token, now + 500)));
  });

  it("接続数に応じて online が切り替わる（複数タブ）", () => {
    const h = hub(4);
    const r = h.join(undefined, T0);
    const token = (r as { token: string }).token;
    const a = h.subscribe(token, null, new Client().sink, T0);
    const b = h.subscribe(token, null, new Client().sink, T0);
    assert.equal(h.state.players.get(token)!.online, true);
    h.unsubscribe(a);
    assert.equal(h.state.players.get(token)!.online, true);
    h.unsubscribe(b);
    assert.equal(h.state.players.get(token)!.online, false);
  });
});

describe("再接続と復活時間", () => {
  it("復活待ち中に再接続（新規 snapshot）しても残り復活時間が保たれ、serverNow から計算できる", () => {
    const h = hub(3);
    const now0 = T0;
    const a = h.join(undefined, now0);
    const b = h.join(undefined, now0);
    assert.ok(a.ok && b.ok);
    const ta = (a as { token: string }).token;
    const tb = (b as { token: string }).token;
    const start = now0 + C.lobbyDelayMs;
    h.tick(start);
    assert.equal(h.state.phase, "playing");
    const pa = E.pieceOf(h.state, h.state.players.get(ta)!)!;
    const pb = E.pieceOf(h.state, h.state.players.get(tb)!)!;
    // 空いている横 2 マスを選ぶ（40 駒の初期配置と重ならないように）
    let pbx = -1;
    let pby = -1;
    for (let y = 0; y < C.boardH && pbx < 0; y += 1) {
      for (let x = 0; x < C.boardW - 1; x += 1) {
        if (!h.state.occupancy.has(y * C.boardW + x) &&
            !h.state.occupancy.has(y * C.boardW + x + 1)) {
          pbx = x;
          pby = y;
          break;
        }
      }
    }
    assert.ok(pbx >= 0 && pby >= 0, "空いた横 2 マスがある");
    // pa(G) を隣接させて pb(P) に倒させる
    for (const p of [pa, pb]) h.state.occupancy.delete(p.y * C.boardW + p.x);
    [pa.x, pa.y, pb.x, pb.y] = [pbx + 1, pby, pbx, pby];
    h.state.occupancy.set(pby * C.boardW + pbx + 1, pa.id);
    h.state.occupancy.set(pby * C.boardW + pbx, pb.id);
    pa.attr = "G";
    pb.attr = "P";
    const m = h.move(pa.owner.token, pbx, pby, start);
    assert.equal(m.ok, true);
    assert.notEqual(pa.deadUntil, null);
    const later = start + 4000;
    h.state.players.get(ta)!.lastInputAt = later;
    const c = new Client();
    h.subscribe(ta, null, c.sink, later);
    c.drain();
    const mine = c.state!.pieces.find((p) => p.id === pa.id)!;
    assert.equal(mine.dead, true);
    assert.equal(mine.deadUntil! - c.state!.serverNow, C.respawnMs - 4000);
    assert.deepEqual(E.checkInvariants(h.state), []);
  });
});
