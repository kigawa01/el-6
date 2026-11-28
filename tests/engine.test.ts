import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG as C } from "../lib/arena/config";
import * as E from "../lib/arena/engine";
import { makeSnapshot } from "../lib/arena/protocol";
import type { Attr } from "../lib/arena/types";
import { T0, advance, duel, joinN, newArena, piece, seeded, setAttr, startRound, teleport } from "./helpers";

const ok = (s: E.ArenaState) => assert.deepEqual(E.checkInvariants(s), []);
const key = (x: number, y: number) => y * C.boardW + x;
const ATTRS: Attr[] = ["G", "C", "P"];

describe("参加・チーム・枠", () => {
  it("9×9 の将棋配置で駒と王が重ならない", () => {
    const s = newArena(7);
    const ps = joinN(s, 30);
    assert.equal(ps.filter((p) => p.team === "A").length, 15);
    assert.equal(new Set(ps.map((p) => `${p.team}${p.slot}`)).size, 30);
    assert.equal(s.pieces.size, 30);
    assert.equal(s.occupancy.size, 32);
    ok(s);
    for (const pl of ps) {
      const p = piece(s, pl);
      assert.deepEqual({ x: p.x, y: p.y }, E.slotCell(pl.team!, pl.slot!));
    }
    assert.deepEqual(E.kingCell("A"), { x: 4, y: 8 });
    assert.deepEqual(E.kingCell("B"), { x: 4, y: 0 });
  });

  it("初期配置は前列の中央から外側へ埋まる", () => {
    const s = newArena(9);
    const ps = joinN(s, 6);
    // 最初の枠は自陣前列の中央
    assert.deepEqual(E.slotCell("A", 0), { x: C.kingX, y: C.boardH - 3 });
    assert.deepEqual(E.slotCell("B", 0), { x: C.kingX, y: 2 });
    // 前列は中央列から左右へ広がる（同距離は左から）
    const xs = Array.from({ length: C.boardW }, (_, i) => E.slotCell("A", i).x);
    assert.deepEqual(xs, [4, 3, 5, 2, 6, 1, 7, 0, 8]);
    for (let i = 0; i < C.boardW; i += 1) assert.equal(E.slotCell("A", i).y, C.boardH - 3);
    // 参加した駒もその定位置にいる
    for (const pl of ps) {
      const p = piece(s, pl);
      assert.deepEqual({ x: p.x, y: p.y }, E.slotCell(pl.team!, pl.slot!));
    }
    ok(s);
  });

  it("人数の少ないチームへ入る（A/B の差は常に 1 以内）", () => {
    const s = newArena(4);
    for (let i = 1; i <= 11; i += 1) {
      joinN(s, 1);
      const c = [...s.players.values()].filter((p) => p.team === "A").length;
      assert.ok(Math.abs(c - (i - c)) <= 1);
    }
  });

  it("再参加（同じトークン）は元の枠・チームを引き継ぐ。駒は 1 つのまま", () => {
    const s = newArena(2);
    const [p] = joinN(s, 1);
    const r = E.join(s, p.token, T0 + 5);
    assert.ok(r.ok && r.resumed);
    assert.equal(r.ok && r.team, p.team);
    assert.equal(r.ok && r.slot, p.slot);
    assert.equal(s.pieces.size, 1);
    // 退出 → 再参加でも同じ枠
    const slot = p.slot;
    E.leave(s, p.token, T0 + 10);
    const r2 = E.join(s, p.token, T0 + 20);
    assert.ok(r2.ok && r2.resumed);
    assert.equal(p.slot, slot);
    ok(s);
  });

  it("満員の次の参加者は観戦待ち。枠が空くと繰り上がる", () => {
    const s = newArena(3);
    const ps = joinN(s, C.maxPlayers);
    const extra = joinN(s, 1)[0];
    assert.equal(extra.status, "waiting");
    assert.equal(extra.slot, null);
    assert.equal(s.pieces.size, C.maxPlayers);
    const team = ps[0].team;
    E.leave(s, ps[0].token, T0 + 1);
    assert.equal(extra.status, "active");
    assert.equal(extra.team, team);
    assert.equal(s.pieces.size, C.maxPlayers);
    ok(s);
  });

  it("途中参加で、自枠のマスを敵が占拠していても重ならない（最寄りの空きへ）", () => {
    const { s, a, b, now } = duel(5);
    const home = E.slotCell("A", 5);
    teleport(s, piece(s, b), home.x, home.y);
    // 枠 5 に新規参加させるため、A の枠 0..4 を占有する
    const late: E.Player[] = [];
    for (let i = 0; i < 20 && !late.some((p) => p.team === "A" && p.slot === 5); i += 1) {
      late.push(...joinN(s, 1, now + 100));
    }
    const me = late.find((p) => p.team === "A" && p.slot === 5);
    assert.ok(me, "A の枠 5 に参加者が入る");
    void a;
    ok(s);
    const pc = piece(s, me);
    assert.equal(pc.deadUntil, null);
    assert.ok(!(pc.x === home.x && pc.y === home.y));
    assert.ok(Math.abs(pc.x - home.x) <= 1 && pc.y >= C.boardH - 3);
  });

  it("playing 中の途中参加は 2 秒の出現保護が付き、その間は攻撃されない", () => {
    const d = duel(6);
    const r = E.join(d.s, undefined, d.now + 500);
    assert.ok(r.ok);
    const me = d.s.players.get(r.token) as E.Player;
    const mine = piece(d.s, me);
    assert.equal(mine.protectedUntil, d.now + 500 + C.spawnProtectMs);

    const foe = me.team === "A" ? d.b : d.a;
    const fp = piece(d.s, foe);
    teleport(d.s, fp, mine.x, mine.y + (me.team === "A" ? -1 : 1));
    setAttr(mine, "G");
    setAttr(fp, "C"); // 攻撃側が勝つ組み合わせ

    const blocked = E.move(d.s, foe.token, mine.x, mine.y, d.now + 600);
    assert.equal(blocked.ok, false);
    assert.match((blocked as { error: string }).error, /出現保護/);

    // 保護が切れれば攻撃できる
    const after = E.move(d.s, foe.token, mine.x, mine.y, d.now + 500 + C.spawnProtectMs);
    assert.equal(after.ok, true);
    ok(d.s);
  });

  it("満員で観戦待ちがいても、空きが無い tick は patch を出さない", () => {
    const s = newArena(8);
    joinN(s, C.maxPlayers);
    const t = startRound(s);
    joinN(s, 1, t + 100);
    E.takeChanges(s); // ここまでの変更を流す
    advance(s, t + 1_000);
    assert.equal(E.takeChanges(s), null);
    ok(s);
  });
});

describe("移動", () => {
  it("すべての手は縦・横・斜めに1マス", () => {
    const { s, a, now } = duel();
    const p = piece(s, a);
    teleport(s, p, 4, 4);
    assert.equal(E.move(s, a.token, 4, 2, now).ok, false);
    assert.equal(E.move(s, a.token, 5, 5, now).ok, true);
    ok(s);
  });

  it("盤外・同じマス・クールダウン・試合外は不可", () => {
    const { s, a, now } = duel();
    const p = piece(s, a);
    teleport(s, p, 0, 5);
    assert.equal(E.move(s, a.token, -1, 5, now).ok, false);
    assert.equal(E.move(s, a.token, 0, 5, now).ok, false);
    assert.equal(E.move(s, a.token, 0, 4.5, now).ok, false);
    assert.equal(E.move(s, a.token, 0, 4, now).ok, true);
    assert.equal(p.readyAt, now + C.moveCd);
    assert.equal(E.move(s, a.token, 0, 3, now + 1).ok, false);
    assert.equal(E.move(s, a.token, 0, 3, now + C.moveCd).ok, true);
    const lobby = newArena();
    const [x] = joinN(lobby, 1);
    assert.equal(E.move(lobby, x.token, 3, 13, T0).ok, false);
  });

  it("共食いで10秒間加速し、次の行動は1.5秒後", () => {
    const s = newArena(9);
    const ps = joinN(s, 4);
    const now = startRound(s);
    const [a1, a2] = ps.filter((p) => p.team === "A");
    const attacker = piece(s, a1);
    const ally = piece(s, a2);
    teleport(s, attacker, 4, 4);
    teleport(s, ally, 4, 5);
    assert.equal(E.move(s, a1.token, 4, 5, now).ok, true);
    assert.equal(ally.deadUntil, now + 20_000);
    assert.equal(attacker.boostedUntil, now + 10_000);
    assert.equal(E.move(s, a1.token, 3, 5, now + 1499).ok, false);
    assert.equal(E.move(s, a1.token, 3, 5, now + 1500).ok, true);
    assert.equal(attacker.readyAt, now + 3000);
    assert.equal(E.move(s, a1.token, 3, 4, now + 10_000).ok, true);
    assert.equal(attacker.readyAt, now + 13_000);
    ok(s);
  });

  it("自軍の王セルへは入れない。敵の王セルへの進入は犠牲", () => {
    const { s, a, b, now } = duel();
    const pa = piece(s, a);
    teleport(s, pa, 4, 7);
    const own = E.move(s, a.token, 4, 8, now);
    assert.equal(own.ok, true);
    assert.deepEqual([pa.x, pa.y], [4, 7]);
    assert.equal(s.occupancy.get(key(4, 8)), "king:A");
    assert.equal(pa.deadUntil, null);
    // 敵（B）が A の王へ
    const pb = piece(s, b);
    teleport(s, pb, 5, 7);
    const r = E.move(s, b.token, 4, 8, now);
    assert.equal(r.ok, true);
    assert.notEqual(pb.deadUntil, null, "進入した駒は失われる");
    assert.equal(s.occupancy.get(key(4, 8)), "king:A", "王セルは予約されたまま");
    ok(s);
  });
});

describe("自動前進", () => {
  it("向きを決めると一定間隔で1マスずつ進み、壁では向きを保って待つ", () => {
    const { s, a, b, now } = duel(11);
    const me = piece(s, a);
    const foe = piece(s, b);
    teleport(s, me, 3, 4);
    teleport(s, foe, 0, 0);
    assert.equal(E.setDir(s, a.token, 1, 0, now).ok, true);
    assert.deepEqual(me.dir, { dx: 1, dy: 0 });
    advance(s, now + 10);
    assert.deepEqual([me.x, me.y], [4, 4], "設定後は次の tick で 1 マス進む");
    advance(s, now + 1_000);
    assert.deepEqual([me.x, me.y], [4, 4], "クールダウン中は進まない");
    advance(s, now + C.moveCd + 10);
    assert.deepEqual([me.x, me.y], [5, 4]);
    advance(s, now + C.moveCd * 2 + 10);
    assert.deepEqual([me.x, me.y], [6, 4]);
    advance(s, now + C.moveCd * 3 + 10);
    assert.deepEqual([me.x, me.y], [7, 4]);
    advance(s, now + C.moveCd * 4 + 10);
    assert.deepEqual([me.x, me.y], [8, 4]);
    // 右端では進めないが、向きは保持したまま待つ
    advance(s, now + C.moveCd * 5 + 10);
    assert.deepEqual([me.x, me.y], [8, 4]);
    assert.deepEqual(me.dir, { dx: 1, dy: 0 });
    ok(s);
  });

  it("向きの変更と不正な向きを扱い、その場での停止は拒否する", () => {
    const { s, a, now } = duel(12);
    const me = piece(s, a);
    teleport(s, me, 4, 4);
    assert.equal(E.setDir(s, a.token, 2, 0, now).ok, false);
    assert.equal(E.setDir(s, a.token, 0.5, 0, now).ok, false);
    assert.equal(E.setDir(s, a.token, 0, 0, now).ok, false, "停止は不可");
    assert.equal(me.dir, null);
    assert.equal(E.setDir(s, a.token, 0, -1, now).ok, true);
    assert.deepEqual(me.dir, { dx: 0, dy: -1 });
    advance(s, now + 10);
    assert.deepEqual([me.x, me.y], [4, 3]);
    // 停止マス（自駒のマス）を指定しても止まれず、向きを保ったまま進む
    assert.equal(E.setDir(s, a.token, 0, 0, now + 20).ok, false);
    assert.deepEqual(me.dir, { dx: 0, dy: -1 }, "停止を拒否しても向きは保持");
    advance(s, now + C.moveCd + 20);
    assert.deepEqual([me.x, me.y], [4, 2]);
    // 復活待ちと試合外は不可
    me.deadUntil = now + 20_000;
    assert.equal(E.setDir(s, a.token, 1, 0, now + C.moveCd + 30).ok, false);
    const lobby = newArena();
    const [x] = joinN(lobby, 1);
    assert.equal(E.setDir(lobby, x.token, 1, 0, T0).ok, false);
  });

  it("味方の駒は自動で共食いして加速する", () => {
    const s = newArena(13);
    const ps = joinN(s, 4);
    const now = startRound(s);
    const [a1, a2] = ps.filter((p) => p.team === "A");
    const front = piece(s, a1);
    const ally = piece(s, a2);
    teleport(s, front, 4, 4);
    teleport(s, ally, 5, 4);
    assert.equal(E.setDir(s, a1.token, 1, 0, now).ok, true);
    advance(s, now + 10);
    assert.notEqual(ally.deadUntil, null);
    assert.deepEqual([front.x, front.y], [5, 4]);
    assert.equal(front.boostedUntil, now + 10_010);
    assert.equal(front.readyAt, now + 10 + 1_500);
    // 加速中は 1.5 秒ごと
    advance(s, now + 1_510);
    assert.deepEqual([front.x, front.y], [6, 4]);
    ok(s);
  });

  it("敵と重なればじゃんけんし、負けた側の向きは解除される", () => {
    const lose = duel(14);
    const me = piece(lose.s, lose.a);
    const foe = piece(lose.s, lose.b);
    teleport(lose.s, me, 4, 4);
    teleport(lose.s, foe, 5, 4);
    setAttr(me, "G");
    setAttr(foe, "P"); // P が G に勝つ
    assert.equal(E.setDir(lose.s, lose.a.token, 1, 0, lose.now).ok, true);
    advance(lose.s, lose.now + 10);
    assert.notEqual(me.deadUntil, null);
    assert.equal(me.dir, null);
    assert.equal(foe.deadUntil, null);
    assert.deepEqual([foe.x, foe.y], [5, 4]);
    ok(lose.s);

    const win = duel(15);
    const wme = piece(win.s, win.a);
    const wfoe = piece(win.s, win.b);
    teleport(win.s, wme, 4, 4);
    teleport(win.s, wfoe, 5, 4);
    setAttr(wme, "G");
    setAttr(wfoe, "C"); // G が C に勝つ
    assert.equal(E.setDir(win.s, win.a.token, 1, 0, win.now).ok, true);
    advance(win.s, win.now + 10);
    assert.equal(wme.deadUntil, null);
    assert.notEqual(wfoe.deadUntil, null);
    assert.deepEqual([wme.x, wme.y], [5, 4]);
    assert.deepEqual(wme.dir, { dx: 1, dy: 0 }, "勝っても向きは保持");
    ok(win.s);
  });
});

describe("戦闘", () => {
  const beatsMap: Record<Attr, Attr> = { G: "C", C: "P", P: "G" }; // キー → 勝つ相手
  for (const aa of ATTRS) {
    for (const da of ATTRS) {
      const label = aa === da ? "あいこ" : beatsMap[aa] === da ? "攻撃側の勝ち" : "攻撃側の負け";
      it(`攻撃 ${aa} vs 防御 ${da}: ${label}`, () => {
        const { s, a, b, now } = duel();
        const pa = piece(s, a);
        const pb = piece(s, b);
        teleport(s, pa, 3, 4);
        teleport(s, pb, 3, 3);
        setAttr(pa, aa);
        setAttr(pb, da);
        assert.equal(E.move(s, a.token, 3, 3, now).ok, true);
        if (aa === da) {
          assert.deepEqual([pa.x, pa.y], [3, 4], "あいこは元のマスへ");
          assert.deepEqual([pb.x, pb.y], [3, 3]);
          assert.equal(pa.readyAt, now + C.tieStaggerMs);
          assert.equal(pb.readyAt, now + C.tieStaggerMs);
          assert.deepEqual(s.scores, { A: 0, B: 0 });
        } else if (beatsMap[aa] === da) {
          assert.notEqual(pb.deadUntil, null);
          assert.deepEqual([pa.x, pa.y], [3, 3]);
          assert.equal(pa.readyAt, now + C.moveCd);
          assert.equal(s.scores.A, 1);
          assert.equal(a.stats.kills, 1);
          assert.equal(b.stats.deaths, 1);
        } else {
          assert.notEqual(pa.deadUntil, null);
          assert.deepEqual([pb.x, pb.y], [3, 3]);
          assert.equal(pb.readyAt, 0, "防御側に硬直はない");
          assert.equal(s.scores.B, 1);
          assert.equal(b.stats.kills, 1);
        }
        assert.ok(pa.revealed && pb.revealed, "戦闘した両者は公開");
        ok(s);
      });
    }
  }

  it("硬直中は動けないが攻撃は受ける", () => {
    const { s, a, b, now } = duel();
    const pa = piece(s, a);
    const pb = piece(s, b);
    teleport(s, pa, 3, 4);
    teleport(s, pb, 3, 3);
    setAttr(pa, "G");
    setAttr(pb, "C");
    E.move(s, a.token, 3, 3, now); // 勝って3秒待機
    assert.equal(E.move(s, a.token, 3, 2, now + C.moveCd - 1).ok, false);
    assert.equal(E.move(s, a.token, 3, 2, now + C.moveCd).ok, true);
  });

  it("出現保護中は攻撃も被攻撃もできない", () => {
    const { s, a, b, now } = duel();
    const pa = piece(s, a);
    const pb = piece(s, b);
    teleport(s, pa, 3, 4);
    teleport(s, pb, 3, 3);
    pb.protectedUntil = now + 1000;
    assert.equal(E.move(s, a.token, 3, 3, now).ok, false);
    pb.protectedUntil = 0;
    pa.protectedUntil = now + 1000;
    assert.equal(E.move(s, a.token, 3, 3, now).ok, false);
  });
});

describe("チームの王", () => {
  it("被弾 +1（+3 点）。同属性の 2 回目は無効（駒は失う）", () => {
    const { s, b, a, now } = duel();
    const pb = piece(s, b);
    teleport(s, pb, 4, 7);
    setAttr(pb, "G");
    assert.equal(E.move(s, b.token, 4, 8, now).ok, true);
    assert.deepEqual(s.kings.A.hits, ["G"]);
    assert.equal(s.scores.B, C.points.kingHit);
    assert.equal(b.stats.kingHits, 1);
    assert.equal(b.stats.sacrifices, 1);
    assert.ok(pb.revealed);
    // 復活して同属性でもう一度
    const t = now + C.respawnMs + C.spawnProtectMs;
    advance(s, t);
    assert.equal(pb.deadUntil, null);
    teleport(s, pb, 4, 7);
    setAttr(pb, "G");
    assert.equal(E.move(s, b.token, 4, 8, t).ok, true);
    assert.deepEqual(s.kings.A.hits, ["G"]);
    assert.equal(s.scores.B, C.points.kingHit, "得点は増えない");
    assert.notEqual(pb.deadUntil, null);
    assert.equal(s.phase, "playing");
    void a;
    ok(s);
  });

  it("3 種で王死 → 即 result、攻撃側チームの勝ち、+10", () => {
    const { s, b, now } = duel();
    s.kings.A.hits = ["G", "C"];
    const pb = piece(s, b);
    teleport(s, pb, 4, 7);
    setAttr(pb, "P");
    E.move(s, b.token, 4, 8, now);
    assert.equal(s.kings.A.dead, true);
    assert.equal(s.phase, "result");
    assert.equal(s.phaseEndsAt, now + C.intervalMs);
    assert.deepEqual(s.result && [s.result.winner, s.result.reason], ["B", "king"]);
    assert.equal(s.scores.B, C.points.kingHit + C.points.kingKill);
    assert.equal(b.stats.kingKills, 1);
    assert.equal(s.occupancy.get(key(4, 8)), "king:A");
    assert.equal(E.move(s, b.token, 4, 6, now + 1).ok, false, "result 中は動けない");
    ok(s);
  });

  it("得点が低くても王死なら攻撃側の勝ち", () => {
    const { s, a, now } = duel();
    s.scores.B = 50;
    s.kings.B.hits = ["G", "C"];
    const pa = piece(s, a);
    teleport(s, pa, 4, 1);
    setAttr(pa, "P");
    E.move(s, a.token, 4, 0, now);
    assert.equal(s.result?.winner, "A");
  });
});

describe("復活", () => {
  /** A の駒が B に返り討ちされた状態を作る */
  function killA() {
    const d = duel();
    const pa = piece(d.s, d.a);
    const pb = piece(d.s, d.b);
    teleport(d.s, pa, 3, 4);
    teleport(d.s, pb, 3, 3);
    setAttr(pa, "G");
    setAttr(pb, "P");
    E.move(d.s, d.a.token, 3, 3, d.now);
    assert.notEqual(pa.deadUntil, null);
    return { ...d, pa, pb };
  }

  it("20秒後に自陣3段で復活し、2 秒の出現保護が付く", () => {
    const { s, pa, a, now } = killA();
    assert.equal(pa.deadUntil, now + C.respawnMs);
    advance(s, now + C.respawnMs - 1);
    assert.notEqual(pa.deadUntil, null);
    advance(s, now + C.respawnMs);
    assert.equal(pa.deadUntil, null);
    assert.ok(pa.y >= C.boardH - 3 && pa.y < C.boardH);
    assert.equal(pa.protectedUntil, now + C.respawnMs + C.spawnProtectMs);
    ok(s);
  });

  it("復活位置は中央の列から外側へ埋まる", () => {
    const { s, pa, now } = killA();
    // 中央列だけ空けて自陣 3 段を埋める
    const blockers: number[] = [];
    for (const y of [C.boardH - 3, C.boardH - 2, C.boardH - 1]) {
      for (let x = 0; x < C.boardW; x += 1) {
        if (x === C.kingX || s.occupancy.has(key(x, y))) continue;
        s.occupancy.set(key(x, y), "blocker");
        blockers.push(key(x, y));
      }
    }
    advance(s, now + C.respawnMs);
    assert.equal(pa.deadUntil, null);
    assert.deepEqual([pa.x, pa.y], [C.kingX, C.boardH - 3], "同じ距離なら前列");
    for (const k of blockers) s.occupancy.delete(k);
    ok(s);
  });

  it("自陣3段に空きがなければ復活待機", () => {
    const { s, pa, pb, a, now } = killA();
    const home = E.slotCell("A", a.slot!);
    teleport(s, pb, home.x, home.y);
    advance(s, now + C.respawnMs);
    assert.equal(pa.deadUntil, null);
    assert.notDeepEqual([pa.x, pa.y], [home.x, home.y]);
    assert.ok(pa.y >= C.boardH - 3);
    ok(s);

    const k = killA();
    teleport(k.s, k.pb, home.x, home.y);
    const filled: number[] = [];
    for (const y of [6, 7, 8]) {
      for (let x = 0; x < C.boardW; x += 1) {
        if (!k.s.occupancy.has(key(x, y))) {
          k.s.occupancy.set(key(x, y), "blocker");
          filled.push(key(x, y));
        }
      }
    }
    advance(k.s, k.now + C.respawnMs + 5000);
    assert.notEqual(k.pa.deadUntil, null, "空きがなければ待機");
    k.s.occupancy.delete(filled[0]);
    advance(k.s, k.now + C.respawnMs + 5100);
    assert.equal(k.pa.deadUntil, null, "空いたら出る");
    for (const f of filled.slice(1)) k.s.occupancy.delete(f);
    ok(k.s);
  });

  it("保護中は攻撃も被攻撃もできず、空きマスへ動くと保護が解ける", () => {
    const { s, pa, pb, a, b, now } = killA();
    const t = now + C.respawnMs;
    advance(s, t);
    teleport(s, pb, pa.x, pa.y - 1);
    pa.protectedUntil = t + C.spawnProtectMs;
    assert.equal(E.move(s, b.token, pa.x, pa.y, t + 1).ok, false, "被攻撃不可");

    pa.protectedUntil = t + C.spawnProtectMs;
    assert.equal(E.move(s, a.token, pb.x, pb.y, t + 1).ok, false, "攻撃不可");
    assert.equal(E.move(s, a.token, pa.x === 0 ? 1 : pa.x - 1, pa.y, t + 1).ok, true);
    assert.equal(pa.protectedUntil, 0);
  });

  it("loadout：死亡中のみ・1 回だけ。復活で属性が反映され、変えると未公開に戻る", () => {
    const { s, pa, a, now } = killA();
    assert.ok(pa.revealed);
    assert.equal(E.setLoadout(s, a.token, "X", now).ok, false);
    assert.equal(E.setLoadout(s, a.token, undefined, now).ok, false);
    const r = E.setLoadout(s, a.token, "C", now + 1);
    assert.equal(r.ok, true);
    assert.equal(E.setLoadout(s, a.token, "P", now + 2).ok, false, "1 回だけ");
    assert.equal(pa.attr, "G", "復活までは反映されない");
    E.takeChanges(s);
    advance(s, now + C.respawnMs);
    assert.equal(pa.attr, "C");
    assert.equal(pa.revealed, false);
    const ch = E.takeChanges(s);
    assert.ok(ch?.attrOps.some((o) => o.owner === a.pub && o.attr === "C"));
    // 生存中は不可
    assert.equal(E.setLoadout(s, a.token, "P", now + C.respawnMs + 1).ok, false);
  });

  it("loadout で属性を変えなければ公開状態を維持", () => {
    const { s, pa, a, now } = killA();
    const before = pa.attr;
    E.setLoadout(s, a.token, before, now + 1);
    advance(s, now + C.respawnMs);
    assert.equal(pa.attr, before);
    assert.equal(pa.revealed, true);
  });
});

describe("フェーズ", () => {
  it("lobby は最初の参加から 10 秒、8 分で result、20 秒でリセットして次ラウンド", () => {
    const s = newArena(1);
    assert.equal(s.phase, "lobby");
    assert.equal(s.phaseEndsAt, null);
    const [p] = joinN(s, 1);
    assert.equal(s.phaseEndsAt, T0 + C.lobbyDelayMs);
    advance(s, T0 + C.lobbyDelayMs - 1);
    assert.equal(s.phase, "lobby");
    advance(s, T0 + C.lobbyDelayMs);
    assert.equal(s.phase, "playing");
    assert.equal(s.round, 1);
    assert.equal(s.phaseEndsAt, T0 + C.lobbyDelayMs + C.roundMs);
    const t1 = s.phaseEndsAt as number;
    advance(s, t1 - 1);
    assert.equal(s.phase, "playing");
    advance(s, t1);
    assert.equal(s.phase, "result");
    assert.equal(s.phaseEndsAt, t1 + C.intervalMs);
    assert.equal(s.result?.reason, "alive"); // 1 人だけなので生存駒数で決着
    advance(s, t1 + C.intervalMs);
    assert.equal(s.phase, "playing");
    assert.equal(s.round, 2);
    assert.equal(s.result, null);
    void p;
    ok(s);
  });

  it("リセット：駒位置・得点・王・個人成績・属性（5/5/5）が戻る", () => {
    const s = newArena(11);
    const ps = joinN(s, 30);
    const t0 = startRound(s);
    for (const t of ["A", "B"] as const) {
      const cnt = { G: 0, C: 0, P: 0 };
      for (const p of s.pieces.values()) if (p.team === t) cnt[p.attr] += 1;
      assert.deepEqual(cnt, { G: 5, C: 5, P: 5 });
    }
    const pl = ps[0];
    const pc = piece(s, pl);
    teleport(s, pc, 5, 4);
    s.scores = { A: 5, B: 7 };
    s.kings.A.hits = ["G"];
    pl.stats.kills = 3;
    const t1 = t0 + C.roundMs;
    advance(s, t1);
    assert.equal(s.phase, "result");
    advance(s, t1 + C.intervalMs);
    assert.equal(s.phase, "playing");
    assert.deepEqual(s.scores, { A: 0, B: 0 });
    assert.deepEqual(s.kings.A.hits, []);
    assert.equal(s.kings.A.dead, false);
    assert.equal(pl.stats.kills, 0);
    const pc2 = piece(s, pl);
    assert.deepEqual({ x: pc2.x, y: pc2.y }, E.slotCell(pl.team!, pl.slot!));
    assert.equal(pc2.revealed, false);
    assert.equal(s.pieces.size, 30);
    for (const t of ["A", "B"] as const) {
      const cnt = { G: 0, C: 0, P: 0 };
      for (const p of s.pieces.values()) if (p.team === t) cnt[p.attr] += 1;
      assert.deepEqual(cnt, { G: 5, C: 5, P: 5 });
    }
    ok(s);
  });

  it("result 中の参加は次ラウンドから（駒は出ない）", () => {
    const { s, now } = duel();
    advance(s, now + C.roundMs);
    assert.equal(s.phase, "result");
    const [late] = joinN(s, 1, now + C.roundMs + 1);
    assert.equal(late.status, "active");
    assert.equal(E.pieceOf(s, late), null);
    advance(s, now + C.roundMs + C.intervalMs);
    assert.ok(E.pieceOf(s, late));
    ok(s);
  });
});

describe("時間切れの勝敗", () => {
  function timeout(setup: (d: ReturnType<typeof duel>) => void) {
    const d = duel();
    setup(d);
    advance(d.s, d.now + C.roundMs);
    assert.equal(d.s.phase, "result");
    return d.s.result as NonNullable<E.ArenaState["result"]>;
  }
  const kill = (d: ReturnType<typeof duel>, who: E.Player) => {
    const p = piece(d.s, who);
    d.s.occupancy.delete(key(p.x, p.y));
    p.deadUntil = d.now + 10 * C.roundMs;
  };

  it("得点が多い方", () => {
    const r = timeout((d) => {
      d.s.scores = { A: 3, B: 4 };
    });
    assert.deepEqual([r.winner, r.reason], ["B", "score"]);
  });

  it("同点なら敵の王に与えた被弾数が多い方", () => {
    const r = timeout((d) => {
      d.s.kings.B.hits = ["G"]; // A が B の王に 1 被弾
    });
    assert.deepEqual([r.winner, r.reason], ["A", "hits"]);
  });

  it("それも同じなら生存駒数、同じなら引き分け", () => {
    const r1 = timeout((d) => kill(d, d.b));
    assert.deepEqual([r1.winner, r1.reason], ["A", "alive"]);
    const r2 = timeout(() => undefined);
    assert.deepEqual([r2.winner, r2.reason], ["draw", "draw"]);
  });

  it("MVP は kills + kingHits×2 + kingKills×5 が最大の人", () => {
    let bPub = "";
    const r = timeout((d) => {
      d.a.stats.kills = 2;
      d.b.stats.kingHits = 2; // 4
      bPub = d.b.pub;
    });
    assert.equal(r.mvp, bPub);
  });
});

describe("AFK・退出", () => {
  it("90 秒で online=false（駒は残る）、180 秒で駒を撤収し枠を解放。stats は保持、操作で復帰", () => {
    const { s, a, now } = duel();
    for (const p of s.players.values()) p.lastInputAt = now;
    a.stats.kills = 2;
    const slot = a.slot;
    // b は活動を続ける
    const keep = (t: number) => {
      for (const p of s.players.values()) if (p !== a) p.lastInputAt = t;
    };
    keep(now + C.idleMs - 1);
    E.tick(s, now + C.idleMs - 1);
    assert.equal(a.online, true);
    keep(now + C.idleMs);
    E.tick(s, now + C.idleMs);
    assert.equal(a.online, false);
    assert.ok(piece(s, a), "駒は残る");
    keep(now + C.awayMs - 1);
    E.tick(s, now + C.awayMs - 1);
    assert.ok(piece(s, a));
    keep(now + C.awayMs);
    E.tick(s, now + C.awayMs);
    assert.equal(E.pieceOf(s, a), null);
    assert.equal(a.slot, null);
    assert.equal(a.status, "away");
    assert.equal(a.stats.kills, 2);
    assert.equal(s.slots.find((x) => x.team === a.team && x.index === slot)?.owner, null);
    ok(s);
    // 復帰
    const r = E.join(s, a.token, now + C.awayMs + 1);
    assert.ok(r.ok && r.resumed);
    assert.equal(a.slot, slot);
    assert.ok(piece(s, a));
    assert.equal(a.online, true);
    ok(s);
  });

  it("操作（move）で online=true に戻る", () => {
    const { s, a, now } = duel();
    for (const p of s.players.values()) p.lastInputAt = now;
    E.tick(s, now + C.idleMs);
    assert.equal(a.online, false);
    const p = piece(s, a);
    E.move(s, a.token, p.x, p.y - 1, now + C.idleMs + 1);
    assert.equal(a.online, true);
  });

  it("明示退出は即時に駒を撤収して枠を解放。得点（stats）は保持", () => {
    const { s, a, now } = duel();
    a.stats.kills = 4;
    assert.equal(E.leave(s, a.token, now + 1), true);
    assert.equal(a.slot, null);
    assert.equal(E.pieceOf(s, a), null);
    assert.equal(s.pieces.size, 1);
    assert.equal(a.stats.kills, 4);
    ok(s);
  });
});

describe("snapshot と秘匿", () => {
  it("全員の手の属性を公開し、認証トークンは含めない", () => {
    const { s, a, b, now } = duel();
    const pa = piece(s, a);
    const pb = piece(s, b);
    const snap = makeSnapshot(s, a.token, now);
    const sa = snap.pieces.find((p) => p.id === pa.id)!;
    const sb = snap.pieces.find((p) => p.id === pb.id)!;
    assert.equal(sa.attr, pa.attr);
    assert.equal(sb.attr, pb.attr);
    assert.equal(sb.revealed, false);
    const spec = makeSnapshot(s, null, now);
    assert.ok(spec.pieces.every((p) => p.attr !== null));
    assert.equal(spec.you, null);
    pb.revealed = true;
    const snap2 = makeSnapshot(s, a.token, now);
    assert.equal(snap2.pieces.find((p) => p.id === pb.id)!.attr, pb.attr);
    assert.ok(!JSON.stringify(snap2).includes(b.token));
    assert.deepEqual(Object.keys(snap2.kings), ["A", "B"]);
  });
});

describe("不変条件", () => {
  it("30 人のランダム移動・離脱・参加を回しても occupancy に重複が出ない", () => {
    const rnd = seeded(2024);
    const s = newArena(31);
    const tokens: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const r = E.join(s, undefined, T0);
      assert.ok(r.ok);
      if (r.ok) tokens.push(r.token);
    }
    let now = T0;
    let rounds = 0;
    for (let step = 0; step < 6000; step += 1) {
      now += 100 + Math.floor(rnd() * 200);
      for (const p of s.players.values()) p.lastInputAt = now;
      for (const tk of tokens) {
        if (rnd() < 0.5) {
          const pc = E.pieceOf(s, s.players.get(tk) as E.Player);
          if (!pc) continue;
          const dist = 1 + Math.floor(rnd() * C.range);
          const dir = rnd() < 0.7 ? (pc.team === "A" ? -1 : 1) : -(pc.team === "A" ? -1 : 1);
          const dx = Math.floor(rnd() * 3) - 1;
          E.move(s, tk, pc.x + dx * dist, pc.y + dir * dist, now);
          E.setLoadout(s, tk, ATTRS[Math.floor(rnd() * 3)], now);
        }
      }
      const i = Math.floor(rnd() * tokens.length);
      if (rnd() < 0.01) E.leave(s, tokens[i], now);
      if (rnd() < 0.02) E.join(s, tokens[i], now);
      E.tick(s, now);
      E.takeChanges(s);
      rounds = s.round;
      assert.deepEqual(E.checkInvariants(s), [], `step ${step}`);
    }
    assert.ok(rounds >= 1);
  });
});

describe("王の周囲を埋める", () => {
  it("周囲 8 マスを守りの駒で埋めると、王マスへは進入できない（通常の戦闘になる）", () => {
    const s = newArena(5);
    const ps = joinN(s, 20);
    const now = startRound(s);
    const as = ps.filter((p) => p.team === "A");
    const bs = ps.filter((p) => p.team === "B");
    // A の王 (11,15) の周囲: (10,14)(11,14)(12,14)。盤外側は存在しない
    const ring: [number, number][] = [
      [3, 7],
      [4, 7],
      [5, 7],
      [3, 8],
      [5, 8],
    ];
    as.forEach((p, i) => teleport(s, piece(s, p), i % 9, 3 + Math.floor(i / 9))); // 自枠を空けておく
    ring.forEach(([x, y], i) => {
      const pc = piece(s, as[i]);
      teleport(s, pc, x, y);
      setAttr(pc, "G");
    });
    const atk = piece(s, bs[0]);
    teleport(s, atk, 5, 6);
    setAttr(atk, "P"); // G に勝つ
    // 王マスへ直接は動けない（1 マスでは届かない／塞がれている）。周囲の駒への攻撃は通常戦闘
    const hitsBefore = s.kings.A.hits.length;
    const r = E.move(s, bs[0].token, 4, 7, now);
    assert.equal(r.ok, true);
    assert.equal(s.kings.A.hits.length, hitsBefore, "王は被弾しない");
    assert.equal(s.occupancy.get(key(4, 8)), "king:A");
    ok(s);
  });
});

describe("名前", () => {
  it("未入力は p{num}、制御文字と空白を正規化し、12 文字で切る", () => {
    const s = newArena();
    const r1 = E.join(s, undefined, T0, "  あ\nい  う  ");
    assert.equal(r1.ok, true);
    if (!r1.ok) return;
    assert.equal(r1.name, "あ い う");
    const p1 = s.players.get(r1.token);
    assert.ok(p1);
    assert.equal(p1.name, "あ い う");
    assert.equal(E.toPublicPlayer(p1).name, "あ い う");

    const r2 = E.join(s, undefined, T0, "");
    assert.equal(r2.ok, true);
    if (!r2.ok) return;
    assert.equal(r2.name, r2.pub);

    const r3 = E.join(s, undefined, T0, "あ".repeat(20));
    assert.equal(r3.ok, true);
    if (!r3.ok) return;
    assert.equal([...r3.name].length, 12);

    const r4 = E.join(s, undefined, T0, "   ");
    assert.equal(r4.ok, true);
    if (!r4.ok) return;
    assert.equal(r4.name, r4.pub);
  });
});
