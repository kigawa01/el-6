import assert from "node:assert/strict";
import { test } from "node:test";
import * as E from "../lib/arena/engine";
import { CONFIG } from "../lib/arena/config";
import { T0, joinN, piece, seeded, teleport } from "./helpers";

test("半数が準備すると COM が埋まり、5 秒後に試合が始まる", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(9) });
  const humans = joinN(s, 4);
  assert.equal(humans.filter((p) => E.toPublicPlayer(p).royal).length, 0, "人間は王にならない");
  assert.equal(s.pieces.size, 0);
  const at = T0 + CONFIG.lobbyDelayMs;
  // 4 人中 2 人（半数）の準備でカウントダウンに入る
  for (const p of humans.slice(0, -1)) assert.ok(E.chooseHand(s, p.token, "C", at - 1));
  E.tick(s, at);
  assert.equal(s.phase, "lobby");
  assert.equal(s.phaseEndsAt, at - 1 + CONFIG.startCountdownMs);
  // カウントダウン中も受け付ける
  assert.ok(E.chooseHand(s, humans[3].token, "P", at + 1));
  assert.equal(s.slots.filter((slot) => slot.owner?.bot).length, 36);
  E.tick(s, at + 1 + CONFIG.startCountdownMs);
  assert.equal(s.phase, "playing");
  assert.equal(s.slots.length, 40);
  assert.equal([...s.players.values()].filter((p) => p.bot).length, 36);
  assert.equal(s.pieces.size, 38);
  assert.equal(piece(s, humans[0]).attr, "C");
  assert.equal(piece(s, humans[3]).attr, "P");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("半数未満では始まらず、カウントダウン中に押さなかった人は観戦になる", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(5) });
  const humans = joinN(s, 4);
  const at = T0 + CONFIG.lobbyDelayMs;
  assert.ok(E.chooseHand(s, humans[0].token, "C", at - 1));
  E.tick(s, at);
  assert.equal(s.phase, "lobby");
  assert.equal(s.phaseEndsAt, null, "半数未満ではカウントダウンに入らない");

  assert.ok(E.chooseHand(s, humans[1].token, "G", at));
  const end = at + CONFIG.startCountdownMs;
  assert.equal(s.phaseEndsAt, end);
  // カウントダウン中に押した人は参加できる
  assert.ok(E.chooseHand(s, humans[2].token, "P", end - 100));
  E.tick(s, end - 1);
  assert.equal(s.phase, "lobby");
  E.tick(s, end);

  assert.equal(s.phase, "playing");
  assert.equal(humans[3].status, "away", "押さなかった人は観戦");
  assert.equal(humans[3].slot, null);
  assert.equal(E.pieceOf(s, humans[3]), null);
  assert.equal(piece(s, humans[2]).attr, "P");
  assert.equal(s.slots.filter((sl) => sl.owner).length, 40, "空いた席は COM が埋める");
  assert.equal(s.pieces.size, 38);
  assert.deepEqual(E.checkInvariants(s), []);
});

test("the king slot is NPC-only and is always seated", () => {  const s = E.createArena({ teamLobby: true, rng: seeded(3) });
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

test("試合中の途中参加はボットと入れ替わり、その駒を引き継ぐ", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(12) });
  const humans = joinN(s, 4);
  for (const p of humans) {
    E.chooseHand(s, p.token, E.toPublicPlayer(p).royal ? null : "G", T0);
  }
  const at = T0 + CONFIG.lobbyDelayMs;
  E.tick(s, at);
  assert.equal(s.phase, "playing");
  assert.equal(s.slots.filter((sl) => sl.owner).length, 40);
  const botsBefore = s.slots.filter((sl) => sl.owner?.bot).length;
  assert.equal(botsBefore, 36);

  // 手番のボットが持っている駒の位置と属性を記録しておく
  const before = new Map<string, { x: number; y: number; attr: string }>();
  for (const sl of s.slots) {
    if (!sl.owner?.bot || sl.index === CONFIG.slotsPerTeam) continue;
    const pc = s.pieces.get(`${sl.team}${sl.index}`);
    if (pc) before.set(`${sl.team}${sl.index}`, { x: pc.x, y: pc.y, attr: pc.attr });
  }

  const r = E.join(s, undefined, at + 1_000);
  assert.ok(r.ok);
  const me = s.players.get(r.token)!;
  assert.equal(me.status, "active");
  assert.ok(me.team && me.slot !== null);
  assert.equal(s.slots.filter((sl) => sl.owner).length, 40, "人数は 40 のまま");
  assert.equal(s.slots.filter((sl) => sl.owner?.bot).length, botsBefore - 1, "ボットが 1 体減る");
  assert.deepEqual(E.checkInvariants(s), []);

  const id = `${me.team}${me.slot}`;
  const pc = E.pieceOf(s, me);
  assert.ok(pc, "引き継いだ駒がある");
  assert.equal(pc.owner, me);
  const prev = before.get(id);
  assert.ok(prev, "引き継ぎ元のボットの駒を記録している");
  assert.deepEqual({ x: pc.x, y: pc.y, attr: pc.attr }, prev);
  assert.equal(me.hand, pc.attr, "次ラウンドも同じ属性で出られる");

  // 人間の人数はチーム間で 1 人差までに保たれる
  const hA = s.slots.filter((sl) => sl.team === "A" && sl.owner && !sl.owner.bot).length;
  const hB = s.slots.filter((sl) => sl.team === "B" && sl.owner && !sl.owner.bot).length;
  assert.ok(Math.abs(hA - hB) <= 1);
});

test("試合中に人間が退出しても、ボットで 40 人に戻る", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(8) });
  const humans = joinN(s, 2);
  for (const p of humans) {
    E.chooseHand(s, p.token, E.toPublicPlayer(p).royal ? null : "G", T0);
  }
  const at = T0 + CONFIG.lobbyDelayMs;
  E.tick(s, at);
  assert.equal(s.slots.filter((sl) => sl.owner).length, 40);

  E.leave(s, humans[0].token, at + 100);
  assert.equal(s.slots.filter((sl) => sl.owner).length, 39);
  E.tick(s, at + 1_600); // ボット補充は 350ms 間隔（開始直後は 1.5 秒待つ）
  assert.equal(s.slots.filter((sl) => sl.owner).length, 40, "ボットで埋め戻す");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("試合中に人間が全員いなくなると、プレイヤー不在を理由に終了する", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(8) });
  const humans = joinN(s, 2);
  for (const p of humans) E.chooseHand(s, p.token, "G", T0);
  const at = T0 + CONFIG.lobbyDelayMs;
  E.tick(s, at);
  assert.equal(s.phase, "playing");

  for (const p of humans) E.leave(s, p.token, at + 100);
  E.tick(s, at + 1_600);
  assert.equal(s.phase, "result");
  assert.equal(s.result?.winner, "draw");
  assert.equal(s.result?.reason, "noPlayers");
  assert.ok(
    s.events.some((e) => e.text.includes("プレイヤーがいなくなったため終了")),
    "ログにも終了理由が残る",
  );
  assert.deepEqual(E.checkInvariants(s), []);
});

test("王枠以外がすべて人間で埋まると、次の参加者は観戦待ちになる", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(5) });
  const humans = joinN(s, 38);
  assert.ok(humans.every((p) => !E.toPublicPlayer(p).royal), "人間は王にならない");
  for (const p of humans) E.chooseHand(s, p.token, "G", T0);
  const at = T0 + CONFIG.lobbyDelayMs;
  E.tick(s, at);
  assert.equal(s.phase, "playing");
  assert.equal(s.slots.filter((sl) => sl.owner).length, 40, "王 2 + 人間 38");

  const extra = joinN(s, 1, at + 100)[0];
  assert.equal(extra.status, "waiting");
  assert.equal(extra.slot, null);
  assert.deepEqual(E.checkInvariants(s), []);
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
  E.tick(s, T0 + CONFIG.startCountdownMs + 1);
  assert.equal(s.phase, "playing");
  const bots = [...s.players.values()].filter((p) => p.bot);
  assert.equal(bots.length, 38);
  const times = bots.map((b) => b.nextActAt);
  assert.ok(new Set(times).size > bots.length / 2, "初回の行動時刻がばらけている");
  const firstAct = T0 + CONFIG.startCountdownMs + 1_500;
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

test("一人だけでも開始でき、COM が空きを埋めて試合になる", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(7) });
  const [solo] = joinN(s, 1);
  E.tick(s, T0 + 1);
  assert.equal(s.phase, "lobby");
  assert.ok(E.chooseHand(s, solo.token, "G", T0 + 2));
  // 他の人間がいないので、その場でカウントダウンに入る
  assert.equal(s.phaseEndsAt, T0 + 2 + CONFIG.startCountdownMs);
  E.tick(s, T0 + 2 + CONFIG.startCountdownMs + 1);
  assert.equal(s.phase, "playing");
  assert.equal(s.slots.filter((sl) => sl.owner?.bot).length, 39);
  assert.equal(s.pieces.size, 38);
  assert.deepEqual(E.checkInvariants(s), []);
});

test("開始カウントダウン中に参加しても COM と交代して試合に出る", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(13) });
  const [solo] = joinN(s, 1);
  E.tick(s, T0 + 1);
  assert.ok(E.chooseHand(s, solo.token, "G", T0 + 2));
  assert.equal(s.phaseEndsAt, T0 + 2 + CONFIG.startCountdownMs);
  const bots = s.slots.filter((sl) => sl.owner?.bot).length;
  assert.equal(bots, 39);

  const r = E.join(s, undefined, T0 + 1_000);
  assert.ok(r.ok);
  const me = s.players.get(r.token)!;
  assert.equal(me.status, "active");
  assert.ok(me.slot !== null);
  assert.equal(s.slots.filter((sl) => sl.owner).length, 40);
  assert.equal(s.slots.filter((sl) => sl.owner?.bot).length, bots - 1);

  E.tick(s, T0 + 2 + CONFIG.startCountdownMs + 1);
  assert.equal(s.phase, "playing");
  assert.ok(E.pieceOf(s, me), "駒が出て試合に参加している");
  assert.deepEqual(E.checkInvariants(s), []);
});

test("離席中の人間は分母に入れず、オンラインの半数で開始する", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(11) });
  const [here, away, idle] = joinN(s, 3);
  E.tick(s, T0 + 1);
  assert.ok(E.chooseHand(s, here.token, "C", T0 + 2));
  // オンライン 3 人に対して 1 人なので開始しない
  assert.equal(s.phaseEndsAt, null);
  E.setOnline(s, away.token, false);
  E.tick(s, T0 + 3);
  assert.equal(s.phaseEndsAt, T0 + 3 + CONFIG.startCountdownMs);
  E.tick(s, T0 + 3 + CONFIG.startCountdownMs + 1);
  assert.equal(s.phase, "playing");
  assert.equal(here.status, "active");
  assert.equal(idle.status, "away", "押さなかったオンラインの人は観戦");
  assert.equal(s.slots.filter((sl) => sl.owner).length, 40);
  assert.deepEqual(E.checkInvariants(s), []);
});

test("nextGame はリザルトの待ち時間を飛ばしてチーム分けへ戻る", () => {
  const s = E.createArena({ teamLobby: true, rng: seeded(9) });
  const humans = joinN(s, 4);
  const at = T0 + CONFIG.lobbyDelayMs;
  for (const p of humans) assert.ok(E.chooseHand(s, p.token, "C", at - 1));
  E.tick(s, at);
  E.tick(s, at + 6_001);
  assert.equal(s.phase, "playing");

  const end = at + 6_002 + 1_000;
  s.phaseEndsAt = end;
  E.tick(s, end);
  assert.equal(s.phase, "result");
  assert.equal(E.nextGame(s, humans[0].token, end + 1), true);
  E.tick(s, end + 2);
  assert.equal(s.phase, "lobby");
  assert.equal(s.result, null);
  assert.equal(humans[0].hand, null, "次のゲームのために手を選び直す");
  assert.equal(humans[0].confirmed, false);
  assert.deepEqual(E.checkInvariants(s), []);
});
