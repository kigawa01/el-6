import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG as C } from "../lib/arena/config";
import * as E from "../lib/arena/engine";
import { PERSIST_VERSION, deserializeArena, serializeArena } from "../lib/arena/persist";
import { ArenaHub } from "../lib/arena/arena";
import { duel, piece, seeded, setAttr, teleport } from "./helpers";

describe("状態の保存と復元", () => {
  it("往復しても players / pieces / occupancy / 王 / 得点が一致し、owner の参照も復元される", () => {
    const { s, a, b, now } = duel(7);
    // 何手か動かして状態を作る
    const pa = piece(s, a);
    const pb = piece(s, b);
    setAttr(pa, "G");
    setAttr(pb, "P");
    teleport(s, pa, 4, 4);
    teleport(s, pb, 4, 3);
    s.scores.A = 5;
    const r = E.move(s, a.token, 4, 3, now + 1);
    assert.equal(r.ok, true);

    const wire = serializeArena(s);
    assert.equal(wire.v, PERSIST_VERSION);
    const back = deserializeArena(JSON.parse(JSON.stringify(wire)));
    assert.ok(back, "復元できる");
    assert.equal(back.players.size, s.players.size);
    assert.equal(back.pieces.size, s.pieces.size);
    assert.equal(back.occupancy.size, s.occupancy.size);
    assert.deepEqual(back.kings, s.kings);
    assert.deepEqual(back.scores, s.scores);
    assert.equal(back.phase, s.phase);
    assert.equal(back.round, s.round);
    assert.deepEqual(E.checkInvariants(back), []);

    // Piece.owner は players の同一オブジェクトを指す（参照が切れていない）
    for (const p of back.pieces.values()) {
      assert.equal(p.owner, back.players.get(p.owner.token));
    }
    // トークンで参加を引き継げる（復元後も操作できる）
    const me = back.players.get(a.token);
    assert.ok(me);
    assert.equal(E.pieceOf(back, me)?.id, pa.id);
  });

  it("バージョン違い・欠損・不整合は null（新しいアリーナで始める）", () => {
    const { s } = duel(3);
    const wire = serializeArena(s);
    assert.equal(deserializeArena({ ...wire, v: 999 }), null);
    assert.equal(deserializeArena({ ...wire, players: null }), null);
    assert.equal(deserializeArena(null), null);
    // 王セルの予約が壊れている状態は使わない
    const broken = { ...wire, occupancy: [] as [number, string][] };
    assert.equal(deserializeArena(broken), null);
    // 存在しない owner を指す駒
    const phantom = { ...wire, pieces: [{ ...wire.pieces[0], owner: "nobody" }] };
    assert.equal(deserializeArena(phantom), null);
  });

  it("occupancy と駒の位置が一致し、駒数が上限を超えない", () => {
    const { s } = duel(11);
    const back = deserializeArena(serializeArena(s));
    assert.ok(back);
    assert.ok(back.pieces.size <= C.maxPlayers * 2 + 2);
    for (const p of back.pieces.values()) {
      if (p.deadUntil !== null) continue;
      assert.equal(back.occupancy.get(p.y * C.boardW + p.x), p.id);
    }
  });

  it("ArenaHub は復元した状態をそのまま使う", () => {
    const { s } = duel(5);
    const back = deserializeArena(serializeArena(s));
    assert.ok(back);
    const hub = new ArenaHub({ seed: back });
    assert.equal(hub.state, back);
    assert.equal(hub.state.phase, "playing");
    assert.equal(hub.state.players.size, s.players.size);
  });

  it("保存状態のモードが違うときは復元せず、新しいアリーナで始める", () => {
    // 従来モード（王なし 19 枠）の状態を、チームロビー（王様込み 20 枠）のハブへ渡す
    const { s } = duel(5);
    const back = deserializeArena(serializeArena(s));
    assert.ok(back);
    const hub = new ArenaHub({ teamLobby: true, seed: back });
    assert.notEqual(hub.state, back);
    assert.equal(hub.state.teamLobby, true);
    assert.equal(hub.state.phase, "lobby");
    assert.equal(hub.state.slots.length, (C.slotsPerTeam + 1) * 2);
    assert.deepEqual(E.checkInvariants(hub.state), []);

    // 逆向き（チームロビーの状態を従来モードのハブへ）も復元しない
    const tl = E.createArena({ teamLobby: true, rng: seeded(1) });
    const hub2 = new ArenaHub({ seed: tl });
    assert.notEqual(hub2.state, tl);
    assert.equal(hub2.state.teamLobby, false);
    assert.equal(hub2.state.slots.length, C.slotsPerTeam * 2);
  });
});
