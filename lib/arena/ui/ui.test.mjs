// 実行: node --experimental-strip-types --test lib/arena/ui/ui.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { applyPatch } from "./applyPatch.ts";
import { legalTargets } from "./legalTargets.ts";

const piece = (id, owner, team, type, x, y, extra = {}) => ({
  id, owner, team, type, x, y, dead: false, readyAt: 0, deadUntil: null,
  protectedUntil: 0, revealed: false, attr: null, ...extra,
});
const player = (id, team, slot, extra = {}) => ({
  id, team, slot, status: "active", online: true,
  stats: { kills: 0, kingHits: 0, kingKills: 0, deaths: 0, sacrifices: 0 }, ...extra,
});
const base = () => ({
  serverNow: 1000, phase: "playing", phaseEndsAt: 5000, round: 1, you: "pa",
  scores: { A: 0, B: 0 },
  players: [player("pa", "A", 0), player("pb", "B", 0)],
  pieces: [piece("A0", "pa", "A", "R", 5, 10), piece("B0", "pb", "B", "P", 6, 10)],
  kings: {
    A: { team: "A", x: 11, y: 15, hits: [], dead: false },
    B: { team: "B", x: 11, y: 0, hits: [], dead: false },
  },
  events: [], result: null, board: { w: 24, h: 16 }, respawnDelay: 10000,
});
const patch = (ops, extra = {}) => ({
  type: "patch", seq: 2, serverNow: 1100, ops, events: [],
  scores: { A: 0, B: 0 }, phase: "playing", ...extra,
});
const ids = (t) => t.map(([x, y]) => `${x},${y}`);

test("move/dead/spawn/remove", () => {
  const s = base();
  const r = applyPatch(s, patch([
    { op: "move", id: "A0", x: 5, y: 9, readyAt: 9999 },
    { op: "dead", id: "B0", until: 2000 },
    { op: "player", player: player("pc", "B", 1) },
    { op: "spawn", piece: piece("B1", "pc", "B", "N", 4, 1) },
  ]));
  assert.equal(r.needResync, false);
  assert.equal(r.snap.pieces.find((p) => p.id === "A0").y, 9);
  const b0 = r.snap.pieces.find((p) => p.id === "B0");
  assert.equal(b0.dead, true);
  assert.equal(b0.deadUntil, 2000);
  assert.equal(r.snap.pieces.length, 3);
  assert.equal(s.pieces[0].y, 10, "入力は不変");
  const r2 = applyPatch(r.snap, patch([{ op: "remove", id: "B0" }]));
  assert.equal(r2.snap.pieces.length, 2);
});

test("王の被弾・王死・ラウンド更新でリセット・result", () => {
  let s = base();
  s = applyPatch(s, patch([{ op: "kinghit", team: "B", attr: "G", by: "pa", hits: ["G"] }])).snap;
  s = applyPatch(s, patch([
    { op: "kinghit", team: "B", attr: "C", by: "pa", hits: ["G", "C"] },
    { op: "score", scores: { A: 6, B: 0 } },
  ], { scores: { A: 6, B: 0 } })).snap;
  assert.deepEqual(s.kings.B.hits, ["G", "C"]);
  assert.deepEqual(s.scores, { A: 6, B: 0 });
  const result = { winner: "A", reason: "king", mvp: "pa" };
  s = applyPatch(s, patch([
    { op: "kingdown", team: "B", by: "pa" },
    { op: "phase", phase: "result", endsAt: 9000, round: 1, result },
  ], { phase: "result" })).snap;
  assert.equal(s.kings.B.dead, true);
  assert.equal(s.phase, "result");
  assert.deepEqual(s.result, result);
  s = applyPatch(s, patch([
    { op: "phase", phase: "playing", endsAt: 20000, round: 2, result: null },
  ])).snap;
  assert.deepEqual(s.kings.B.hits, []);
  assert.equal(s.kings.B.dead, false);
  assert.equal(s.result, null);
  assert.equal(s.round, 2);
});

test("attr / player / playerGone / events", () => {
  let s = base();
  s = applyPatch(s, patch([{ op: "attr", id: "A0", attr: "C" }])).snap;
  assert.equal(s.pieces[0].attr, "C");
  s = applyPatch(s, patch([{ op: "player", player: player("pb", "B", 0, { online: false }) }])).snap;
  assert.equal(s.players.find((p) => p.id === "pb").online, false);
  const ev = { id: 1, at: 1, kind: "combat", text: "x" };
  s = applyPatch(s, patch([], { events: [ev] })).snap;
  s = applyPatch(s, patch([], { events: [ev] })).snap;
  assert.equal(s.events.length, 1, "重複イベントは追記しない");
  s = applyPatch(s, patch([{ op: "remove", id: "B0" }, { op: "playerGone", id: "pb" }])).snap;
  assert.equal(s.players.length, 1);
});

test("未知プレイヤーの駒は needResync", () => {
  const r = applyPatch(base(), patch([{ op: "spawn", piece: piece("A9", "pz", "A", "P", 3, 14) }]));
  assert.equal(r.needResync, true);
});

test("legalTargets: 射程・遮蔽・味方・敵", () => {
  const s = base();
  const rook = s.pieces[0];
  const t = ids(legalTargets(s, rook));
  assert.ok(t.includes("6,10"), "敵駒へ進入可");
  assert.ok(!t.includes("7,10"), "敵の先へは進めない");
  assert.ok(t.includes("5,4") && !t.includes("5,3"), "飛は射程6");
  s.pieces.push(piece("A1", "pc", "A", "P", 5, 8));
  const t2 = ids(legalTargets(s, rook));
  assert.ok(t2.includes("5,9") && !t2.includes("5,8") && !t2.includes("5,7"), "味方で遮蔽");
});

test("legalTargets: 歩1・走2・盤外", () => {
  const s = base();
  s.pieces = [piece("A0", "pa", "A", "P", 0, 15), piece("A1", "pc", "A", "N", 10, 8)];
  assert.equal(legalTargets(s, s.pieces[0]).length, 3, "歩は隅から3方向");
  const n = ids(legalTargets(s, s.pieces[1]));
  assert.ok(n.includes("12,8") && !n.includes("13,8"));
  s.pieces.push(piece("B1", "pd", "B", "P", 11, 8));
  const n2 = ids(legalTargets(s, s.pieces[1]));
  assert.ok(n2.includes("11,8") && !n2.includes("12,8"), "走は1マス目が敵なら先へ進めない");
});

test("legalTargets: 自陣王は不可・敵王は犠牲可", () => {
  const s = base();
  s.pieces = [piece("A0", "pa", "A", "P", 11, 14), piece("A1", "pc", "A", "R", 11, 6)];
  const own = ids(legalTargets(s, s.pieces[0]));
  assert.ok(!own.includes("11,15"), "自陣王マスは不可");
  const r = ids(legalTargets(s, s.pieces[1]));
  assert.ok(r.includes("11,0"), "敵王マスは犠牲として可");
  s.pieces[1] = piece("A1", "pc", "A", "R", 11, 1);
  assert.ok(ids(legalTargets(s, s.pieces[1])).includes("11,0"));
  s.pieces[1] = piece("A1", "pc", "A", "R", 10, 1);
  assert.ok(ids(legalTargets(s, s.pieces[1])).includes("11,0"), "斜めからも可");
});
