import assert from "node:assert/strict";
import { test } from "node:test";
import * as E from "../lib/arena/engine";
import { CONFIG } from "../lib/arena/config";
import { T0, joinN, piece, seeded, teleport } from "./helpers";

test("everyone selects a hand before COM fills both teams to 20", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(9) });
  const humans = joinN(s, 4);
  assert.equal(humans.filter((p) => E.toPublicPlayer(p).royal).length, 0, "人間は王にならない");
  assert.equal(s.pieces.size, 0);
  const at = T0 + CONFIG.lobbyDelayMs;
  for (const p of humans.slice(0, -1)) assert.ok(E.chooseHand(s, p.token, "C", at - 1));
  E.tick(s, at);
  assert.equal(s.phase, "lobby");
  assert.ok(E.chooseHand(s, humans[3].token, "P", at + 1));
  // 全員の準備が整うと COM が埋まり、王は NPC が担当して 6 秒のカウントダウンに入る
  assert.equal(s.slots.filter((slot) => slot.owner?.bot).length, 36);
  E.tick(s, at + 6_000);
  assert.equal(s.phase, "lobby");
  E.tick(s, at + 6_001);
  assert.equal(s.phase, "playing");
  assert.equal(s.slots.length, 40);
  assert.equal([...s.players.values()].filter((p) => p.bot).length, 36);
  assert.equal(s.pieces.size, 38);
  assert.equal(piece(s, humans[0]).attr, "C");
  assert.equal(piece(s, humans[3]).attr, "P");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("the king slot is NPC-only and is always seated", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(3) });
  const humans = joinN(s, 6);
  assert.ok(humans.every((p) => !E.toPublicPlayer(p).royal), "人間は王枠に入れない");
  E.tick(s, T0 + 1);
  for (const team of ["A", "B"] as const) {
    const royal = s.slots.find((sl) => sl.team === team && sl.index === CONFIG.slotsPerTeam)?.owner;
    assert.ok(royal, `${team} の王が座っている`);
    assert.equal(royal.bot, true, "王はサーバーが操作する");
    assert.equal(royal.npc, true, "王は NPC として公開される");
    assert.equal(E.toPublicPlayer(royal).royal, true);
  }
  // 人間が増減しても王枠は人間に渡らない
  const more = joinN(s, 2, T0 + 2);
  assert.ok(more.every((p) => !E.toPublicPlayer(p).royal));
});

test("friendly king overlap consumes the hand, grants speed, and never adds a hit", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(4) });
  const humans = joinN(s, 4);
  for (const p of humans) E.chooseHand(s, p.token, "G", T0);
  const at = T0 + 6000;
  E.tick(s, at);
  const hand = humans.find((p) => p.team === "A")!;
  const royal = [...s.players.values()].find(
    (p) => p.team === "A" && p.bot && E.toPublicPlayer(p).royal,
  )!;
  const king = s.kings.A;
  const adjacent = E.pieceAt(s, king.x, king.y - 1);
  if (adjacent && adjacent !== piece(s, hand)) teleport(s, adjacent, 0, 4);
  teleport(s, piece(s, hand), king.x, king.y - 1);
  assert.ok(E.move(s, hand.token, king.x, king.y, at).ok);
  assert.equal(piece(s, hand).deadUntil, at + 20_000);
  assert.equal(king.boostedUntil, at + 10_000);
  assert.deepEqual(king.hits, []);
  assert.ok(E.move(s, royal.token, king.x, king.y - 1, at).ok);
  assert.equal(king.readyAt, at + 1_500);
  assert.deepEqual(E.checkInvariants(s), []);
});

test("COM の移動タイミングは駒ごとにランダムにばらける", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(12) });
  const humans = joinN(s, 2);
  for (const p of humans) E.chooseHand(s, p.token, "G", T0);
  E.tick(s, T0 + 6000);
  assert.equal(s.phase, "playing");
  const bots = [...s.players.values()].filter((p) => p.bot);
  assert.equal(bots.length, 38);
  const times = bots.map((b) => b.nextActAt);
  assert.ok(new Set(times).size > bots.length / 2, "初回の行動時刻がばらけている");
  const firstAct = T0 + 6000 + 1_500;
  assert.ok(Math.min(...times) >= firstAct, "COM は開始直後には動かない");
  assert.ok(Math.max(...times) <= firstAct + CONFIG.botJitterMs, "待ちは上限内");
});

test("round starts with 20 pieces per side in shogi positions after a countdown departure", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(8) });
  const players = joinN(s, 4);
  for (const p of players) assert.ok(E.chooseHand(s, p.token, "G", T0));
  assert.ok(E.leave(s, players[0].token, T0 + 100));
  E.tick(s, T0 + 6000);
  assert.equal(s.phase, "playing");
  for (const team of ["A", "B"] as const) {
    const pieces = [...s.pieces.values()].filter((p) => p.team === team);
    assert.equal(pieces.length + 1, 20);
    const rows = Array.from({ length: 3 }, (_, row) => {
      const y = team === "A" ? 8 - row : row;
      return pieces.filter((p) => p.y === y).map((p) => p.x).sort((a, b) => a - b);
    });
    assert.deepEqual(rows, [[0, 1, 2, 3, 5, 6, 7, 8], [1, 7], [0, 1, 2, 3, 4, 5, 6, 7, 8]]);
    assert.equal(s.kings[team].x, 4);
    assert.equal(s.kings[team].y, team === "A" ? 8 : 0);
  }
  assert.deepEqual(E.checkInvariants(s), []);
});
