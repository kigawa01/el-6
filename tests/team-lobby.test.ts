import assert from "node:assert/strict";
import { test } from "node:test";
import * as E from "../lib/arena/engine";
import { CONFIG } from "../lib/arena/config";
import { T0, joinN, piece, seeded, teleport } from "./helpers";

test("everyone selects a hand before COM fills both teams to 20", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(9) });
  const humans = joinN(s, 4);
  const hands = humans.filter((p) => !E.toPublicPlayer(p).royal);
  assert.equal(hands.length, 2);
  assert.equal(s.pieces.size, 0);
  const at = T0 + CONFIG.lobbyDelayMs;
  assert.ok(E.chooseHand(s, hands[0].token, "C", at - 1));
  E.tick(s, at);
  assert.equal(s.phase, "lobby");
  assert.ok(E.chooseHand(s, hands[1].token, "P", at + 1));
  const royals = humans.filter((p) => E.toPublicPlayer(p).royal);
  assert.ok(E.chooseHand(s, royals[0].token, null, at + 1));
  E.tick(s, at + 500);
  assert.equal(s.phase, "lobby");
  assert.ok(E.chooseHand(s, royals[1].token, null, at + 501));
  assert.equal(s.slots.filter((slot) => slot.owner?.bot).length, 36);
  E.tick(s, at + 6500);
  assert.equal(s.phase, "lobby");
  E.tick(s, at + 6501);
  assert.equal(s.phase, "playing");
  assert.equal(s.slots.length, 40);
  assert.equal([...s.players.values()].filter((p) => p.bot).length, 36);
  assert.equal(s.pieces.size, 38);
  assert.equal(piece(s, hands[0]).attr, "C");
  assert.equal(piece(s, hands[1]).attr, "P");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("friendly king overlap consumes the hand, grants speed, and never adds a hit", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(4) });
  const humans = joinN(s, 4);
  for (const p of humans) E.chooseHand(s, p.token, E.toPublicPlayer(p).royal ? null : "G", T0);
  const at = T0 + 6000;
  E.tick(s, at);
  const hand = humans.find((p) => p.team === "A" && !E.toPublicPlayer(p).royal)!;
  const royal = humans.find((p) => p.team === "A" && E.toPublicPlayer(p).royal)!;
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

test("round starts with 20 pieces per side in shogi positions after a countdown departure", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(8) });
  const players = joinN(s, 4);
  for (const p of players) {
    assert.ok(E.chooseHand(s, p.token, E.toPublicPlayer(p).royal ? null : "G", T0));
  }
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
