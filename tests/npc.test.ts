import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG as C } from "../lib/arena/config";
import * as E from "../lib/arena/engine";
import { driveNpcs } from "../lib/arena/npc";
import type { TeamId } from "../lib/arena/types";
import { T0, joinN, newArena, piece, seeded, startRound, teleport } from "./helpers";

const ok = (s: E.ArenaState) => assert.deepEqual(E.checkInvariants(s), []);
const owners = (s: E.ArenaState, team: TeamId): E.Player[] =>
  s.slots.filter((sl) => sl.team === team && sl.owner).map((sl) => sl.owner as E.Player);
const bots = (s: E.ArenaState): E.Player[] => [...s.players.values()].filter((p) => p.npc);

describe("NPC の参加・退出", () => {
  it("人間が 1 人なら各チームを目標人数まで NPC で埋める", () => {
    const s = newArena(1);
    E.join(s, undefined, T0);
    driveNpcs(s, T0, { targetPerTeam: 3 });
    assert.equal(owners(s, "A").length, 3);
    assert.equal(owners(s, "B").length, 3);
    assert.equal(bots(s).length, 5);
    for (const p of bots(s)) {
      assert.equal(p.online, true);
      assert.ok(p.name.startsWith("NPC"));
      assert.ok(p.pub.startsWith("n"));
    }
    ok(s);
  });

  it("人間が 0 人になったら NPC は全員引っ込む", () => {
    const s = newArena(2);
    const human = joinN(s, 1)[0];
    driveNpcs(s, T0, { targetPerTeam: 3 });
    assert.ok(bots(s).length > 0);

    E.leave(s, human.token, T0 + 1);
    driveNpcs(s, T0 + 2, { targetPerTeam: 3 });
    assert.equal(s.pieces.size, 0);
    assert.equal(
      s.slots.filter((sl) => sl.owner && sl.owner.npc).length,
      0,
    );
    E.tick(s, T0 + 3);
    assert.equal(bots(s).length, 0);
    ok(s);
  });

  it("人間が増えたら NPC から減らし、人間を優先する", () => {
    const s = newArena(3);
    joinN(s, 1);
    driveNpcs(s, T0, { targetPerTeam: 3 });
    assert.equal(bots(s).length, 5);

    joinN(s, 4, T0 + 10); // 合計 5 人（3 / 2）
    driveNpcs(s, T0 + 20, { targetPerTeam: 3 });
    assert.equal(owners(s, "A").length, 3);
    assert.equal(owners(s, "B").length, 3);
    assert.equal(bots(s).length, 1, "2 人側の 1 枠だけ NPC が残る");
    assert.ok(owners(s, "A").every((p) => !p.npc) || owners(s, "B").every((p) => !p.npc));
    ok(s);
  });

  it("teamLobby では engine のボットに任せ、NPC は補充しない", () => {
    const s = E.createArena({ teamLobby: true, rng: seeded(3) });
    E.join(s, undefined, T0);
    driveNpcs(s, T0, { targetPerTeam: 5 });
    assert.equal(s.slots.filter((sl) => sl.owner?.npc).length, 0);
    assert.equal(bots(s).length, 0);
    ok(s);
  });

  it("NPC は人間と区別して公開される", () => {
    const s = newArena(4);
    E.join(s, undefined, T0);
    driveNpcs(s, T0, { targetPerTeam: 2 });
    const pub = [...s.players.values()].map(E.toPublicPlayer);
    assert.ok(pub.some((p) => p.npc));
    assert.ok(pub.some((p) => !p.npc));
  });
});

describe("NPC の行動", () => {
  it("試合中は自分から動く", () => {
    const s = newArena(5);
    E.join(s, undefined, T0);
    driveNpcs(s, T0, { targetPerTeam: 2, thinkMs: 0, sacrificeChance: 0 });
    const now = startRound(s);

    let moved = false;
    let prev = new Map([...s.pieces].map(([id, p]) => [id, `${p.x},${p.y}`]));
    for (let i = 1; i <= 40 && !moved; i += 1) {
      const t = now + i * 1_000;
      for (const p of s.players.values()) if (!p.npc) p.lastInputAt = t;
      E.tick(s, t);
      driveNpcs(s, t, { targetPerTeam: 2, thinkMs: 0, sacrificeChance: 0 });
      for (const [id, p] of s.pieces) {
        if (prev.get(id) !== `${p.x},${p.y}`) moved = true;
      }
      prev = new Map([...s.pieces].map(([id, p]) => [id, `${p.x},${p.y}`]));
    }
    assert.ok(moved, "NPC が 1 回も動かなかった");
    ok(s);
  });

  it("未被弾の属性なら王へ犠牲に入る", () => {
    const s = newArena(6);
    E.join(s, undefined, T0);
    driveNpcs(s, T0, { targetPerTeam: 2, sacrificeChance: 1 });
    const now = startRound(s);

    const bot = [...s.players.values()].find((p) => p.npc && p.team === "A");
    assert.ok(bot, "A チームに NPC がいる");
    const pc = piece(s, bot);
    const king = s.kings.B;
    let spot: { x: number; y: number } | null = null;
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const x = king.x + dx;
      const y = king.y + dy;
      if (x >= 0 && x < C.boardW && y >= 0 && y < C.boardH && !s.occupancy.has(y * C.boardW + x)) {
        spot = { x, y };
        break;
      }
    }
    assert.ok(spot, "王の隣に空きマスがある");
    teleport(s, pc, spot.x, spot.y);
    bot.nextActAt = 0;
    s.rng = () => 0; // 犠牲の判断を必ず成功させる

    const before = s.kings.B.hits.length;
    driveNpcs(s, now + 1, { targetPerTeam: 2, thinkMs: 0, sacrificeChance: 1 });
    E.tick(s, now + 2); // 向きが決まったら自動前進で王に入る
    assert.equal(s.kings.B.hits.length, before + 1);
    assert.equal(pc.deadUntil !== null, true);
    ok(s);
  });

  it("死んだ NPC は未被弾の属性へ変えて復活する", () => {
    const s = newArena(7);
    E.join(s, undefined, T0);
    driveNpcs(s, T0, { targetPerTeam: 2 });
    const now = startRound(s);

    const bot = [...s.players.values()].find((p) => p.npc && p.team === "A");
    assert.ok(bot);
    const pc = piece(s, bot);
    pc.attr = "G";
    s.kings.B.hits = ["G"];
    s.occupancy.delete(pc.y * C.boardW + pc.x);
    pc.deadUntil = now + C.respawnMs;
    bot.pending = null;
    bot.nextActAt = 0;

    driveNpcs(s, now + 1, { targetPerTeam: 2 });
    const after = s.players.get(bot.token) as E.Player;
    assert.ok(after.pending?.attr === "C" || after.pending?.attr === "P");
  });
});
