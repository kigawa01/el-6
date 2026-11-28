// 実行: node --experimental-strip-types --test lib/arena/ui/ui.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { applyPatch } from "./applyPatch.ts";
import { legalTargets } from "./legalTargets.ts";

const piece = (id, owner, team, x, y, extra = {}) => ({
  id, owner, team, x, y, dead: false, readyAt: 0, deadUntil: null,
  protectedUntil: 0, revealed: false, attr: null, dir: null, ...extra,
});
const player = (id, team, slot, extra = {}) => ({
  id, team, slot, status: "active", online: true,
  stats: { kills: 0, kingHits: 0, kingKills: 0, deaths: 0, sacrifices: 0 }, ...extra,
});
const base = () => ({
  serverNow: 1000, phase: "playing", phaseEndsAt: 5000, round: 1, you: "pa",
  scores: { A: 0, B: 0 },
  players: [player("pa", "A", 0), player("pb", "B", 0)],
  pieces: [piece("A0", "pa", "A", 5, 10), piece("B0", "pb", "B", 6, 10)],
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
    { op: "dir", id: "A0", dir: { dx: 1, dy: -1 } },
    { op: "dead", id: "B0", until: 2000 },
    { op: "player", player: player("pc", "B", 1) },
    { op: "spawn", piece: piece("B1", "pc", "B", 4, 1) },
  ]));
  assert.equal(r.needResync, false);
  const a0 = r.snap.pieces.find((p) => p.id === "A0");
  assert.equal(a0.y, 9);
  assert.deepEqual(a0.dir, { dx: 1, dy: -1 });
  const b0 = r.snap.pieces.find((p) => p.id === "B0");
  assert.equal(b0.dead, true);
  assert.equal(b0.deadUntil, 2000);
  assert.equal(b0.dir, null);
  assert.equal(r.snap.pieces.length, 3);
  assert.equal(s.pieces[0].y, 10, "入力は不変");
  const r2 = applyPatch(r.snap, patch([
    { op: "remove", id: "B0" },
    { op: "dir", id: "A0", dir: null },
  ]));
  assert.equal(r2.snap.pieces.length, 2);
  assert.equal(r2.snap.pieces.find((p) => p.id === "A0").dir, null);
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
  const r = applyPatch(base(), patch([{ op: "spawn", piece: piece("A9", "pz", "A", 3, 14) }]));
  assert.equal(r.needResync, true);
});

test("全ての手は8方向に1マス。敵駒と味方の手を選べる", () => {
  const s = base();
  const p = s.pieces[0];
  s.pieces.push(piece("A1", "pc", "A", p.x, p.y - 1));
  const targets = ids(legalTargets(s, p));
  assert.ok(targets.includes("6,10"));
  assert.ok(targets.includes("5,9"));
  assert.ok(!targets.includes("7,10"));
  assert.ok(!targets.includes("5,8"));
  assert.equal(legalTargets(s, p).length, 8);
});

test("自陣王では弾かれ、敵王へは犠牲攻撃できる", () => {
  const s = base();
  s.pieces = [piece("A0", "pa", "A", 11, 14), piece("A1", "pc", "A", 11, 1)];
  assert.ok(ids(legalTargets(s, s.pieces[0])).includes("11,15"));
  assert.ok(ids(legalTargets(s, s.pieces[1])).includes("11,0"));
});
