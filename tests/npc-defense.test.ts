import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIG as C } from "../lib/arena/config";
import * as E from "../lib/arena/engine";
import { PERSONAS, PERSONA_IDS } from "../lib/arena/persona";
import type { Attr } from "../lib/arena/types";
import { T0, joinN, piece, seeded, teleport } from "./helpers";

const cheb = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

const DIRS: Array<[number, number]> = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1],
];

const isFree = (s: E.ArenaState, x: number, y: number): boolean =>
  x >= 0 && y >= 0 && x < C.boardW && y < C.boardH && !s.occupancy.has(y * C.boardW + x);

const losesTo = (a: Attr): Attr => (a === "G" ? "P" : a === "C" ? "G" : "C");
/** a が勝てる相手の属性 */
const beatsFrom = (a: Attr): Attr => (a === "G" ? "C" : a === "C" ? "P" : "G");

/** A 側 1 人を NPC 化した、駒が 2 つだけの疎な盤面を作る */
function sparseBot(seed: number) {
  const s = E.createArena({ rng: seeded(seed) });
  const humans = joinN(s, 2);
  const now = T0 + C.lobbyDelayMs;
  E.tick(s, now);
  assert.equal(s.phase, "playing");
  const a = humans.find((p) => p.team === "A") as E.Player;
  const b = humans.find((p) => p.team === "B") as E.Player;
  a.bot = true;
  a.npc = true;
  return { s, a, b, now, king: s.kings.A, dp: piece(s, a), ep: piece(s, b) };
}

/**
 * 守る側を王から dDist の空きマスへ、敵を守る側から eDist（王から eKingMax 以内）へ置く。
 * 守る側が敵へ近づける配置を作る。
 */
function placePair(
  s: E.ArenaState,
  king: { x: number; y: number },
  dp: E.Piece,
  ep: E.Piece,
  dDist: number,
  eDist: number,
  eKingMax: number,
): { d: { x: number; y: number }; e: { x: number; y: number } } {
  for (let dy = -dDist; dy <= dDist; dy += 1) {
    for (let dx = -dDist; dx <= dDist; dx += 1) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== dDist) continue;
      const d = { x: king.x + dx, y: king.y + dy };
      if (!isFree(s, d.x, d.y)) continue;
      for (let ey = -eDist; ey <= eDist; ey += 1) {
        for (let ex = -eDist; ex <= eDist; ex += 1) {
          if (Math.max(Math.abs(ex), Math.abs(ey)) !== eDist) continue;
          const e = { x: d.x + ex, y: d.y + ey };
          if (!isFree(s, e.x, e.y) || cheb(e, king) > eKingMax) continue;
          teleport(s, dp, d.x, d.y);
          teleport(s, ep, e.x, e.y);
          return { d, e };
        }
      }
    }
  }
  throw new Error("配置できる空きマスが見つからない");
}

test("NPC は王に迫る敵が倒せないとき、攻めずに王との間へ寄る", () => {
  const { s, a, now, king, dp, ep } = sparseBot(41);
  const { d, e } = placePair(s, king, dp, ep, 3, 2, 3);
  ep.attr = losesTo(dp.attr); // 守る側は勝てない

  const top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top, "移動先がある");
  assert.ok(cheb(top, e) < cheb(d, e), "迫る敵へ近づく");
  assert.ok(cheb(top, king) <= cheb(d, king), "王から離れない");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("NPC は王に迫る敵に勝てるとき、その敵を優先して倒す", () => {
  const { s, a, now, king, dp, ep } = sparseBot(42);
  const { e } = placePair(s, king, dp, ep, 1, 1, 2);
  ep.attr = beatsFrom(dp.attr); // 守る側が勝つ

  const top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top, "移動先がある");
  assert.deepEqual({ x: top.x, y: top.y }, e, "迫る敵を攻撃する");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("敵が王から遠いとき、王から離れた NPC は敵王へ進む", () => {
  const { s, a, now, king, dp, ep } = sparseBot(43);
  const enemyKing = s.kings.B;
  // 敵を盤の中央へ逃がし、攻め役だけ王から 3 マス離して置く
  teleport(s, ep, 4, 4);
  const d = DIRS.map(([dx, dy]) => ({ x: king.x + dx * 3, y: king.y + dy * 3 }))
    .find((c) => isFree(s, c.x, c.y) && cheb(c, king) === 3);
  assert.ok(d, "王から 3 マスの空きマスがある");
  teleport(s, dp, d.x, d.y);

  const top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top, "移動先がある");
  assert.ok(cheb(top, enemyKing) < cheb(d, enemyKing), "守りではなく敵王へ近づく");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("敵が遠くても、王の周囲 2 マスの NPC は王のそばに留まる", () => {
  const { s, a, now, king, dp, ep } = sparseBot(44);
  teleport(s, ep, 7, 4); // 遠くへ
  const d = DIRS.map(([dx, dy]) => ({ x: king.x + dx, y: king.y + dy }))
    .find((c) => isFree(s, c.x, c.y));
  assert.ok(d, "王の隣に空きマスがある");
  teleport(s, dp, d.x, d.y);

  const top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top, "移動先がある");
  assert.ok(cheb(top, king) <= 2, "王の周囲 2 マスから離れない");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("敵王が最後の 1 被弾を待つとき、守りの NPC も決めに行く", () => {
  const { s, a, now, king, dp, ep } = sparseBot(45);
  const enemyKing = s.kings.B;
  teleport(s, ep, 7, 4); // 味方の王には脅威なし
  const d = DIRS.map(([dx, dy]) => ({ x: king.x + dx, y: king.y + dy }))
    .find((c) => isFree(s, c.x, c.y));
  assert.ok(d, "王の隣に空きマスがある");
  teleport(s, dp, d.x, d.y);
  s.kings.B.hits = ["G", "C"];
  dp.attr = "P"; // まだ未被弾 → 王を仕留められる

  const top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top, "移動先がある");
  assert.ok(cheb(top, enemyKing) < cheb(d, enemyKing), "守りを捨てて敵王へ向かう");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("COM ごとに性格が割り当たり、公開データにラベルが付く", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(51) });
  const humans = joinN(s, 2);
  for (const p of humans) E.chooseHand(s, p.token, "G", T0);
  E.tick(s, T0 + C.lobbyDelayMs);
  assert.equal(s.phase, "playing");
  const bots = [...s.players.values()].filter((p) => p.bot);
  assert.equal(bots.length, 38);
  const kinds = new Set(bots.map((p) => p.persona));
  assert.ok(kinds.size >= 3, `性格の種類が少なすぎる: ${[...kinds].join(",")}`);
  for (const bot of bots) {
    assert.ok(bot.persona && PERSONA_IDS.includes(bot.persona));
    assert.equal(E.toPublicPlayer(bot).trait, PERSONAS[bot.persona].label);
  }
  for (const human of humans) {
    assert.equal(human.persona, undefined);
    assert.equal(E.toPublicPlayer(human).trait, undefined);
  }
  assert.deepEqual(E.checkInvariants(s), []);
});

test("攻め型は王のそばでも敵王へ進み、守り型は王のそばに留まる", () => {
  const { s, a, now, king, dp, ep } = sparseBot(52);
  const enemyKing = s.kings.B;
  teleport(s, ep, 7, 4); // 自陣王への脅威は無し
  const d = DIRS.map(([dx, dy]) => ({ x: king.x + dx, y: king.y + dy }))
    .find((c) => isFree(s, c.x, c.y));
  assert.ok(d, "王の隣に空きマスがある");
  teleport(s, dp, d.x, d.y);

  a.persona = "attacker";
  const atk = E.rankBotMoves(s, a, now)[0];
  assert.ok(atk, "攻め型の移動先がある");
  assert.ok(cheb(atk, enemyKing) < cheb(d, enemyKing), "攻め型は敵王へ向かう");

  a.persona = "guardian";
  const gd = E.rankBotMoves(s, a, now)[0];
  assert.ok(gd, "守り型の移動先がある");
  assert.ok(cheb(gd, king) <= 3, "守り型は王の近くに留まる");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("狩り型は敵王より近くの敵駒を追う", () => {
  const { s, a, now, dp, ep } = sparseBot(53);
  teleport(s, dp, 6, 6);
  teleport(s, ep, 8, 6); // 自陣王から 4 マスで脅威にならない
  a.persona = "hunter";

  const top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top, "移動先がある");
  assert.ok(cheb(top, { x: ep.x, y: ep.y }) < cheb(dp, { x: ep.x, y: ep.y }), "近くの敵へ近づく");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("イベントログでは COM に性格ラベルが付く", () => {
  const { s, a, b, now, dp, ep } = sparseBot(54);
  a.persona = "attacker";
  b.bot = true;
  b.npc = true;
  b.persona = "hunter";
  teleport(s, dp, 4, 4);
  teleport(s, ep, 5, 4);
  dp.attr = "G";
  ep.attr = "C"; // G が C に勝つ

  assert.ok(E.move(s, a.token, 5, 4, now).ok);
  const last = s.events[s.events.length - 1];
  assert.ok(last.text.includes(`${a.pub}・攻`), last.text);
  assert.ok(last.text.includes(`${b.pub}・狩`), last.text);
});
