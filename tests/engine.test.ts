import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG as C } from "../lib/arena/config";
import * as E from "../lib/arena/engine";
import type { Attr } from "../lib/arena/types";
import { T0, duel, joinN, newArena, piece, setAttr, startRound, teleport } from "./helpers";

const ok = (s: E.ArenaState) => assert.deepEqual(E.checkInvariants(s), []);

describe("参加・チーム・枠", () => {
  it("30 人で 15/15、枠は重複せず 180 駒が重ならない", () => {
    const s = newArena(7);
    const ps = joinN(s, 30);
    const a = ps.filter((p) => p.team === "A").length;
    assert.equal(a, 15);
    assert.equal(ps.length - a, 15);
    const keys = new Set(ps.map((p) => `${p.team}${p.slot}`));
    assert.equal(keys.size, 30);
    assert.equal(s.pieces.size, 180);
    assert.equal(s.occupancy.size, 180);
    ok(s);
    // 各駒は自枠の 6 マス内
    for (const p of s.pieces.values()) {
      const cells = E.slotCells(p.owner.team!, p.owner.slot!);
      assert.ok(cells.some((c) => c.x === p.x && c.y === p.y));
    }
    // 王は最奥、人数配分は 王1 飛1 走2 歩2 / 属性 G2 C2 P1
    for (const pl of ps) {
      const types = pl.pieceIds.map((id) => s.pieces.get(id)!.type).join("");
      assert.equal(types, "KRNNPP");
      const attrs = pl.pieceIds.map((id) => s.pieces.get(id)!.attr).filter(Boolean).sort().join("");
      assert.equal(attrs, "CCGGP");
    }
  });

  it("31 人目は観戦待ち。枠が空くと自動で着席する", () => {
    const s = newArena(3);
    const ps = joinN(s, 30);
    const extra = joinN(s, 1)[0];
    assert.equal(extra.status, "waiting");
    assert.equal(extra.slot, null);
    assert.equal(s.pieces.size, 180);
    E.leave(s, ps[0].token, T0);
    E.tick(s, T0 + C.holdMs + 1); // 保持期限後に枠解放 → 昇格
    assert.equal(extra.status, "active");
    assert.equal(extra.team, ps[0].team);
    assert.equal(s.pieces.size, 180);
    ok(s);
  });

  it("途中参加でも駒が重ならない（敵が空き枠に居座っていても、駒は復活待ちで保持され空けば出る）", () => {
    const { s, a, b, now } = duel(5);
    // B の 6 駒を、まだ空いている A 側の枠 1 の 6 マスに侵入させる
    const cells = E.slotCells("A", 1);
    cells.forEach((c, i) => teleport(s, piece(s, b, i), c.x, c.y));
    ok(s);
    const late = joinN(s, 2, now + 100); // どちらかのチームが 2 人以上になり、A の枠 1 にも人が入る
    const newA = [...late, a].find((p) => p.team === "A" && p.slot === 1);
    assert.ok(newA, "A の枠 1 に新規参加者が入る");
    ok(s);
    const mine = newA.pieceIds.map((id) => s.pieces.get(id)!);
    assert.ok(mine.every((p) => p.deadUntil !== null), "全マスが塞がれているので全駒が待機");
    // 敵を追い出すと、重ならずに出てくる
    const enemies = b.pieceIds.map((id) => s.pieces.get(id)!);
    enemies.forEach((p, i) => teleport(s, p, 20 + (i % 3), 8 + Math.floor(i / 3)));
    E.tick(s, now + 200);
    assert.ok(mine.every((p) => p.deadUntil === null));
    ok(s);
  });

  it("再参加（同じトークン）は元の枠・チームを引き継ぐ", () => {
    const s = newArena(2);
    const [p] = joinN(s, 1);
    const team = p.team;
    const slot = p.slot;
    const r = E.join(s, p.token, T0 + 5);
    assert.ok(r.ok && r.resumed);
    assert.equal(r.ok && r.team, team);
    assert.equal(r.ok && r.slot, slot);
    assert.equal(s.pieces.size, 6);
  });

  it("退出で駒を除去・枠は保持、期限後に解放。再参加は同じチームへ", () => {
    const s = newArena(2);
    const [p] = joinN(s, 1);
    const slot = p.slot;
    E.leave(s, p.token, T0);
    assert.equal(s.pieces.size, 0);
    assert.notEqual(p.slot, null);
    E.tick(s, T0 + C.holdMs + 1);
    assert.equal(p.slot, null);
    const r = E.join(s, p.token, T0 + C.holdMs + 2);
    assert.ok(r.ok && r.resumed && r.slot === slot);
    assert.equal(s.pieces.size, 6);
    ok(s);
  });

  it("退出→再参加で王の被弾はリセットされない", () => {
    const { s, a, b, now } = duel(4);
    a.kingHits.push("G");
    E.leave(s, a.token, now);
    E.join(s, a.token, now + 1);
    assert.deepEqual(a.kingHits, ["G"]);
    void b;
  });
});

describe("移動", () => {
  const stage = () => {
    const d = duel(11);
    const p = piece(d.s, d.a, 5); // 歩
    teleport(d.s, p, 10, 10);
    return { ...d, p };
  };

  it("8 方向すべてに 1 マス動ける", () => {
    const dirs = [
      [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1],
    ];
    for (const [dx, dy] of dirs) {
      const { s, a, p, now } = stage();
      const r = E.move(s, a.token, p.id, 10 + dx, 10 + dy, now);
      assert.ok(r.ok, `${dx},${dy}`);
      assert.deepEqual([p.x, p.y], [10 + dx, 10 + dy]);
      assert.equal(p.readyAt, now + C.moveCd.P);
      ok(s);
    }
  });

  it("8 方向以外・射程超過・同じマス・盤外は拒否", () => {
    const { s, a, p, now } = stage();
    assert.ok(!E.move(s, a.token, p.id, 11, 12, now).ok); // 桂馬
    assert.ok(!E.move(s, a.token, p.id, 12, 10, now).ok); // 歩は 2 マス不可
    assert.ok(!E.move(s, a.token, p.id, 10, 10, now).ok);
    teleport(s, p, 0, 10);
    assert.ok(!E.move(s, a.token, p.id, -1, 10, now).ok);
    assert.ok(!E.move(s, a.token, p.id, 0, C.boardH, now).ok);
    assert.ok(!E.move(s, a.token, p.id, 0.5, 10, now).ok);
  });

  it("クールダウン中は動けず、明けると動ける", () => {
    const { s, a, p, now } = stage();
    assert.ok(E.move(s, a.token, p.id, 10, 9, now).ok);
    assert.ok(!E.move(s, a.token, p.id, 10, 8, now + C.moveCd.P - 1).ok);
    assert.ok(E.move(s, a.token, p.id, 10, 8, now + C.moveCd.P).ok);
  });

  it("走は 2 マス（1 マス目が空いている時だけ）、飛は射程 10 で遮蔽される", () => {
    const { s, a, now } = stage();
    const n = piece(s, a, 2);
    const w = piece(s, a, 4);
    teleport(s, n, 5, 10);
    assert.ok(E.move(s, a.token, n.id, 7, 10, now).ok);
    teleport(s, n, 5, 10);
    teleport(s, w, 6, 10);
    assert.ok(!E.move(s, a.token, n.id, 7, 10, now).ok); // 間に駒
    const r = piece(s, a, 1);
    teleport(s, r, 20, 12);
    assert.ok(!E.move(s, a.token, r.id, 20, 12 - 11, now).ok); // 射程 11
    assert.ok(E.move(s, a.token, r.id, 20, 2, now).ok); // 射程 10
    teleport(s, r, 20, 12);
    teleport(s, w, 20, 8);
    assert.ok(!E.move(s, a.token, r.id, 20, 3, now).ok); // 遮蔽
    ok(s);
  });

  it("味方マスへは入れない・他人の駒は動かせない・王は攻撃できない", () => {
    const { s, a, b, p, now } = stage();
    const friend = piece(s, a, 4);
    teleport(s, friend, 11, 10);
    assert.ok(!E.move(s, a.token, p.id, 11, 10, now).ok);
    const bp = piece(s, b, 5);
    assert.ok(!E.move(s, a.token, bp.id, bp.x, bp.y - 1, now).ok);
    const k = piece(s, a, 0);
    const enemy = piece(s, b, 4);
    teleport(s, k, 15, 15);
    teleport(s, enemy, 16, 15);
    const r = E.move(s, a.token, k.id, 16, 15, now);
    assert.ok(!r.ok);
  });

  it("試合中でなければ動けない", () => {
    const s = newArena();
    const [p] = joinN(s, 1);
    const pc = piece(s, p, 5);
    assert.ok(!E.move(s, p.token, pc.id, pc.x, pc.y - 1, T0).ok);
  });
});

describe("戦闘（三すくみ 全 9 通り）", () => {
  const A: Attr[] = ["G", "C", "P"];
  const beats = (a: Attr, d: Attr) =>
    (a === "G" && d === "C") || (a === "C" && d === "P") || (a === "P" && d === "G");

  for (const aa of A) {
    for (const da of A) {
      it(`攻撃 ${aa} vs 防御 ${da}`, () => {
        const { s, a, b, now } = duel(21);
        const att = piece(s, a, 5);
        const def = piece(s, b, 5);
        teleport(s, att, 10, 10);
        teleport(s, def, 10, 9);
        setAttr(att, aa);
        setAttr(def, da);
        const r = E.move(s, a.token, att.id, 10, 9, now);
        assert.ok(r.ok);
        if (beats(aa, da)) {
          assert.equal(def.deadUntil, now + C.respawnMs);
          assert.deepEqual([att.x, att.y], [10, 9]);
          assert.equal(att.readyAt, now + C.winStaggerMs);
          assert.equal(s.scores.A, C.points.kill);
          assert.equal(a.stats.kills, 1);
          assert.equal(b.stats.deaths, 1);
        } else if (beats(da, aa)) {
          assert.equal(att.deadUntil, now + C.respawnMs);
          assert.deepEqual([def.x, def.y], [10, 9]);
          assert.equal(def.readyAt, 0); // 防御側は硬直なし
          assert.equal(s.scores.B, C.points.kill);
          assert.equal(b.stats.kills, 1);
        } else {
          assert.equal(att.deadUntil, null);
          assert.equal(def.deadUntil, null);
          assert.deepEqual([att.x, att.y], [10, 10]); // 元のマスへ
          assert.equal(att.readyAt, now + C.tieStaggerMs);
          assert.equal(def.readyAt, now + C.tieStaggerMs);
          assert.deepEqual([s.scores.A, s.scores.B], [0, 0]);
        }
        ok(s);
      });
    }
  }

  it("戦闘ログに属性が含まれない", () => {
    const { s, a, b, now } = duel(22);
    const att = piece(s, a, 5);
    const def = piece(s, b, 5);
    teleport(s, att, 10, 10);
    teleport(s, def, 10, 9);
    setAttr(att, "G");
    setAttr(def, "C");
    E.move(s, a.token, att.id, 10, 9, now);
    for (const e of s.events) assert.ok(!/グー|チョキ|パー/.test(e.text));
  });
});

describe("王", () => {
  const hit = (s: E.ArenaState, a: E.Player, b: E.Player, attr: Attr, now: number, n: number) => {
    const king = piece(s, b, 0);
    const att = piece(s, a, 5);
    teleport(s, att, king.x, king.y - 1 < 0 ? king.y + 1 : king.y + 1);
    // 王の隣（枠の外側）へ。盤の境界を避けて王の前マスに置く
    setAttr(att, attr);
    return E.move(s, a.token, att.id, king.x, king.y, now + n);
  };

  const stageKing = () => {
    const d = duel(31);
    // 王を自由領域へ出して攻撃しやすくする
    const king = piece(d.s, d.b, 0);
    teleport(d.s, king, 15, 8);
    return { ...d, king };
  };

  const attackKing = (d: ReturnType<typeof stageKing>, attr: Attr, at: number, from = [15, 9]) => {
    const att = piece(d.s, d.a, 5);
    if (att.deadUntil === null) teleport(d.s, att, from[0], from[1]);
    else {
      att.deadUntil = null; // 復活を待たず再投入（テスト用）
      att.protectedUntil = 0;
      teleport(d.s, att, from[0], from[1]);
    }
    setAttr(att, attr);
    return E.move(d.s, d.a.token, att.id, 15, 8, at);
  };

  it("王への進入：駒は失われ被弾、同属性 2 回目は無効（駒だけ失う）", () => {
    const d = stageKing();
    assert.ok(attackKing(d, "G", d.now).ok);
    assert.deepEqual(d.b.kingHits, ["G"]);
    assert.equal(d.s.scores.A, C.points.kingHit);
    assert.equal(piece(d.s, d.a, 5).deadUntil, d.now + C.respawnMs);
    assert.deepEqual([piece(d.s, d.b, 0).x, piece(d.s, d.b, 0).y], [15, 8]); // 王は動かない
    assert.ok(attackKing(d, "G", d.now + 10).ok);
    assert.deepEqual(d.b.kingHits, ["G"]);
    assert.equal(d.s.scores.A, C.points.kingHit); // 加点なし
    assert.equal(piece(d.s, d.a, 5).deadUntil, d.now + 10 + C.respawnMs);
    ok(d.s);
  });

  it("3 種で王が死に、全駒が除去される。30 秒後に新しい王で復帰し保護される", () => {
    const d = stageKing();
    attackKing(d, "G", d.now);
    attackKing(d, "C", d.now + 1);
    attackKing(d, "P", d.now + 2);
    assert.equal(d.s.scores.A, C.points.kingHit * 3 + C.points.kingKill);
    assert.equal(d.a.stats.kingKills, 1);
    assert.equal(d.b.kingDownUntil, d.now + 2 + C.kingReturnMs);
    assert.equal(d.b.pieceIds.filter((id) => d.s.pieces.has(id)).length, 0);
    assert.ok(!E.move(d.s, d.b.token, d.b.pieceIds[5], 0, 0, d.now + 100).ok); // 脱落中
    ok(d.s);

    E.tick(d.s, d.now + 2 + C.kingReturnMs - 1);
    assert.equal(d.s.pieces.has(d.b.pieceIds[0]), false);
    const back = d.now + 2 + C.kingReturnMs;
    E.tick(d.s, back);
    assert.equal(d.b.kingDownUntil, null);
    assert.deepEqual(d.b.kingHits, []);
    assert.equal(d.b.pieceIds.filter((id) => d.s.pieces.has(id)).length, 6);
    for (const id of d.b.pieceIds) assert.equal(d.s.pieces.get(id)!.protectedUntil, back + C.spawnProtectMs);
    ok(d.s);
  });
});

describe("出現保護", () => {
  it("保護中の駒は攻撃されず、保護中の駒は攻撃できない。移動すると保護解除", () => {
    const d = duel(41);
    const king = piece(d.s, d.b, 0);
    teleport(d.s, king, 15, 8);
    for (const attr of ["G", "C", "P"] as Attr[]) {
      const att = piece(d.s, d.a, 5);
      att.deadUntil = null;
      teleport(d.s, att, 15, 9);
      setAttr(att, attr);
      E.move(d.s, d.a.token, att.id, 15, 8, d.now + 1);
    }
    const back = d.now + 1 + C.kingReturnMs;
    E.tick(d.s, back);
    const nk = piece(d.s, d.b, 0);
    teleport(d.s, nk, 15, 8);
    nk.protectedUntil = back + C.spawnProtectMs;
    const att = piece(d.s, d.a, 4);
    teleport(d.s, att, 15, 9);
    const r = E.move(d.s, d.a.token, att.id, 15, 8, back + 10);
    assert.ok(!r.ok);
    assert.equal(nk.deadUntil, null);
    // 保護中の駒は攻撃不可、空きマスへ動くと保護解除
    const prot = piece(d.s, d.b, 5);
    teleport(d.s, prot, 15, 10);
    prot.protectedUntil = back + C.spawnProtectMs;
    const victim = piece(d.s, d.a, 5);
    teleport(d.s, victim, 15, 11);
    assert.ok(!E.move(d.s, d.b.token, prot.id, 15, 11, back + 10).ok);
    assert.ok(E.move(d.s, d.b.token, prot.id, 14, 10, back + 10).ok);
    assert.equal(prot.protectedUntil, 0);
    // 保護期限切れ後は攻撃できる
    E.tick(d.s, back + C.spawnProtectMs + 1);
    ok(d.s);
  });
});

describe("駒の復活", () => {
  const killOne = (d: ReturnType<typeof duel>) => {
    const att = piece(d.s, d.a, 5);
    const def = piece(d.s, d.b, 5);
    teleport(d.s, att, 10, 10);
    teleport(d.s, def, 10, 9);
    setAttr(att, "G");
    setAttr(def, "C");
    E.move(d.s, d.a.token, att.id, 10, 9, d.now);
    return def;
  };

  it("15 秒後に自枠の空きマスへ戻り、出現硬直がある", () => {
    const d = duel(51);
    const def = killOne(d);
    E.tick(d.s, d.now + C.respawnMs - 1);
    assert.notEqual(def.deadUntil, null);
    E.tick(d.s, d.now + C.respawnMs);
    assert.equal(def.deadUntil, null);
    const cells = E.slotCells("B", d.b.slot!);
    assert.ok(cells.some((c) => c.x === def.x && c.y === def.y));
    assert.equal(def.readyAt, d.now + C.respawnMs + C.respawnStaggerMs);
    ok(d.s);
  });

  it("枠が埋まっていれば空くまで待機する", () => {
    const d = duel(52);
    const def = killOne(d);
    // 枠の 6 マスを A の駒で埋める（枠内にいた B の駒は自由領域へ）
    const cells = E.slotCells("B", d.b.slot!);
    const blockers: E.Piece[] = [];
    for (const i of [0, 1, 2, 3, 4]) teleport(d.s, piece(d.s, d.b, i), 25 + (i % 5), 10);
    const mine = [piece(d.s, d.a, 0), piece(d.s, d.a, 1), piece(d.s, d.a, 2), piece(d.s, d.a, 3), piece(d.s, d.a, 4)];
    // 6 マスのうち def 以外は 5 駒分。A の駒 5 + もう 1 つは def の元マス（死亡で空）
    cells.forEach((c, i) => {
      if (i < 5) teleport(d.s, mine[i], c.x, c.y);
    });
    const sixth = piece(d.s, d.a, 5);
    teleport(d.s, sixth, cells[5].x, cells[5].y);
    blockers.push(...mine, sixth);
    ok(d.s);
    E.tick(d.s, d.now + C.respawnMs + 10);
    assert.notEqual(def.deadUntil, null, "待機中");
    // 1 マス空ける
    d.s.occupancy.delete(cells[3].y * C.boardW + cells[3].x);
    blockers[3].x = 0;
    blockers[3].y = 12;
    d.s.occupancy.set(12 * C.boardW, blockers[3].id);
    E.tick(d.s, d.now + C.respawnMs + 20);
    assert.equal(def.deadUntil, null);
    assert.deepEqual([def.x, def.y], [cells[3].x, cells[3].y]);
    ok(d.s);
  });

  it("復活待ち中だけ、1 回だけ属性を変更できる", () => {
    const d = duel(53);
    const def = killOne(d);
    assert.ok(E.setAttr(d.s, d.b.token, def.id, "P", d.now + 1).ok);
    assert.equal(def.attr, "P");
    assert.ok(!E.setAttr(d.s, d.b.token, def.id, "G", d.now + 2).ok);
    assert.ok(!E.setAttr(d.s, d.b.token, piece(d.s, d.b, 4).id, "G", d.now + 2).ok); // 生存中
    assert.ok(!E.setAttr(d.s, d.a.token, def.id, "G", d.now + 2).ok); // 他人
  });
});

describe("ラウンド・得点・AFK", () => {
  it("lobby → playing → result → playing。得点・被弾はラウンド開始でリセット", () => {
    const s = newArena(61);
    const ps = joinN(s, 2);
    assert.equal(s.phase, "lobby");
    E.tick(s, T0 + C.lobbyDelayMs - 1);
    assert.equal(s.phase, "lobby");
    const t1 = startRound(s);
    assert.equal(s.round, 1);
    assert.equal(s.phaseEndsAt, t1 + C.roundMs);
    s.scores.A = 5;
    ps[0].stats.kills = 3;
    ps[0].kingHits.push("G");
    const tEnd = t1 + C.roundMs;
    for (const p of ps) E.touch(s, p.token, tEnd - 1); // AFK 撤収を避ける
    E.tick(s, tEnd);
    assert.equal(s.phase, "result");
    assert.equal(s.scores.A, 5); // 結果表示中は保持
    assert.ok(!E.move(s, ps[0].token, ps[0].pieceIds[5], 0, 0, tEnd + 1).ok);
    for (const p of ps) E.touch(s, p.token, tEnd + C.intervalMs - 1);
    E.tick(s, tEnd + C.intervalMs);
    assert.equal(s.phase, "playing");
    assert.equal(s.round, 2);
    assert.deepEqual(s.scores, { A: 0, B: 0 });
    assert.equal(ps[0].stats.kills, 0);
    assert.deepEqual(ps[0].kingHits, []);
    assert.equal(s.pieces.size, 12);
    ok(s);
  });

  it("result 中の参加は次ラウンドから駒が出る", () => {
    const s = newArena(62);
    joinN(s, 1);
    const t1 = startRound(s);
    E.tick(s, t1 + C.roundMs);
    const [late] = joinN(s, 1, t1 + C.roundMs + 5);
    assert.equal(late.status, "active");
    assert.equal(late.pieceIds.filter((id) => s.pieces.has(id)).length, 0);
    E.tick(s, t1 + C.roundMs + C.intervalMs);
    assert.equal(late.pieceIds.filter((id) => s.pieces.has(id)).length, 6);
    ok(s);
  });

  it("勝敗：result で winner / MVP を算出", () => {
    const r = E.roundResult({ A: 3, B: 7 }, [
      { id: "p1", stats: { kills: 3, kingHits: 0, kingKills: 0, deaths: 0 } },
      { id: "p2", stats: { kills: 0, kingHits: 1, kingKills: 1, deaths: 0 } },
    ]);
    assert.equal(r.winner, "B");
    assert.equal(r.mvp, "p2");
    assert.equal(E.roundResult({ A: 1, B: 1 }, []).winner, "draw");
  });

  it("全員が居なくなると lobby に戻り、参加で再開", () => {
    const s = newArena(63);
    const [p] = joinN(s, 1);
    const t1 = startRound(s);
    E.leave(s, p.token, t1 + 1);
    E.tick(s, t1 + C.roundMs);
    E.tick(s, t1 + C.roundMs + C.intervalMs);
    assert.equal(s.phase, "lobby");
    E.join(s, p.token, t1 + C.roundMs + C.intervalMs + 5);
    assert.notEqual(s.phaseEndsAt, null);
  });

  it("AFK：90 秒で休止、3 分で駒撤収・枠解放、操作で復帰", () => {
    const { s, a, b, now } = duel(71);
    const t = now;
    E.touch(s, b.token, t + C.awayMs - 1);
    E.tick(s, t + C.idleMs);
    assert.equal(a.idle, true);
    assert.equal(a.pieceIds.filter((id) => s.pieces.has(id)).length, 6);
    assert.equal(a.status, "active");
    E.tick(s, t + C.awayMs);
    assert.equal(a.status, "away");
    assert.equal(a.slot, null);
    assert.equal(a.pieceIds.filter((id) => s.pieces.has(id)).length, 0);
    assert.equal(b.status, "active"); // 操作があった側は残る
    s.scores.B = 4; // 得点は保持される
    const r = E.join(s, a.token, t + C.awayMs + 1);
    assert.ok(r.ok && r.resumed && r.team === "A");
    assert.equal(a.pieceIds.filter((id) => s.pieces.has(id)).length, 6);
    assert.equal(s.scores.B, 4);
    ok(s);
  });

  it("満員でチームが偏っても自チームの枠に戻る（他チームへは移らない）", () => {
    const s = newArena(72);
    const ps = joinN(s, 30);
    E.tick(s, T0 + 1);
    const a0 = ps.find((p) => p.team === "A")!;
    E.leave(s, a0.token, T0 + 2);
    E.tick(s, T0 + 2 + C.holdMs);
    assert.equal(a0.slot, null);
    const [newcomer] = joinN(s, 1, T0 + 3 + C.holdMs);
    assert.equal(newcomer.team, "A"); // 空いたのは A 側
    assert.equal(newcomer.status, "active");
    const r = E.join(s, a0.token, T0 + 4 + C.holdMs);
    assert.ok(r.ok && r.waiting); // A は満員なので待機
    ok(s);
  });
});
