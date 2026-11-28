// アリーナの純粋なゲームロジック。I/O を持たず、時計は now、乱数は state.rng で注入する。
// 変更は state.journal に記録され、takeChanges() で 1 patch 分として取り出される。

import { CONFIG as C } from "./config";
import type {
  Attr,
  Op,
  Phase,
  PieceType,
  PlayerPublic,
  PlayerStats,
  PlayerStatus,
  PublicEvent,
  PublicPiece,
  Scores,
  TeamId,
} from "./types";

const W = C.boardW;
const H = C.boardH;
const TEAMS: TeamId[] = ["A", "B"];

export interface Player {
  /** 認証トークン。本人にしか返さない */
  token: string;
  /** 公開 ID（"p3"） */
  pub: string;
  num: number;
  team: TeamId | null;
  /** チーム内の枠番号 */
  slot: number | null;
  /** 最後に使った枠番号（再参加で優先） */
  lastSlot: number | null;
  status: PlayerStatus;
  online: boolean;
  idle: boolean;
  lastInputAt: number;
  holdUntil: number | null;
  kingHits: Attr[];
  kingDownUntil: number | null;
  stats: PlayerStats;
  pieceIds: string[];
}

export interface Piece {
  id: string;
  owner: Player;
  team: TeamId;
  type: PieceType;
  attr: Attr | null;
  x: number;
  y: number;
  readyAt: number;
  deadUntil: number | null;
  protectedUntil: number;
  /** 0..5。枠内の定位置 */
  home: number;
  /** 今回の復活待ちで属性を変更済みか */
  attrChanged: boolean;
}

export interface Slot {
  team: TeamId;
  index: number;
  owner: Player | null;
}

export interface AttrOp {
  owner: string;
  id: string;
  attr: Attr;
}

interface Journal {
  ops: Op[];
  attrOps: AttrOp[];
  events: PublicEvent[];
  dirty: Set<Player>;
  gone: string[];
  touched: boolean;
}

export interface ArenaState {
  id: string;
  phase: Phase;
  phaseEndsAt: number | null;
  round: number;
  players: Map<string, Player>; // token -> Player
  byPub: Map<string, Player>;
  slots: Slot[];
  waiting: Player[];
  pieces: Map<string, Piece>;
  occupancy: Map<number, string>; // y * W + x -> pieceId
  scores: Scores;
  events: PublicEvent[];
  eventSeq: number;
  nextNum: number;
  rng: () => number;
  newToken: () => string;
  journal: Journal;
}

export interface Changes {
  ops: Op[];
  attrOps: AttrOp[];
  events: PublicEvent[];
}

export type MoveResult = { ok: true } | { ok: false; error: string };
export type JoinResult =
  | {
      ok: true;
      token: string;
      pub: string;
      team: TeamId | null;
      slot: number | null;
      resumed: boolean;
      waiting: boolean;
    }
  | { ok: false; error: string };

// ------------------------------------------------------------ 生成・基本

export function createArena(opts?: {
  rng?: () => number;
  newToken?: () => string;
}): ArenaState {
  const slots: Slot[] = [];
  for (const team of TEAMS) {
    for (let index = 0; index < C.slotsPerTeam; index += 1) {
      slots.push({ team, index, owner: null });
    }
  }
  let tokenSeq = 0;
  return {
    id: "arena-1",
    phase: "lobby",
    phaseEndsAt: null,
    round: 0,
    players: new Map(),
    byPub: new Map(),
    slots,
    waiting: [],
    pieces: new Map(),
    occupancy: new Map(),
    scores: { A: 0, B: 0 },
    events: [],
    eventSeq: 0,
    nextNum: 1,
    rng: opts?.rng ?? Math.random,
    newToken: opts?.newToken ?? (() => `t${(tokenSeq += 1)}`),
    journal: newJournal(),
  };
}

function newJournal(): Journal {
  return {
    ops: [],
    attrOps: [],
    events: [],
    dirty: new Set(),
    gone: [],
    touched: false,
  };
}

const cellKey = (x: number, y: number): number => y * W + x;

function slotOf(s: ArenaState, team: TeamId, index: number): Slot {
  return s.slots[(team === "A" ? 0 : C.slotsPerTeam) + index];
}

/** 枠内 6 マスの定位置（C.pieceTypes と同じ並び） */
export function slotCells(team: TeamId, index: number): Array<{ x: number; y: number }> {
  const x0 = 2 * index;
  const back = team === "A" ? H - 1 : 0;
  const mid = team === "A" ? H - 2 : 1;
  const front = team === "A" ? H - 3 : 2;
  return [
    { x: x0, y: back }, // K
    { x: x0, y: mid }, // R
    { x: x0 + 1, y: mid }, // N
    { x: x0 + 1, y: back }, // N
    { x: x0, y: front }, // P
    { x: x0 + 1, y: front }, // P
  ];
}

function beats(a: Attr, b: Attr): boolean {
  return (a === "G" && b === "C") || (a === "C" && b === "P") || (a === "P" && b === "G");
}

const teamName = (t: TeamId): string => (t === "A" ? "青" : "赤");
const typeName = (t: PieceType): string =>
  t === "K" ? "王" : t === "R" ? "飛" : t === "N" ? "走" : "歩";

export function pieceAt(s: ArenaState, x: number, y: number): Piece | null {
  const id = s.occupancy.get(cellKey(x, y));
  return id === undefined ? null : (s.pieces.get(id) ?? null);
}

// ------------------------------------------------------------ 公開形

export function toPublicPiece(p: Piece, viewer: Player | null = null): PublicPiece {
  return {
    id: p.id,
    owner: p.owner.pub,
    team: p.team,
    type: p.type,
    x: p.x,
    y: p.y,
    dead: p.deadUntil !== null,
    readyAt: p.readyAt,
    deadUntil: p.deadUntil,
    protectedUntil: p.protectedUntil,
    attr: viewer !== null && p.owner === viewer ? p.attr : null,
  };
}

export function toPublicPlayer(p: Player): PlayerPublic {
  return {
    id: p.pub,
    team: p.team,
    slot: p.slot,
    status: p.status,
    online: p.online,
    idle: p.idle,
    kingHits: [...p.kingHits],
    kingDownUntil: p.kingDownUntil,
    stats: { ...p.stats },
  };
}

// ------------------------------------------------------------ ジャーナル

function touchPlayer(s: ArenaState, p: Player): void {
  s.journal.dirty.add(p);
  s.journal.touched = true;
}

function emit(s: ArenaState, op: Op): void {
  s.journal.ops.push(op);
  s.journal.touched = true;
}

function emitEvent(
  s: ArenaState,
  now: number,
  e: Omit<PublicEvent, "id" | "at">,
): void {
  s.eventSeq += 1;
  const ev: PublicEvent = { id: s.eventSeq, at: now, ...e };
  s.events.push(ev);
  if (s.events.length > C.eventKeep) s.events.splice(0, s.events.length - C.eventKeep);
  s.journal.events.push(ev);
  s.journal.touched = true;
}

function emitSpawn(s: ArenaState, p: Piece): void {
  emit(s, { op: "spawn", piece: toPublicPiece(p) });
  if (p.attr) s.journal.attrOps.push({ owner: p.owner.pub, id: p.id, attr: p.attr });
}

export function hasChanges(s: ArenaState): boolean {
  return s.journal.touched;
}

export function takeChanges(s: ArenaState): Changes | null {
  const j = s.journal;
  if (!j.touched) return null;
  const ops = j.ops;
  for (const p of j.dirty) {
    if (s.byPub.get(p.pub) === p) ops.push({ op: "player", player: toPublicPlayer(p) });
  }
  for (const id of j.gone) ops.push({ op: "playerGone", id });
  const out: Changes = { ops, attrOps: j.attrOps, events: j.events };
  s.journal = newJournal();
  return out;
}

// ------------------------------------------------------------ 駒の出し入れ

function removePiece(s: ArenaState, p: Piece): void {
  if (!s.pieces.delete(p.id)) return;
  if (p.deadUntil === null && s.occupancy.get(cellKey(p.x, p.y)) === p.id) {
    s.occupancy.delete(cellKey(p.x, p.y));
  }
  emit(s, { op: "remove", id: p.id });
}

function removePlayerPieces(s: ArenaState, pl: Player): void {
  for (const id of pl.pieceIds) {
    const p = s.pieces.get(id);
    if (p) removePiece(s, p);
  }
}

/** 駒が盤から消える（死亡）。occupancy から外し、復活待ちにする */
function killPiece(s: ArenaState, p: Piece, now: number): void {
  if (s.occupancy.get(cellKey(p.x, p.y)) === p.id) s.occupancy.delete(cellKey(p.x, p.y));
  p.deadUntil = now + C.respawnMs;
  p.attrChanged = false;
  emit(s, { op: "dead", id: p.id, until: p.deadUntil });
}

/** 枠内の空きマスに置く（定位置優先）。置けなければ false */
function placePiece(s: ArenaState, p: Piece): boolean {
  const pl = p.owner;
  if (pl.slot === null || pl.team === null) return false;
  const cells = slotCells(pl.team, pl.slot);
  const order = [p.home, ...cells.map((_, i) => i).filter((i) => i !== p.home)];
  for (const i of order) {
    const c = cells[i];
    if (!s.occupancy.has(cellKey(c.x, c.y))) {
      p.x = c.x;
      p.y = c.y;
      s.occupancy.set(cellKey(c.x, c.y), p.id);
      return true;
    }
  }
  return false;
}

function shuffledAttrs(s: ArenaState): Attr[] {
  const a: Attr[] = [];
  (Object.keys(C.attrDist) as Attr[]).forEach((k) => {
    for (let i = 0; i < C.attrDist[k]; i += 1) a.push(k);
  });
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(s.rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** プレイヤーの 6 駒を枠に出す。置けない駒は空くまで復活待ち（deadUntil = now）にする */
function spawnPieces(s: ArenaState, pl: Player, now: number, protect: boolean): void {
  if (pl.slot === null || pl.team === null) return;
  removePlayerPieces(s, pl);
  const attrs = shuffledAttrs(s);
  let ai = 0;
  C.pieceTypes.forEach((type, i) => {
    const cell = slotCells(pl.team as TeamId, pl.slot as number)[i];
    const p: Piece = {
      id: pl.pieceIds[i],
      owner: pl,
      team: pl.team as TeamId,
      type,
      attr: type === "K" ? null : attrs[ai++],
      x: cell.x,
      y: cell.y,
      readyAt: 0,
      deadUntil: null,
      protectedUntil: protect ? now + C.spawnProtectMs : 0,
      home: i,
      attrChanged: false,
    };
    s.pieces.set(p.id, p);
    if (!placePiece(s, p)) p.deadUntil = now;
    emitSpawn(s, p);
  });
}

// ------------------------------------------------------------ 参加・枠

function teamCounts(s: ArenaState): Record<TeamId, number> {
  const c: Record<TeamId, number> = { A: 0, B: 0 };
  for (const sl of s.slots) if (sl.owner) c[sl.team] += 1;
  return c;
}

function freeSlotIndex(s: ArenaState, team: TeamId, prefer: number | null): number | null {
  if (prefer !== null && prefer < C.slotsPerTeam && !slotOf(s, team, prefer).owner) {
    return prefer;
  }
  for (let i = 0; i < C.slotsPerTeam; i += 1) {
    if (!slotOf(s, team, i).owner) return i;
  }
  return null;
}

/** 人数の少ない（かつ空きのある）チーム。同数は乱数。どちらも満員なら null */
function chooseTeam(s: ArenaState): TeamId | null {
  const c = teamCounts(s);
  const open = TEAMS.filter((t) => c[t] < C.slotsPerTeam);
  if (open.length === 0) return null;
  if (open.length === 1) return open[0];
  if (c.A !== c.B) return c.A < c.B ? "A" : "B";
  return s.rng() < 0.5 ? "A" : "B";
}

function setInput(s: ArenaState, p: Player, now: number): void {
  p.lastInputAt = now;
  if (p.idle) {
    p.idle = false;
    touchPlayer(s, p);
  }
}

/** 枠を確保して着席する。確保できなければ観戦待ち列へ */
function seat(s: ArenaState, p: Player, now: number): boolean {
  const team = p.team ?? chooseTeam(s);
  const idx = team === null ? null : freeSlotIndex(s, team, p.lastSlot);
  if (team === null || idx === null) {
    p.status = "waiting";
    if (!s.waiting.includes(p)) s.waiting.push(p);
    touchPlayer(s, p);
    return false;
  }
  slotOf(s, team, idx).owner = p;
  p.team = team;
  p.slot = idx;
  p.lastSlot = idx;
  p.status = "active";
  p.holdUntil = null;
  const w = s.waiting.indexOf(p);
  if (w >= 0) s.waiting.splice(w, 1);
  touchPlayer(s, p);
  if (s.phase !== "result" && p.kingDownUntil === null) spawnPieces(s, p, now, false);
  scheduleLobby(s, now);
  return true;
}

function scheduleLobby(s: ArenaState, now: number): void {
  if (s.phase === "lobby" && s.phaseEndsAt === null) {
    s.phaseEndsAt = now + C.lobbyDelayMs;
    emit(s, { op: "phase", phase: s.phase, endsAt: s.phaseEndsAt, round: s.round });
  }
}

function releaseSlot(s: ArenaState, p: Player, status: PlayerStatus): void {
  if (p.team !== null && p.slot !== null) {
    slotOf(s, p.team, p.slot).owner = null;
    p.lastSlot = p.slot;
  }
  p.slot = null;
  p.holdUntil = null;
  p.status = status;
  touchPlayer(s, p);
}

function promoteWaiting(s: ArenaState, now: number): void {
  if (s.waiting.length === 0) return;
  for (const p of [...s.waiting]) {
    if (!s.waiting.includes(p)) continue;
    seat(s, p, now);
  }
}

function purgeInactive(s: ArenaState): void {
  for (const [token, p] of s.players) {
    if (p.slot === null && p.status !== "waiting") {
      s.players.delete(token);
      s.byPub.delete(p.pub);
      s.journal.dirty.delete(p);
      s.journal.gone.push(p.pub);
      s.journal.touched = true;
    }
  }
}

export function join(s: ArenaState, token: string | undefined, now: number): JoinResult {
  const known = token ? s.players.get(token) : undefined;
  if (known) {
    const p = known;
    setInput(s, p, now);
    if (p.slot !== null) {
      if (p.status === "left") {
        p.status = "active";
        p.holdUntil = null;
        touchPlayer(s, p);
        if (s.phase !== "result" && p.kingDownUntil === null) spawnPieces(s, p, now, false);
        scheduleLobby(s, now);
      }
    } else if (p.status !== "waiting") {
      seat(s, p, now);
    }
    return infoOf(p, true);
  }

  if (s.players.size >= C.maxTracked) {
    purgeInactive(s);
    if (s.players.size >= C.maxTracked) return { ok: false, error: "混雑しています" };
  }
  const num = s.nextNum;
  s.nextNum += 1;
  const p: Player = {
    token: s.newToken(),
    pub: `p${num}`,
    num,
    team: null,
    slot: null,
    lastSlot: null,
    status: "waiting",
    online: false,
    idle: false,
    lastInputAt: now,
    holdUntil: null,
    kingHits: [],
    kingDownUntil: null,
    stats: { kills: 0, kingHits: 0, kingKills: 0, deaths: 0 },
    pieceIds: C.pieceTypes.map((_, i) => `p${num}-${i}`),
  };
  s.players.set(p.token, p);
  s.byPub.set(p.pub, p);
  seat(s, p, now);
  return infoOf(p, false);
}

function infoOf(p: Player, resumed: boolean): JoinResult {
  return {
    ok: true,
    token: p.token,
    pub: p.pub,
    team: p.team,
    slot: p.slot,
    resumed,
    waiting: p.status === "waiting",
  };
}

/** 明示退出。駒を除去し、枠は holdMs だけ保持（再接続用）。得点・王被弾は保持 */
export function leave(s: ArenaState, token: string, now: number): boolean {
  const p = s.players.get(token);
  if (!p) return false;
  if (p.slot !== null && p.status === "active") {
    removePlayerPieces(s, p);
    p.status = "left";
    p.holdUntil = now + C.holdMs;
    p.online = false;
    touchPlayer(s, p);
  } else if (p.status === "waiting") {
    const w = s.waiting.indexOf(p);
    if (w >= 0) s.waiting.splice(w, 1);
    p.status = "away";
    touchPlayer(s, p);
  }
  return true;
}

export function setOnline(s: ArenaState, token: string, online: boolean): void {
  const p = s.players.get(token);
  if (!p || p.online === online) return;
  p.online = online;
  touchPlayer(s, p);
}

export function touch(s: ArenaState, token: string, now: number): void {
  const p = s.players.get(token);
  if (p) setInput(s, p, now);
}

// ------------------------------------------------------------ 得点

function addScore(s: ArenaState, team: TeamId, pts: number): void {
  s.scores[team] += pts;
  s.journal.touched = true;
}

// ------------------------------------------------------------ 移動・戦闘

export function move(
  s: ArenaState,
  token: string,
  pieceId: string,
  tx: number,
  ty: number,
  now: number,
): MoveResult {
  const pl = s.players.get(token);
  if (!pl) return { ok: false, error: "参加者ではありません" };
  setInput(s, pl, now);
  if (s.phase !== "playing") return { ok: false, error: "試合中ではありません" };
  if (pl.slot === null || pl.status !== "active") {
    return { ok: false, error: "参加していません" };
  }
  if (pl.kingDownUntil !== null) return { ok: false, error: "脱落中です" };
  if (!Number.isInteger(tx) || !Number.isInteger(ty) || tx < 0 || tx >= W || ty < 0 || ty >= H) {
    return { ok: false, error: "盤の外です" };
  }
  const p = s.pieces.get(pieceId);
  if (!p || p.owner !== pl) return { ok: false, error: "自分の駒ではありません" };
  if (p.deadUntil !== null) return { ok: false, error: "復活待ちです" };
  if (p.readyAt > now) return { ok: false, error: "クールダウン中です" };

  const dx = tx - p.x;
  const dy = ty - p.y;
  if (dx === 0 && dy === 0) return { ok: false, error: "同じマスです" };
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (!(dx === 0 || dy === 0 || adx === ady)) {
    return { ok: false, error: "8 方向にしか動けません" };
  }
  const dist = Math.max(adx, ady);
  if (dist > C.range[p.type]) return { ok: false, error: "届きません" };
  for (let i = 1; i < dist; i += 1) {
    if (s.occupancy.has(cellKey(p.x + Math.sign(dx) * i, p.y + Math.sign(dy) * i))) {
      return { ok: false, error: "間に駒があります" };
    }
  }

  const target = pieceAt(s, tx, ty);
  if (!target) {
    relocate(s, p, tx, ty, now + C.moveCd[p.type]);
    return { ok: true };
  }
  if (target.team === p.team) return { ok: false, error: "味方の駒がいます" };
  if (p.type === "K") return { ok: false, error: "王は攻撃できません" };
  if (p.protectedUntil > now) return { ok: false, error: "出現保護中は攻撃できません" };
  if (target.protectedUntil > now) return { ok: false, error: "相手は出現保護中です" };

  if (target.type === "K") resolveKingHit(s, p, target, now);
  else resolveCombat(s, p, target, now);
  return { ok: true };
}

/** 空きマスへ移動（または勝利して相手マスへ進入）。保護は解除される */
function relocate(s: ArenaState, p: Piece, x: number, y: number, readyAt: number): void {
  s.occupancy.delete(cellKey(p.x, p.y));
  p.x = x;
  p.y = y;
  s.occupancy.set(cellKey(x, y), p.id);
  p.readyAt = readyAt;
  p.protectedUntil = 0;
  emit(s, { op: "move", id: p.id, x, y, readyAt });
}

function stagger(s: ArenaState, p: Piece, until: number): void {
  p.readyAt = Math.max(p.readyAt, until);
  p.protectedUntil = 0;
  emit(s, { op: "move", id: p.id, x: p.x, y: p.y, readyAt: p.readyAt });
}

function resolveCombat(s: ArenaState, a: Piece, d: Piece, now: number): void {
  const aa = a.attr as Attr;
  const da = d.attr as Attr;
  const where = { x: d.x, y: d.y };
  if (beats(aa, da)) {
    killPiece(s, d, now);
    d.owner.stats.deaths += 1;
    a.owner.stats.kills += 1;
    touchPlayer(s, d.owner);
    touchPlayer(s, a.owner);
    addScore(s, a.team, C.points.kill);
    relocate(s, a, where.x, where.y, now + C.winStaggerMs);
    emitEvent(s, now, {
      kind: "combat",
      text: `${teamName(a.team)} ${a.owner.pub} の${typeName(a.type)}が ${d.owner.pub} の${typeName(d.type)}を撃破`,
      team: a.team,
      ...where,
    });
  } else if (beats(da, aa)) {
    killPiece(s, a, now);
    a.owner.stats.deaths += 1;
    d.owner.stats.kills += 1;
    touchPlayer(s, d.owner);
    touchPlayer(s, a.owner);
    addScore(s, d.team, C.points.kill);
    emitEvent(s, now, {
      kind: "combat",
      text: `${teamName(d.team)} ${d.owner.pub} の${typeName(d.type)}が ${a.owner.pub} の${typeName(a.type)}を返り討ち`,
      team: d.team,
      ...where,
    });
  } else {
    stagger(s, a, now + C.tieStaggerMs);
    stagger(s, d, now + C.tieStaggerMs);
    emitEvent(s, now, {
      kind: "combat",
      text: `あいこ（${a.owner.pub} の${typeName(a.type)} と ${d.owner.pub} の${typeName(d.type)}）`,
      ...where,
    });
  }
}

function resolveKingHit(s: ArenaState, a: Piece, king: Piece, now: number): void {
  const attr = a.attr as Attr;
  const q = king.owner;
  const where = { x: king.x, y: king.y };
  killPiece(s, a, now); // 進入した駒は必ず失われる（犠牲）
  a.owner.stats.deaths += 1;
  touchPlayer(s, a.owner);
  if (q.kingHits.includes(attr)) {
    emitEvent(s, now, {
      kind: "kinghit",
      text: `${q.pub} の王は ${a.owner.pub} の攻撃に耐えた（犠牲）`,
      team: a.team,
      ...where,
    });
    return;
  }
  q.kingHits.push(attr);
  a.owner.stats.kingHits += 1;
  addScore(s, a.team, C.points.kingHit);
  touchPlayer(s, q);
  emit(s, { op: "kinghit", player: q.pub, attr, attacker: a.owner.pub });
  emitEvent(s, now, {
    kind: "kinghit",
    text: `${teamName(q.team as TeamId)} ${q.pub} の王に被弾（${q.kingHits.length}/3）`,
    team: a.team,
    ...where,
  });
  if (q.kingHits.length >= 3) {
    a.owner.stats.kingKills += 1;
    addScore(s, a.team, C.points.kingKill);
    q.kingDownUntil = now + C.kingReturnMs;
    removePlayerPieces(s, q);
    emitEvent(s, now, {
      kind: "kingdown",
      text: `${teamName(a.team)} ${a.owner.pub} が ${q.pub} の王を撃破`,
      team: a.team,
      ...where,
    });
  }
}

/** 復活待ち中の駒の属性を 1 回だけ変更する */
export function setAttr(
  s: ArenaState,
  token: string,
  pieceId: string,
  attr: Attr,
  now: number,
): MoveResult {
  const pl = s.players.get(token);
  if (!pl) return { ok: false, error: "参加者ではありません" };
  setInput(s, pl, now);
  if (attr !== "G" && attr !== "C" && attr !== "P") return { ok: false, error: "属性が不正です" };
  const p = s.pieces.get(pieceId);
  if (!p || p.owner !== pl) return { ok: false, error: "自分の駒ではありません" };
  if (p.type === "K") return { ok: false, error: "王に属性はありません" };
  if (p.deadUntil === null) return { ok: false, error: "復活待ちの駒だけ変更できます" };
  if (p.attrChanged) return { ok: false, error: "この復活では変更済みです" };
  p.attr = attr;
  p.attrChanged = true;
  s.journal.attrOps.push({ owner: pl.pub, id: p.id, attr });
  s.journal.touched = true;
  return { ok: true };
}

// ------------------------------------------------------------ 時間進行

function setPhase(s: ArenaState, phase: Phase, endsAt: number | null): void {
  s.phase = phase;
  s.phaseEndsAt = endsAt;
  emit(s, { op: "phase", phase, endsAt, round: s.round });
}

export function seatedCount(s: ArenaState): number {
  let n = 0;
  for (const sl of s.slots) if (sl.owner && sl.owner.status === "active") n += 1;
  return n;
}

function startRound(s: ArenaState, now: number): void {
  s.round += 1;
  s.scores = { A: 0, B: 0 };
  s.journal.touched = true;
  purgeInactive(s);
  const before = new Set(s.pieces.keys());
  s.pieces.clear();
  s.occupancy.clear();
  setPhase(s, "playing", now + C.roundMs);
  for (const pl of s.players.values()) {
    pl.stats = { kills: 0, kingHits: 0, kingKills: 0, deaths: 0 };
    pl.kingHits = [];
    pl.kingDownUntil = null;
    touchPlayer(s, pl);
  }
  for (const pl of s.players.values()) {
    if (pl.slot !== null && pl.status === "active") spawnPieces(s, pl, now, false);
  }
  for (const id of before) if (!s.pieces.has(id)) emit(s, { op: "remove", id });
  emitEvent(s, now, { kind: "round", text: `ラウンド ${s.round} 開始` });
}

export function roundResult(
  scores: Scores,
  players: Array<{ id: string; stats: PlayerStats }>,
): { winner: TeamId | "draw"; mvp: string | null } {
  const winner = scores.A === scores.B ? "draw" : scores.A > scores.B ? "A" : "B";
  let mvp: string | null = null;
  let best = 0;
  for (const p of players) {
    const v = p.stats.kills + p.stats.kingHits * 2 + p.stats.kingKills * 5;
    if (v > best || (v === best && v > 0 && mvp !== null && Number(p.id.slice(1)) < Number(mvp.slice(1)))) {
      best = v;
      mvp = p.id;
    }
  }
  return { winner, mvp };
}

function endRound(s: ArenaState, now: number): void {
  setPhase(s, "result", now + C.intervalMs);
  const r = roundResult(s.scores, [...s.players.values()].map((p) => ({ id: p.pub, stats: p.stats })));
  const text =
    r.winner === "draw"
      ? `ラウンド ${s.round} 終了：引き分け（${s.scores.A}-${s.scores.B}）`
      : `ラウンド ${s.round} 終了：${teamName(r.winner)}の勝ち（青 ${s.scores.A} - 赤 ${s.scores.B}）`;
  emitEvent(s, now, { kind: "round", text });
}

export function tick(s: ArenaState, now: number): void {
  // フェーズ
  if (s.phaseEndsAt !== null && now >= s.phaseEndsAt) {
    if (s.phase === "lobby") {
      if (seatedCount(s) > 0) startRound(s, now);
      else s.phaseEndsAt = null;
    } else if (s.phase === "playing") {
      endRound(s, now);
    } else if (seatedCount(s) > 0) {
      startRound(s, now);
    } else {
      setPhase(s, "lobby", null);
    }
  }

  // 無操作・退出保持
  let freed = false;
  for (const p of s.players.values()) {
    const quiet = now - p.lastInputAt;
    if (p.slot !== null && p.status === "active") {
      if (quiet >= C.awayMs) {
        removePlayerPieces(s, p);
        releaseSlot(s, p, "away");
        freed = true;
        continue;
      }
      const idle = quiet >= C.idleMs;
      if (idle !== p.idle) {
        p.idle = idle;
        touchPlayer(s, p);
      }
    } else if (p.status === "left" && p.slot !== null) {
      if (p.holdUntil !== null && now >= p.holdUntil) {
        releaseSlot(s, p, "left");
        freed = true;
      }
    } else if (p.status === "waiting" && quiet >= C.awayMs) {
      const w = s.waiting.indexOf(p);
      if (w >= 0) s.waiting.splice(w, 1);
      p.status = "away";
      touchPlayer(s, p);
    }
  }
  if (freed || s.waiting.length > 0) promoteWaiting(s, now);

  if (s.phase !== "playing") return;

  // 王復帰
  for (const p of s.players.values()) {
    if (
      p.kingDownUntil !== null &&
      now >= p.kingDownUntil &&
      p.slot !== null &&
      p.status === "active"
    ) {
      p.kingDownUntil = null;
      p.kingHits = [];
      touchPlayer(s, p);
      spawnPieces(s, p, now, true);
      emitEvent(s, now, {
        kind: "kingreturn",
        text: `${p.pub} が新しい王で復帰`,
        team: p.team ?? undefined,
      });
    }
  }

  // 駒の復活（枠内に空きがなければ待機）
  let due: Piece[] | null = null;
  for (const p of s.pieces.values()) {
    if (p.deadUntil !== null && now >= p.deadUntil && p.owner.slot !== null) {
      (due ??= []).push(p);
    }
  }
  if (due) {
    due.sort((a, b) => (a.deadUntil as number) - (b.deadUntil as number));
    for (const p of due) {
      if (!placePiece(s, p)) continue;
      p.deadUntil = null;
      p.readyAt = Math.max(p.readyAt, now + C.respawnStaggerMs);
      emitSpawn(s, p);
    }
  }
}

// ------------------------------------------------------------ 不変条件

/** 整合性の検査。違反の説明を返す（空なら正常）。テストと運用の自己診断用 */
export function checkInvariants(s: ArenaState): string[] {
  const errs: string[] = [];
  const seen = new Map<number, string>();
  for (const p of s.pieces.values()) {
    if (p.deadUntil !== null) {
      if (s.occupancy.get(cellKey(p.x, p.y)) === p.id) errs.push(`dead piece ${p.id} in occupancy`);
      continue;
    }
    const k = cellKey(p.x, p.y);
    if (p.x < 0 || p.x >= W || p.y < 0 || p.y >= H) errs.push(`${p.id} out of board`);
    const other = seen.get(k);
    if (other) errs.push(`cell ${p.x},${p.y} has ${other} and ${p.id}`);
    seen.set(k, p.id);
    if (s.occupancy.get(k) !== p.id) errs.push(`occupancy mismatch for ${p.id}`);
    if (p.owner.team !== p.team) errs.push(`${p.id} team mismatch`);
  }
  for (const [k, id] of s.occupancy) {
    const p = s.pieces.get(id);
    if (!p || p.deadUntil !== null || cellKey(p.x, p.y) !== k) errs.push(`stale occupancy ${k}->${id}`);
  }
  for (const sl of s.slots) {
    if (sl.owner && (sl.owner.team !== sl.team || sl.owner.slot !== sl.index)) {
      errs.push(`slot ${sl.team}${sl.index} owner mismatch`);
    }
  }
  for (const p of s.players.values()) {
    if (p.slot !== null && p.team !== null && slotOf(s, p.team, p.slot).owner !== p) {
      errs.push(`${p.pub} slot not owned`);
    }
    if (p.slot === null) for (const id of p.pieceIds) if (s.pieces.has(id)) errs.push(`${id} without slot`);
  }
  return errs;
}
