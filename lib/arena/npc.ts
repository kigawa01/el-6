// NPC（サーバーが動かす自動参加プレイヤー）。
// 人間が少ないときだけ各チームの枠を埋め、簡単なヒューリスティックで動く。
// 盤面の最終判定は engine.move に任せ、ここでは「どこへ動きたいか」だけを決める。

import { CONFIG as C } from "./config";
import * as E from "./engine";
import type { Attr, TeamId } from "./types";

export interface NpcOptions {
  enabled?: boolean;
  /** 人間を含めて各チームをこの人数まで埋める */
  targetPerTeam?: number;
  /** 駒ごとの判断間隔（ms） */
  thinkMs?: number;
  /** 未被弾の敵王へ犠牲を狙う確率（0..1） */
  sacrificeChance?: number;
}

interface Tuning {
  enabled: boolean;
  targetPerTeam: number;
  thinkMs: number;
  sacrificeChance: number;
}

interface Cell {
  x: number;
  y: number;
  score: number;
}

const TEAMS: TeamId[] = ["A", "B"];
const ATTRS: Attr[] = ["G", "C", "P"];
const DIRS: Array<[number, number]> = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1],
];

const other = (t: TeamId): TeamId => (t === "A" ? "B" : "A");
const cheb = (ax: number, ay: number, bx: number, by: number): number =>
  Math.max(Math.abs(ax - bx), Math.abs(ay - by));
const cellKey = (x: number, y: number): number => y * C.boardW + x;
const beats = (a: Attr, b: Attr): boolean =>
  (a === "G" && b === "C") || (a === "C" && b === "P") || (a === "P" && b === "G");

function tuning(o: NpcOptions): Tuning {
  return {
    enabled: o.enabled ?? C.npcEnabled,
    targetPerTeam: Math.max(0, o.targetPerTeam ?? C.npcTargetPerTeam),
    thinkMs: Math.max(0, o.thinkMs ?? C.npcThinkMs),
    sacrificeChance: Math.min(1, Math.max(0, o.sacrificeChance ?? C.npcSacrificePct / 100)),
  };
}

/**
 * 毎 tick 呼ぶ。人間の着席数に合わせて NPC を増減し、試合中なら行動させる。
 * 人間が 1 人も着席していなければ NPC は全員引っ込む。
 */
export function driveNpcs(s: E.ArenaState, now: number, options: NpcOptions = {}): void {
  // teamLobby では engine 側のボットが全枠を埋めるので、NPC は使わない
  if (s.teamLobby) return;
  const o = tuning(options);
  if (!o.enabled) return;
  // チームロビー（王様あり）では engine 側の bot が NPC を担当する
  if (s.teamLobby) return;

  let humans = 0;
  for (const sl of s.slots) if (sl.owner && !sl.owner.npc) humans += 1;
  if (humans === 0) {
    for (const p of [...s.players.values()]) {
      if (p.npc) E.removeNpc(s, p, now);
    }
    return;
  }

  balance(s, now, o);
  if (s.phase !== "playing") return;
  act(s, now, o);
}

/** 人間を含めた各チームの人数を targetPerTeam に合わせる。人間が増えたら NPC から減らす */
function balance(s: E.ArenaState, now: number, o: Tuning): void {
  for (const team of TEAMS) {
    const owners = s.slots
      .filter((sl) => sl.team === team && sl.owner)
      .map((sl) => sl.owner as E.Player);
    const bots = owners.filter((p) => p.npc);
    const humans = owners.length - bots.length;
    const target = Math.max(o.targetPerTeam, humans);

    // 余剰 NPC は末尾（後から入った枠）から引っ込める
    let total = owners.length;
    for (let i = bots.length - 1; i >= 0 && total > target; i -= 1) {
      if (E.removeNpc(s, bots[i], now)) total -= 1;
    }

    total = s.slots.filter((sl) => sl.team === team && sl.owner).length;
    while (total < target) {
      const added = E.addNpc(s, team, now);
      if (!added || added.slot === null) break;
      total += 1;
    }
  }
}

/** 試合中の NPC を動かす */
function act(s: E.ArenaState, now: number, o: Tuning): void {
  for (const p of s.players.values()) {
    if (!p.npc || p.slot === null || p.status !== "active") continue;
    const pc = E.pieceOf(s, p);
    if (!pc) continue;

    if (pc.deadUntil !== null) {
      // 復活待ちの間に、まだ被弾していない属性へ変えておく
      if (p.pending === null) p.pending = respawnLoadout(s, pc);
      continue;
    }

    if (now < p.nextActAt) continue;
    p.nextActAt = now + Math.round(o.thinkMs * (0.65 + s.rng() * 0.7));

    // 向きを決めておけば、移動・戦闘・王への犠牲は engine.tick の自動前進が行う
    const best = rank(s, pc, now, o)[0];
    if (!best) continue; // 全方向が塞がっている。向きは保ったまま足踏みする
    E.setDir(s, p.token, Math.sign(best.x - pc.x), Math.sign(best.y - pc.y), now);
  }
}

/** 死んだ NPC の次回復活で使う属性。今の属性が既に被弾済みなら未使用へ変える */
function respawnLoadout(s: E.ArenaState, pc: E.Piece): E.PendingLoadout {
  const hits = s.kings[other(pc.team)].hits;
  if (!hits.includes(pc.attr)) return {};
  const fresh = ATTRS.filter((a) => !hits.includes(a));
  if (fresh.length === 0) return {};
  return { attr: fresh[Math.floor(s.rng() * fresh.length)] };
}

/** 8 方向の到達可能マスを、行きたい順に並べて返す */
function rank(s: E.ArenaState, pc: E.Piece, now: number, o: Tuning): Cell[] {
  const et = other(pc.team);
  const enemyKing = s.kings[et];
  const myKing = s.kings[pc.team];
  const enemies = [...s.pieces.values()].filter((e) => e.team === et && e.deadUntil === null);
  const fresh = !enemyKing.hits.includes(pc.attr);
  const wantSac = fresh && s.rng() < o.sacrificeChance;
  const threat = nearest(myKing.x, myKing.y, enemies);
  const range = C.range;
  const out: Cell[] = [];

  for (const [dx, dy] of DIRS) {
    for (let d = 1; d <= range; d += 1) {
      const x = pc.x + dx * d;
      const y = pc.y + dy * d;
      if (x < 0 || x >= C.boardW || y < 0 || y >= C.boardH) break;

      const occ = s.occupancy.get(cellKey(x, y));
      if (occ === undefined) {
        const ne = Math.min(6, nearest(x, y, enemies));
        let score = 40 - ne * 6 - cheb(x, y, enemyKing.x, enemyKing.y) * 3;
        if (fresh) score += wantSac ? 80 : 20;
        if (threat <= 3) score += 25 - cheb(x, y, myKing.x, myKing.y) * 5;
        out.push({ x, y, score: score + s.rng() * 6 });
        continue;
      }
      if (occ === `king:${pc.team}`) break; // 自軍の王マスには入れない
      if (occ === `king:${et}`) {
        out.push({ x, y, score: fresh ? (wantSac ? 300 : 40) : -200 });
        break;
      }

      const e = s.pieces.get(occ);
      if (!e) break;
      if (e.team === pc.team) break; // 共食いはしない
      let score: number;
      if (e.protectedUntil > now) score = -300;
      else if (beats(pc.attr, e.attr)) score = 180;
      else if (beats(e.attr, pc.attr)) score = -20;
      else score = 70; // あいこ
      if (cheb(myKing.x, myKing.y, e.x, e.y) <= 2) score += 80; // 王に近い敵を優先
      out.push({ x, y, score: score + s.rng() * 6 });
      break;
    }
  }

  out.sort((a, b) => b.score - a.score || a.y - b.y || a.x - b.x);
  return out;
}

function nearest(x: number, y: number, list: E.Piece[]): number {
  let d = 99;
  for (const e of list) {
    const v = cheb(x, y, e.x, e.y);
    if (v < d) d = v;
  }
  return d;
}
