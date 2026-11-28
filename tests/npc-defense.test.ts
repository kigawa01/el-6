import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIG as C } from "../lib/arena/config";
import * as E from "../lib/arena/engine";
import { KING_PERSONA, PERSONA_IDS } from "../lib/arena/persona";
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

test("COM ごとに性格が割り当たり、公開データにはラベルを出さない", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(51) });
  const humans = joinN(s, 2);
  for (const p of humans) E.chooseHand(s, p.token, "G", T0);
  E.tick(s, T0 + C.lobbyDelayMs);
  assert.equal(s.phase, "playing");
  const bots = [...s.players.values()].filter((p) => p.bot);
  assert.equal(bots.length, 38);
  const kinds = new Set(bots.map((p) => p.persona));
  assert.ok(kinds.size >= 3, `性格の種類が少なすぎる: ${[...kinds].join(",")}`);
  const royals = bots.filter((p) => E.toPublicPlayer(p).royal);
  assert.equal(royals.length, 2, "両チームに王がいる");
  for (const bot of royals) {
    assert.equal(bot.persona, KING_PERSONA, "王の性格は固定");
  }
  for (const bot of bots) {
    assert.ok(bot.persona && PERSONA_IDS.includes(bot.persona));
    assert.equal("trait" in E.toPublicPlayer(bot), false);
  }
  for (const human of humans) {
    assert.equal(human.persona, undefined);
    assert.equal("trait" in E.toPublicPlayer(human), false);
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

test("守り型は自陣王が 2 被弾になると守りを広げる", () => {
  const { s, a, now, king, dp, ep } = sparseBot(56);
  const enemyKing = s.kings.B;
  teleport(s, ep, 8, 4); // 自陣王への脅威は無し
  const d = DIRS.map(([dx, dy]) => ({ x: king.x + dx * 4, y: king.y + dy * 4 }))
    .find((c) => isFree(s, c.x, c.y) && cheb(c, king) === 4);
  assert.ok(d, "王から 4 マスの空きマスがある");
  teleport(s, dp, d.x, d.y);
  a.persona = "guardian";

  // 無傷なら攻めに出る（王の近くに留まらない）
  s.kings.A.hits = [];
  const attack = E.rankBotMoves(s, a, now)[0];
  assert.ok(attack, "移動先がある");
  assert.ok(cheb(attack, enemyKing) < cheb(d, enemyKing), "無傷なら敵王へ向かう");

  // 2 被弾なら守りを広げて王のそばへ戻る
  s.kings.A.hits = ["G", "C"];
  const cover = E.rankBotMoves(s, a, now)[0];
  assert.ok(cover, "移動先がある");
  assert.ok(cheb(cover, king) <= 4, "守り型は王の近くへ戻る");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("狩り型は撃破数の多い敵を優先して狙う", () => {
  const { s, a, now, dp, ep } = sparseBot(57);
  const acePlayer = E.addNpc(s, "B", now);
  assert.ok(acePlayer, "2 体目の敵を作れる");
  const ace = piece(s, acePlayer);
  teleport(s, dp, 4, 4);
  teleport(s, ep, 6, 2);
  teleport(s, ace, 2, 2);
  acePlayer.stats.kills = 4;
  a.persona = "hunter";
  dp.attr = "G";
  ep.attr = "P";
  ace.attr = "P"; // どちらにも負けるので攻撃ではなく接近を選ぶ

  const top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top, "移動先がある");
  assert.ok(cheb(top, ace) < cheb(dp, ace), "撃破数の多い敵へ近づく");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("攻め型は決め場面で味方を共食いして加速する", () => {
  const { s, a, now, dp } = sparseBot(61);
  const allyPlayer = E.addNpc(s, "A", now);
  assert.ok(allyPlayer, "味方の NPC を作れる");
  const ally = piece(s, allyPlayer);
  teleport(s, dp, 4, 4);
  teleport(s, ally, 5, 4);
  dp.attr = "G";
  ally.attr = "C"; // G が勝つ
  a.persona = "attacker";
  // 敵王 (4,0) まで 4 マス、G は未被弾 → 決め場面

  const top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top, "移動先がある");
  assert.deepEqual({ x: top.x, y: top.y }, { x: 5, y: 4 }, "味方を食べて加速する");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("守り型は共食いせず、人間の味方と王が危ないときは誰も食べない", () => {
  const { s, a, now, dp } = sparseBot(62);
  const allyPlayer = E.addNpc(s, "A", now);
  assert.ok(allyPlayer);
  const ally = piece(s, allyPlayer);
  teleport(s, dp, 4, 4);
  teleport(s, ally, 5, 4);
  dp.attr = "G";
  ally.attr = "C";
  const allyCell = { x: 5, y: 4 };

  // 人間の味方は、攻め型でも食べない
  a.persona = "attacker";
  allyPlayer.npc = false;
  let top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top);
  assert.notDeepEqual({ x: top.x, y: top.y }, allyCell, "人間は食べない");

  // 守り型は bot の味方も、決め場面でなければ食べない
  a.persona = "guardian";
  allyPlayer.npc = true;
  s.kings.B.hits = ["G"]; // 自分の属性は既に被弾 → race ではない
  top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top);
  assert.notDeepEqual({ x: top.x, y: top.y }, allyCell, "守り型は食べない");

  // 自陣王が 2 被弾なら、攻め型でも食べない
  a.persona = "attacker";
  s.kings.B.hits = [];
  s.kings.A.hits = ["G", "C"];
  top = E.rankBotMoves(s, a, now)[0];
  assert.ok(top);
  assert.notDeepEqual({ x: top.x, y: top.y }, allyCell, "王が危ないときは食べない");
  assert.deepEqual(E.checkInvariants(s), []);
});
