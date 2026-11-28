import { formationCell } from "./formation";
import { KING_PERSONA, PERSONA_IDS, personaOf, type PersonaId } from "./persona";
// アリーナの純粋なゲームロジック（v0.2 / 1 人 1 駒・チーム共有の王）。
// I/O を持たず、時計は now、乱数は state.rng で注入する。
// 変更は state.journal に記録され、takeChanges() で 1 patch 分として取り出される。

import { CONFIG as C } from "./config";
import type {
  Attr,
  Op,
  Phase,
  PlayerPublic,
  PlayerStats,
  PlayerStatus,
  PublicEvent,
  PublicPiece,
  RoundResult,
  TeamId,
  TeamKing,
} from "./types";

const W = C.boardW;
const H = C.boardH;
const TEAMS: TeamId[] = ["A", "B"];
const ATTRS: Attr[] = ["G", "C", "P"];

export interface PendingLoadout {
  attr?: Attr;
}

export interface Player {
  /** 認証トークン。本人にしか返さない */
  token: string;
  /** 公開 ID（"p3"） */
  pub: string;
  /** 表示名（未入力なら「名無し」。重複可） */
  name: string;
  num: number;
  /** サーバーが動かす NPC か */
  npc: boolean;
  /** NPC が次に行動を考える時刻 */
  nextActAt: number;
  team: TeamId | null;
  /** チーム内の枠番号 */
  slot: number | null;
  /** 最後に使った枠番号（再参加で優先） */
  lastSlot: number | null;
  status: PlayerStatus;
  online: boolean;
  lastInputAt: number;
  /** 復活待ち中に受け付けた変更。復活時に反映する。null なら未変更 */
  pending: PendingLoadout | null;
  stats: PlayerStats;
  hand?: Attr | null;
  confirmed?: boolean;
  bot?: boolean;
  /** NPC の性格。人間と、性格を保存していない古い bot は undefined */
  persona?: PersonaId;
}

export interface Piece {
  /** "A3" など（チーム + 枠番号） */
  id: string;
  owner: Player;
  team: TeamId;
  attr: Attr;
  x: number;
  y: number;
  readyAt: number;
  boostedUntil?: number;
  deadUntil: number | null;
  protectedUntil: number;
  revealed: boolean;
}

export interface Slot {
  team: TeamId;
  index: number;
  owner: Player | null;
}

export interface KingState {
  x: number;
  y: number;
  hits: Attr[];
  /** 各属性を当てたプレイヤーの公開 ID（旧データでは空） */
  hitBy: Partial<Record<Attr, string>>;
  dead: boolean;
  readyAt?: number;
  boostedUntil?: number;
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
  teamLobby: boolean;
  nextBotAt: number;
  phase: Phase;
  phaseEndsAt: number | null;
  round: number;
  players: Map<string, Player>; // token -> Player
  byPub: Map<string, Player>;
  slots: Slot[];
  waiting: Player[];
  pieces: Map<string, Piece>;
  /** y * W + x -> pieceId / "king:A" / "king:B"。王セルは常に予約されている */
  occupancy: Map<number, string>;
  kings: Record<TeamId, KingState>;
  result: RoundResult | null;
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
      name: string;
      team: TeamId | null;
      slot: number | null;
      resumed: boolean;
      waiting: boolean;
    }
  | { ok: false; error: string };

// ------------------------------------------------------------ 座標

const cellKey = (x: number, y: number): number => y * W + x;
const kingTag = (t: TeamId): string => `king:${t}`;
const isKingTag = (v: string): boolean => v.startsWith("king:");

/** 自陣 3 段（王の行 + 枠の行）。0 番目が最前列（敵側） */
function bandRows(team: TeamId): number[] {
  return team === "A" ? [H - 3, H - 2, H - 1] : [2, 1, 0];
}

/** 自陣の前列からの行番号（0 = 最前列） */
function rowRank(team: TeamId, y: number): number {
  const i = bandRows(team).indexOf(y);
  return i < 0 ? bandRows(team).length : i;
}

/** 盤の中央列からの距離。小さいマスほど先に埋める */
function centerDistance(x: number): number {
  return Math.abs(x - C.kingX);
}

function formationPos(team: TeamId, formationIndex: number): { x: number; y: number } {
  const [x, y] = formationCell(team, formationIndex, W, H, C.kingX);
  return { x, y };
}

/**
 * 枠 index を「前列の中央から外側」の順に割り当てるための並び。
 * 先に入ったプレイヤーほど中央のマスに入る（同距離は左から、決定的）。
 */
function buildSlotOrder(team: TeamId): number[] {
  return Array.from({ length: C.slotsPerTeam }, (_, i) => ({ i, ...formationPos(team, i) }))
    .sort(
      (a, b) =>
        rowRank(team, a.y) - rowRank(team, b.y) ||
        centerDistance(a.x) - centerDistance(b.x) ||
        a.x - b.x,
    )
    .map((c) => c.i);
}

const SLOT_ORDER: Record<TeamId, number[]> = { A: buildSlotOrder("A"), B: buildSlotOrder("B") };

/** 枠 index の定位置。前列の中央から外側へ埋まる */
export function slotCell(team: TeamId, index: number): { x: number; y: number } {
  return formationPos(team, SLOT_ORDER[team][index] ?? index);
}

export function kingCell(team: TeamId): { x: number; y: number } {
  return { x: C.kingX, y: team === "A" ? H - 1 : 0 };
}

const pieceIdOf = (team: TeamId, index: number): string => `${team}${index}`;

function slotOf(s: ArenaState, team: TeamId, index: number): Slot {
  return s.slots[(team === "A" ? 0 : seatsPerTeam(s)) + index];
}

const KING_SLOT = C.slotsPerTeam;
const seatsPerTeam = (s: ArenaState) => C.slotsPerTeam + Number(s.teamLobby);
const isRoyal = (p: Player) => p.slot === KING_SLOT;

function beats(a: Attr, b: Attr): boolean {
  return (a === "G" && b === "C") || (a === "C" && b === "P") || (a === "P" && b === "G");
}

const teamName = (t: TeamId): string => (t === "A" ? "赤" : "白");
const other = (t: TeamId): TeamId => (t === "A" ? "B" : "A");

/** ログに出す名前。COM には性格の 1 文字を添える（例: p12・攻） */
function actorLabel(p: Player): string {
  return p.bot && p.persona ? `${p.pub}・${personaOf(p.persona).label}` : p.pub;
}

/** 個体差の倍率（0.85〜1.15）。同じ性格でも num ごとに攻め/守りへ少し傾く */
function quirk(num: number): number {
  let h = (num * 2654435761) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13;
  return 0.85 + 0.3 * (h / 4294967296);
}
const chebyshev = (ax: number, ay: number, bx: number, by: number): number =>
  Math.max(Math.abs(ax - bx), Math.abs(ay - by));

const NAME_MAX = 12;
export const DEFAULT_NAME = "名無し";

/** 名前の正規化。制御文字を除き、連続空白を 1 つにまとめ、12 文字で切る */
export function normalizeName(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  const cleaned = v
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return [...cleaned].slice(0, NAME_MAX).join("");
}

const isAttr = (v: unknown): v is Attr => v === "G" || v === "C" || v === "P";

function reserveKings(s: ArenaState): void {
  for (const t of TEAMS) {
    const k = s.kings[t];
    s.occupancy.set(cellKey(k.x, k.y), kingTag(t));
  }
}

function newKings(): Record<TeamId, KingState> {
  const mk = (t: TeamId): KingState => ({ ...kingCell(t), hits: [], hitBy: {}, dead: false });
  return { A: mk("A"), B: mk("B") };
}

// ------------------------------------------------------------ 生成・基本

export function createArena(opts?: {
  rng?: () => number;
  teamLobby?: boolean;
  newToken?: () => string;
}): ArenaState {
  const slots: Slot[] = [];
  for (const team of TEAMS) {
    for (let index = 0; index < C.slotsPerTeam + Number(opts?.teamLobby === true); index += 1) {
      slots.push({ team, index, owner: null });
    }
  }
  let tokenSeq = 0;
  const s: ArenaState = {
    id: "arena-1",
    teamLobby: opts?.teamLobby === true,
    nextBotAt: 0,
    phase: "lobby",
    phaseEndsAt: null,
    round: 0,
    players: new Map(),
    byPub: new Map(),
    slots,
    waiting: [],
    pieces: new Map(),
    occupancy: new Map(),
    kings: newKings(),
    result: null,
    events: [],
    eventSeq: 0,
    nextNum: 1,
    rng: opts?.rng ?? Math.random,
    newToken: opts?.newToken ?? (() => `t${(tokenSeq += 1)}`),
    journal: newJournal(),
  };
  reserveKings(s);
  return s;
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

/** 駒がいるマスの駒（王セル・空きは null） */
export function pieceAt(s: ArenaState, x: number, y: number): Piece | null {
  const id = s.occupancy.get(cellKey(x, y));
  return id === undefined ? null : (s.pieces.get(id) ?? null);
}

/** そのマスが王セルなら王のチーム */
export function kingAt(s: ArenaState, x: number, y: number): TeamId | null {
  const id = s.occupancy.get(cellKey(x, y));
  return id === "king:A" ? "A" : id === "king:B" ? "B" : null;
}

/** プレイヤーの駒（枠がなければ null） */
export function pieceOf(s: ArenaState, p: Player): Piece | null {
  if (p.team === null || p.slot === null) return null;
  return s.pieces.get(pieceIdOf(p.team, p.slot)) ?? null;
}

// ------------------------------------------------------------ 公開形

export function toPublicPiece(p: Piece, _viewer: Player | null = null): PublicPiece {

  return {
    id: p.id,
    owner: p.owner.pub,
    team: p.team,
    x: p.x,
    y: p.y,
    dead: p.deadUntil !== null,
    readyAt: p.readyAt,
    deadUntil: p.deadUntil,
    protectedUntil: p.protectedUntil,
    revealed: p.revealed,
    attr: p.attr,
    boostedUntil: p.boostedUntil ?? 0,
  };
}

export function toPublicPlayer(p: Player): PlayerPublic {
  return {
    id: p.pub,
    name: p.name,
    team: p.team,
    slot: p.slot,
    status: p.status,
    online: p.online,
    npc: p.npc,
    stats: { ...p.stats },
    ...(p.hand !== undefined && { handReady: p.hand !== null, royal: isRoyal(p), confirmed: p.confirmed === true || p.bot === true, bot: p.bot === true }),
  };
}

export function toPublicKings(s: ArenaState): Record<TeamId, TeamKing> {
  const mk = (t: TeamId): TeamKing => ({ team: t, ...pos(s.kings[t]), hits: [...s.kings[t].hits], dead: s.kings[t].dead, ...(s.teamLobby && { readyAt: s.kings[t].readyAt ?? 0, boostedUntil: s.kings[t].boostedUntil ?? 0 }) });
  return { A: mk("A"), B: mk("B") };
}

function pos(k: KingState): { x: number; y: number } {
  return { x: k.x, y: k.y };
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

/** 駒の現在状態を丸ごと配る（復活・ラウンド開始・属性公開）。所有者には属性 op も付ける */
function emitSpawn(s: ArenaState, p: Piece, withAttr: boolean): void {
  emit(s, { op: "spawn", piece: toPublicPiece(p) });
  if (withAttr) s.journal.attrOps.push({ owner: p.owner.pub, id: p.id, attr: p.attr });
}

/** 戦闘・王被弾で属性を公開する。以後は全員に見える */
function reveal(s: ArenaState, p: Piece): void {
  if (p.revealed) return;
  p.revealed = true;
  emitSpawn(s, p, false);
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

/** 撃破・犠牲。occupancy から外し、復活待ちにする。復活待ちの間は属性を何度でも変更できる */
function killPiece(s: ArenaState, p: Piece, now: number): void {
  if (s.occupancy.get(cellKey(p.x, p.y)) === p.id) s.occupancy.delete(cellKey(p.x, p.y));
  p.deadUntil = now + C.respawnMs;
  p.boostedUntil = 0;
  p.owner.pending = null;
  emit(s, { op: "dead", id: p.id, until: p.deadUntil });
}

/** 自枠、埋まっていれば自陣 3 段の最寄りの空きマスに置く。置けなければ false */
function placePiece(s: ArenaState, p: Piece, respawn = false): boolean {
  if (respawn) {
    // 復活位置は盤の中央列に近い空きマスから順に埋める（同距離は前列 → 左、決定的）
    const cells: Array<{ x: number; y: number }> = [];
    for (const y of bandRows(p.team)) {
      for (let x = 0; x < W; x += 1) {
        if (!s.occupancy.has(cellKey(x, y))) cells.push({ x, y });
      }
    }
    cells.sort(
      (a, b) =>
        centerDistance(a.x) - centerDistance(b.x) ||
        rowRank(p.team, a.y) - rowRank(p.team, b.y) ||
        a.x - b.x,
    );
    const cell = cells[0];
    if (!cell) return false;
    p.x = cell.x;
    p.y = cell.y;
    s.occupancy.set(cellKey(p.x, p.y), p.id);
    return true;
  }
  const pl = p.owner;
  if (pl.slot === null) return false;
  const home = slotCell(p.team, pl.slot);
  if (!s.occupancy.has(cellKey(home.x, home.y))) {
    p.x = home.x;
    p.y = home.y;
    s.occupancy.set(cellKey(home.x, home.y), p.id);
    return true;
  }
  let best: { x: number; y: number } | null = null;
  let bestD = Infinity;
  for (const y of bandRows(p.team)) {
    for (let x = 0; x < W; x += 1) {
      if (s.occupancy.has(cellKey(x, y))) continue;
      const d = (x - home.x) ** 2 + (y - home.y) ** 2;
      // 同距離は x の小さい方、次いで y の小さい方（決定的）
      if (d < bestD || (d === bestD && best !== null && (x < best.x || (x === best.x && y < best.y)))) {
        best = { x, y };
        bestD = d;
      }
    }
  }
  if (!best) return false;
  p.x = best.x;
  p.y = best.y;
  s.occupancy.set(cellKey(best.x, best.y), p.id);
  return true;
}

/** プレイヤーの駒を出す。置けなければ空くまで復活待ち（deadUntil = now） */
function spawnPiece(
  s: ArenaState,
  pl: Player,
  attr: Attr,
  now: number,
  protectMs = 0,
): Piece {
  const team = pl.team as TeamId;
  const slot = pl.slot as number;
  const home = slotCell(team, slot);
  const p: Piece = {
    id: pieceIdOf(team, slot),
    owner: pl,
    team,
    attr,
    x: home.x,
    y: home.y,
    readyAt: 0,
    deadUntil: null,
    protectedUntil: protectMs > 0 ? now + protectMs : 0,
    revealed: false,
  };
  s.pieces.set(p.id, p);
  if (!placePiece(s, p)) p.deadUntil = now;
  emitSpawn(s, p, true);
  return p;
}

function shuffle<T>(s: ArenaState, a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(s.rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 途中参加の属性。チーム内で最も少ない属性（同数は乱数）を選び、配分を均等に保つ */
function pickAttrFor(s: ArenaState, team: TeamId): Attr {
  const cnt: Record<Attr, number> = { G: 0, C: 0, P: 0 };
  for (const p of s.pieces.values()) if (p.team === team) cnt[p.attr] += 1;
  const min = Math.min(cnt.G, cnt.C, cnt.P);
  const tied = ATTRS.filter((a) => cnt[a] === min);
  return tied[Math.floor(s.rng() * tied.length)];
}

// ------------------------------------------------------------ 参加・枠

function teamCounts(s: ArenaState): Record<TeamId, number> {
  const c: Record<TeamId, number> = { A: 0, B: 0 };
  for (const sl of s.slots) if (sl.owner) c[sl.team] += 1;
  return c;
}

/** どちらかのチームに空き枠があるか（観戦待ちの繰り上がり判定用） */
function hasOpenSlot(s: ArenaState): boolean {
  const c = teamCounts(s);
  return c.A < seatsPerTeam(s) || c.B < seatsPerTeam(s);
}

function freeSlotIndex(s: ArenaState, team: TeamId, prefer: number | null): number | null {
  // 王枠は NPC 専用。人間には王枠を渡さない（再参加の優先枠でも同じ）
  if (prefer !== null && prefer !== KING_SLOT && prefer < seatsPerTeam(s) && !slotOf(s, team, prefer).owner) {
    return prefer;
  }
  for (let i = 0; i < seatsPerTeam(s); i += 1) {
    if (i === KING_SLOT) continue;
    if (!slotOf(s, team, i).owner) return i;
  }
  return null;
}

/** 人数の少ない（かつ空きのある）チーム。同数は乱数。どちらも満員なら null */
function chooseTeam(s: ArenaState): TeamId | null {
  const c = teamCounts(s);
  const open = TEAMS.filter((t) => c[t] < seatsPerTeam(s));
  if (open.length === 0) return null;
  if (open.length === 1) return open[0];
  if (c.A !== c.B) return c.A < c.B ? "A" : "B";
  return s.rng() < 0.5 ? "A" : "B";
}

function setInput(s: ArenaState, p: Player, now: number): void {
  p.lastInputAt = now;
  if (!p.online) {
    p.online = true;
    touchPlayer(s, p);
  }
}

function humanCount(s: ArenaState, team: TeamId): number {
  let n = 0;
  for (const sl of s.slots) {
    if (sl.team === team && sl.owner && !sl.owner.bot && !sl.owner.npc) n += 1;
  }
  return n;
}

/** 枠を確保して着席する。確保できなければ観戦待ち列へ */
function seat(s: ArenaState, p: Player, now: number): boolean {
  // 開始カウントダウン中でも、COM がいれば交代して試合に間に合うようにする
  if (s.teamLobby && s.phase === "lobby" && s.phaseEndsAt !== null) {
    if (handOverBot(s, p, now)) return true;
    p.status = "waiting";
    if (!s.waiting.includes(p)) s.waiting.push(p);
    touchPlayer(s, p);
    return false;
  }
  // 元のチームに空きがあればそこへ、なければ人数の少ない側へ
  let team: TeamId | null = p.team;
  let idx = team === null ? null : freeSlotIndex(s, team, p.lastSlot);
  if (idx === null) {
    team = chooseTeam(s);
    idx = team === null ? null : freeSlotIndex(s, team, p.lastSlot);
  }
  if (team === null || idx === null) {
    // 満員でも、試合中ならボット 1 体と入れ替わる
    if (s.teamLobby && s.phase !== "lobby" && handOverBot(s, p, now)) return true;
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
  p.pending = null;
  const w = s.waiting.indexOf(p);
  if (w >= 0) s.waiting.splice(w, 1);
  touchPlayer(s, p);
  // result 中の参加は次ラウンドから（startRound で駒が出る）
  // playing 中の途中参加は、スポーンキャンプ対策として復活と同じ出現保護を付ける
  if (s.phase !== "result") {
    if (s.teamLobby) {
      if (s.phase === "playing" && !isRoyal(p)) {
        spawnPiece(s, p, (p.hand ?? pickAttrFor(s, team)) as Attr, now, C.spawnProtectMs);
      }
    } else {
      spawnPiece(s, p, pickAttrFor(s, team), now, s.phase === "playing" ? C.spawnProtectMs : 0);
    }
  }
  scheduleLobby(s, now);
  return true;
}

function scheduleLobby(s: ArenaState, now: number): void {
  if (!s.teamLobby && s.phase === "lobby" && s.phaseEndsAt === null) {
    s.phaseEndsAt = now + C.lobbyDelayMs;
    emit(s, { op: "phase", phase: s.phase, endsAt: s.phaseEndsAt, round: s.round, result: s.result });
  }
}

/** 駒を撤収して枠を解放する（player と stats は保持） */
function releaseSlot(s: ArenaState, p: Player, status: PlayerStatus): void {
  const piece = pieceOf(s, p);
  if (piece) removePiece(s, piece);
  if (p.team !== null && p.slot !== null) {
    slotOf(s, p.team, p.slot).owner = null;
    p.lastSlot = p.slot;
  }
  p.slot = null;
  p.pending = null;
  p.status = status;
  touchPlayer(s, p);
}

function promoteWaiting(s: ArenaState, now: number): void {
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

function emptyStats(): PlayerStats {
  return { kills: 0, kingHits: 0, kingKills: 0, deaths: 0, sacrifices: 0 };
}

/** 新規参加・再参加。再参加では枠・チームを引き継ぐ */
export function join(
  s: ArenaState,
  token: string | undefined,
  now: number,
  name?: unknown,
): JoinResult {
  const known = token ? s.players.get(token) : undefined;
  if (known) {
    const p = known;
    setInput(s, p, now);
    if (p.slot === null && p.status !== "waiting") seat(s, p, now);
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
    name: normalizeName(name, DEFAULT_NAME),
    num,
    npc: false,
    nextActAt: 0,
    team: null,
    slot: null,
    lastSlot: null,
    status: "waiting",
    online: true,
    lastInputAt: now,
    pending: null,
    stats: emptyStats(),
    ...(s.teamLobby && { hand: null }),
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
    name: p.name,
    team: p.team,
    slot: p.slot,
    resumed,
    waiting: p.status === "waiting",
  };
}

/** チームを指定して NPC を着席させる。空き枠がなければ null */
export function addNpc(
  s: ArenaState,
  team: TeamId,
  now: number,
): Player | null {
  if (teamCounts(s)[team] >= C.slotsPerTeam) return null;
  if (s.players.size >= C.maxTracked) {
    purgeInactive(s);
    if (s.players.size >= C.maxTracked) return null;
  }
  const num = s.nextNum;
  s.nextNum += 1;
  const p: Player = {
    token: `npc:${num}`,
    pub: `n${num}`,
    name: `NPC${num}`,
    num,
    npc: true,
    nextActAt: 0,
    team,
    slot: null,
    lastSlot: null,
    status: "waiting",
    online: true,
    lastInputAt: now,
    pending: null,
    stats: emptyStats(),
  };
  s.players.set(p.token, p);
  s.byPub.set(p.pub, p);
  if (!seat(s, p, now)) {
    const w = s.waiting.indexOf(p);
    if (w >= 0) s.waiting.splice(w, 1);
    s.players.delete(p.token);
    s.byPub.delete(p.pub);
    s.journal.dirty.delete(p);
    return null;
  }
  return p;
}

/** NPC を即時に撤収し、追跡からも外す（人間の退出と違い、記録は残さない） */
export function removeNpc(s: ArenaState, p: Player, now: number): boolean {
  if (!p.npc) return false;
  releaseSlot(s, p, "left");
  s.players.delete(p.token);
  s.byPub.delete(p.pub);
  s.journal.dirty.delete(p);
  s.journal.gone.push(p.pub);
  s.journal.touched = true;
  promoteWaiting(s, now);
  return true;
}

/** 明示退出。駒を即時に撤収して枠を解放する。stats は保持 */
export function leave(s: ArenaState, token: string, now: number): boolean {
  const p = s.players.get(token);
  if (!p) return false;
  if (p.slot !== null) {
    releaseSlot(s, p, "left");
    p.online = false;
    promoteWaiting(s, now);
  } else if (p.status === "waiting") {
    const w = s.waiting.indexOf(p);
    if (w >= 0) s.waiting.splice(w, 1);
    p.status = "left";
    p.online = false;
    touchPlayer(s, p);
  }
  return true;
}

/**
 * リザルト画面の待ち時間を飛ばして次へ進む。参加者なら誰でも要求できる。
 * 実際の遷移は次の tick が行う（phaseEndsAt を now にするだけ）。
 */
export function nextGame(s: ArenaState, token: string | undefined, now: number): boolean {
  if (s.phase !== "result") return false;
  const p = token ? s.players.get(token) : undefined;
  if (!p || p.slot === null) return false;
  setInput(s, p, now);
  s.phaseEndsAt = now;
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

// ------------------------------------------------------------ 移動・戦闘

export function move(
  s: ArenaState,
  token: string,
  tx: number,
  ty: number,
  now: number,
): MoveResult {
  const pl = s.players.get(token);
  if (!pl) return { ok: false, error: "参加者ではありません" };
  setInput(s, pl, now);
  if (s.phase !== "playing") return { ok: false, error: "試合中ではありません" };
  if (!Number.isInteger(tx) || !Number.isInteger(ty) || tx < 0 || tx >= W || ty < 0 || ty >= H) {
    return { ok: false, error: "盤の外です" };
  }
  if (s.teamLobby && pl.team && isRoyal(pl)) return moveKing(s, pl.team, tx, ty, now);
  const p = pieceOf(s, pl);
  if (!p) return { ok: false, error: "参加していません" };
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
  if (dist > C.range) return { ok: false, error: "届きません" };
  for (let i = 1; i < dist; i += 1) {
    // 王セルも予約として遮蔽になる
    if (s.occupancy.has(cellKey(p.x + Math.sign(dx) * i, p.y + Math.sign(dy) * i))) {
      return { ok: false, error: "間に駒があります" };
    }
  }

  return step(s, p, tx, ty, now);
}

/** 検証済みの 1 マス移動・戦闘。move と向き指定の自動前進の両方から使う */
function step(s: ArenaState, p: Piece, tx: number, ty: number, now: number): MoveResult {
  const occ = s.occupancy.get(cellKey(tx, ty));
  if (occ === undefined) {
    relocate(s, p, tx, ty, actionReadyAt(p, now));
    return { ok: true };
  }
  if (isKingTag(occ)) {
    const kt: TeamId = occ === "king:A" ? "A" : "B";
    if (kt === p.team) {
      if (s.teamLobby) feedKing(s, kt, p, now);
      else stagger(s, p, actionReadyAt(p, now));
      return { ok: true };
    }
    if (p.protectedUntil > now) return { ok: false, error: "出現保護中は攻撃できません" };
    resolveKingHit(s, p, kt, now);
    return { ok: true };
  }
  const target = s.pieces.get(occ) as Piece;
  if (target.team === p.team) {
    if (p.protectedUntil > now || target.protectedUntil > now) {
      return { ok: false, error: "出現保護中は共食いできません" };
    }
    // 共食いも敵との戦闘と同じじゃんけんで判定する
    if (beats(p.attr, target.attr)) {
      killPiece(s, target, now);
      target.owner.stats.deaths += 1;
      touchPlayer(s, target.owner);
      p.boostedUntil = now + 10_000;
      relocate(s, p, tx, ty, actionReadyAt(p, now));
      emitSpawn(s, p, false);
      emitEvent(s, now, { kind: "combat", effect: "boost", text: `${actorLabel(p.owner)} が共食いで10秒間加速`, x: tx, y: ty });
    } else if (beats(target.attr, p.attr)) {
      killPiece(s, p, now);
      p.owner.stats.deaths += 1;
      touchPlayer(s, p.owner);
      emitEvent(s, now, {
        kind: "combat",
        text: `${actorLabel(p.owner)} が共食いに失敗（${actorLabel(target.owner)} に返り討ち）`,
        team: p.team,
        x: tx,
        y: ty,
      });
    } else {
      stagger(s, p, now + C.tieStaggerMs);
      stagger(s, target, now + C.tieStaggerMs);
      emitEvent(s, now, {
        kind: "combat",
        effect: "tie",
        text: `共食いであいこ・両者5秒フリーズ（${actorLabel(p.owner)} と ${actorLabel(target.owner)}）`,
        x: tx,
        y: ty,
      });
    }
    reveal(s, p);
    reveal(s, target);
    return { ok: true };
  }
  if (p.protectedUntil > now) return { ok: false, error: "出現保護中は攻撃できません" };
  if (target.protectedUntil > now) return { ok: false, error: "相手は出現保護中です" };
  resolveCombat(s, p, target, now);
  return { ok: true };
}

/** 空きマスへ移動（または勝利して相手マスへ進入）。保護は解除される */
function publishKing(s: ArenaState, team: TeamId): void {
  emit(s, { op: "king", king: toPublicKings(s)[team] });
}

function feedKing(s: ArenaState, team: TeamId, piece: Piece, now: number): void {
  killPiece(s, piece, now);
  piece.owner.stats.deaths += 1;
  touchPlayer(s, piece.owner);
  const king = s.kings[team];
  king.boostedUntil = now + 10_000;
  king.readyAt = Math.min(king.readyAt ?? 0, now + 1_500);
  publishKing(s, team);
  emitEvent(s, now, { kind: "combat", effect: "boost", text: `${teamName(team)}の王様が味方を食べて加速`, x: piece.x, y: piece.y });
}

function moveKing(s: ArenaState, team: TeamId, x: number, y: number, now: number): MoveResult {
  const king = s.kings[team];
  if ((king.readyAt ?? 0) > now) return { ok: false, error: "クールダウン中です" };
  if (Math.max(Math.abs(x - king.x), Math.abs(y - king.y)) !== 1) {
    return { ok: false, error: "王様は隣のマスに移動できます" };
  }
  const target = pieceAt(s, x, y);
  if (kingAt(s, x, y) || (target && target.team !== team)) {
    return { ok: false, error: "王様は敵を攻撃できません" };
  }
  if (target) feedKing(s, team, target, now);
  s.occupancy.delete(cellKey(king.x, king.y));
  king.x = x;
  king.y = y;
  king.readyAt = now + ((king.boostedUntil ?? 0) > now + 1_500 ? 1_500 : 3_000);
  s.occupancy.set(cellKey(x, y), kingTag(team));
  publishKing(s, team);
  return { ok: true };
}

function actionReadyAt(p: Piece, now: number): number {
  return now + (now + 1_500 < (p.boostedUntil ?? 0) ? 1_500 : C.moveCd);
}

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
  const where = { x: d.x, y: d.y };
  if (beats(a.attr, d.attr)) {
    killPiece(s, d, now);
    d.owner.stats.deaths += 1;
    a.owner.stats.kills += 1;
    touchPlayer(s, d.owner);
    touchPlayer(s, a.owner);
    relocate(s, a, where.x, where.y, actionReadyAt(a, now));
    emitEvent(s, now, {
      kind: "combat",
      text: `${teamName(a.team)} ${actorLabel(a.owner)} が ${actorLabel(d.owner)} を撃破`,
      team: a.team,
      ...where,
    });
  } else if (beats(d.attr, a.attr)) {
    killPiece(s, a, now);
    a.owner.stats.deaths += 1;
    d.owner.stats.kills += 1;
    touchPlayer(s, d.owner);
    touchPlayer(s, a.owner);
    emitEvent(s, now, {
      kind: "combat",
      text: `${teamName(d.team)} ${actorLabel(d.owner)} が ${actorLabel(a.owner)} を返り討ち`,
      team: d.team,
      ...where,
    });
  } else {
    stagger(s, a, now + C.tieStaggerMs);
    stagger(s, d, now + C.tieStaggerMs);
    emitEvent(s, now, {
      kind: "combat",
      effect: "tie",
      text: `あいこ・両者5秒フリーズ（${actorLabel(a.owner)} と ${actorLabel(d.owner)}）`,
      ...where,
    });
  }
  // 戦闘した両者の属性は以後公開
  reveal(s, a);
  reveal(s, d);
}

/** 敵駒 a が kt チームの王マスへ進入。a は必ず失われる（犠牲） */
function resolveKingHit(s: ArenaState, a: Piece, kt: TeamId, now: number): void {
  const king = s.kings[kt];
  const attr = a.attr;
  const where = { x: king.x, y: king.y };
  killPiece(s, a, now);
  a.owner.stats.sacrifices += 1;
  touchPlayer(s, a.owner);
  reveal(s, a);
  if (king.hits.includes(attr)) {
    emitEvent(s, now, {
      kind: "kinghit",
      text: `${teamName(kt)}の王は ${actorLabel(a.owner)} の攻撃に耐えた（犠牲）`,
      team: a.team,
      ...where,
    });
    return;
  }
  king.hits.push(attr);
  king.hitBy[attr] = a.owner.pub;
  a.owner.stats.kingHits += 1;
  emit(s, { op: "kinghit", team: kt, attr, by: a.owner.pub, hits: [...king.hits] });
  emitEvent(s, now, {
    kind: "kinghit",
    text: `${teamName(kt)}の王に被弾（${king.hits.length}/3）`,
    team: a.team,
    ...where,
  });
  if (king.hits.length >= ATTRS.length) {
    king.dead = true;
    a.owner.stats.kingKills += 1;
    emit(s, { op: "kingdown", team: kt, by: a.owner.pub });
    emitEvent(s, now, {
      kind: "kingdown",
      text: `${teamName(a.team)} ${actorLabel(a.owner)} が${teamName(kt)}の王を撃破`,
      team: a.team,
      ...where,
    });
    endRound(s, now, "kingdown", a.team);
  }
}

/** 復活待ち中の属性を指定する。復活時に反映される。復活待ちの間は何度でも変更できる */
export function setLoadout(
  s: ArenaState,
  token: string,
  attr: unknown,
  now: number,
): MoveResult {
  const pl = s.players.get(token);
  if (!pl) return { ok: false, error: "参加者ではありません" };
  setInput(s, pl, now);
  if (attr === undefined) return { ok: false, error: "変更内容がありません" };
  if (!isAttr(attr)) return { ok: false, error: "属性が不正です" };
  const p = pieceOf(s, pl);
  if (!p) return { ok: false, error: "参加していません" };
  if (p.deadUntil === null) return { ok: false, error: "復活待ちの間だけ変更できます" };
  pl.pending = { attr };
  return { ok: true };
}

// ------------------------------------------------------------ 時間進行

function setPhase(s: ArenaState, phase: Phase, endsAt: number | null): void {
  s.phase = phase;
  s.phaseEndsAt = endsAt;
  emit(s, { op: "phase", phase, endsAt, round: s.round, result: s.result });
}

export function seatedCount(s: ArenaState): number {
  let n = 0;
  for (const sl of s.slots) if (sl.owner) n += 1;
  return n;
}

/** 着席中の各チームに属性を均等（15 人なら 5/5/5）に再抽選して返す。key = 駒 ID */
function drawAttrs(s: ArenaState): Map<string, Attr> {
  const out = new Map<string, Attr>();
  for (const team of TEAMS) {
    const seated = s.slots.filter((sl) => sl.team === team && sl.owner).map((sl) => sl.index);
    const offset = Math.floor(s.rng() * ATTRS.length);
    const list = seated.map((_, i) => ATTRS[(offset + i) % ATTRS.length]);
    shuffle(s, list);
    seated.forEach((idx, i) => out.set(pieceIdOf(team, idx), list[i]));
  }
  return out;
}

function startRound(s: ArenaState, now: number): void {
  s.round += 1;
  s.result = null;
  s.journal.touched = true;
  for (const p of [...s.pieces.values()]) removePiece(s, p);
  s.occupancy.clear();
  s.kings = newKings();
  reserveKings(s);
  for (const pl of s.players.values()) {
    pl.stats = emptyStats();
    // 属性はこのあと再抽選される
    pl.pending = null;
    touchPlayer(s, pl);
  }
  const attrs = drawAttrs(s);
  // 王が落ちるまでラウンドを続ける（制限時間なし）
  setPhase(s, "playing", null);
  if (s.teamLobby) {
    s.nextBotAt = now + 1_500;
    // 開始直後に全 COM が一斉に動かないよう、初回の行動時刻をばらけさせる
    for (const pl of s.players.values()) {
      if (pl.bot) pl.nextActAt = s.nextBotAt + botDelay(s, pl);
    }
    for (const team of TEAMS) publishKing(s, team);
  }
  for (const sl of s.slots) {
    if (!sl.owner || isRoyal(sl.owner)) continue;
    spawnPiece(s, sl.owner, (sl.owner.hand ?? attrs.get(pieceIdOf(sl.team, sl.index))) as Attr, now);
  }
  emitEvent(s, now, { kind: "round", text: `ラウンド ${s.round} 開始` });
}

/**
 * 勝敗判定。王死があれば攻撃側（死んだ王の相手）の勝ち。
 * 王死がなければ引き分け（人間が全員いなくなった場合など）。
 */
export function judge(s: ArenaState): RoundResult["winner"] {
  for (const t of TEAMS) if (s.kings[t].dead) return other(t);
  return "draw";
}

function attackersOf(s: ArenaState, loser: TeamId): RoundResult["attackers"] {
  const king = s.kings[loser];
  return ATTRS.flatMap((attr) => {
    const by = king.hitBy[attr];
    return by ? [{ attr, by }] : [];
  });
}

function endRound(
  s: ArenaState,
  now: number,
  reason: RoundResult["reason"],
  kingWinner?: TeamId,
): void {
  const winner = kingWinner ?? judge(s);
  s.result = {
    winner,
    reason,
    attackers: winner === "draw" ? [] : attackersOf(s, other(winner)),
  };
  setPhase(s, "result", now + C.intervalMs);
  const text =
    reason === "noPlayers"
      ? `ラウンド ${s.round} 終了：プレイヤーがいなくなったため終了`
      : winner === "draw"
        ? `ラウンド ${s.round} 終了：引き分け`
        : `ラウンド ${s.round} 終了：${teamName(winner)}の勝ち`;
  emitEvent(s, now, { kind: "round", text });
}

export function tick(s: ArenaState, now: number): void {
  // 王は NPC 専用。ロビー中も常に王が座っている状態にする
  ensureKingBots(s, now);

  // フェーズ
  if (s.phaseEndsAt !== null && now >= s.phaseEndsAt) {
    if (s.phase === "lobby") {
      if (s.teamLobby) {
        // 5 秒のカウントダウン中に押さなかった人は観戦へ。押した人だけで始める
        dropUnconfirmed(s);
        if (s.slots.some(({ owner }) => owner && !owner.bot)) {
          fillBots(s, now);
          startRound(s, now);
        } else {
          for (const p of [...s.players.values()]) if (p.bot) removeBot(s, p);
          setPhase(s, "lobby", null);
        }
      } else if (seatedCount(s) > 0) startRound(s, now);
      else s.phaseEndsAt = null;
    } else if (s.phase === "playing") {
      endRound(s, now, "timeout");
    } else if (s.teamLobby) {
      for (const p of [...s.players.values()]) {
        if (p.bot) removeBot(s, p);
        else if (p.slot !== null) {
          p.hand = null;
          p.confirmed = false;
          touchPlayer(s, p);
        }
      }
      s.result = null;
      setPhase(s, "lobby", null);
    } else if (seatedCount(s) > 0) {
      startRound(s, now);
    } else {
      s.result = null;
      setPhase(s, "lobby", null);
    }
  }

  // 無操作：30 秒で online=false（駒は残る）、60 秒で駒を撤収して観戦にする
  // （枠は解放され、空きは COM が埋める）。NPC はサーバーが動かすので AFK 扱いにしない
  for (const p of s.players.values()) {
    if (p.npc || p.bot) continue;
    const quiet = now - p.lastInputAt;
    if (p.slot !== null) {
      if (quiet >= C.awayMs) {
        releaseSlot(s, p, "away");
        p.online = false;
      } else if (quiet >= C.idleMs && p.online) {
        p.online = false;
        touchPlayer(s, p);
      }
    } else if (p.status === "waiting" && quiet >= C.awayMs) {
      const w = s.waiting.indexOf(p);
      if (w >= 0) s.waiting.splice(w, 1);
      p.status = "away";
      p.online = false;
      touchPlayer(s, p);
    }
  }
  // 満員で空きが無いときは毎 tick 座り直しを試みない（無変化の patch を出さない）
  // 試合中は、空きができたらボットで埋める前に観戦待ちの人間を繰り上げる
  if (
    (!s.teamLobby || s.phase !== "lobby" || s.phaseEndsAt === null) &&
    s.waiting.length > 0 &&
    hasOpenSlot(s)
  ) {
    promoteWaiting(s, now);
  }

  prepareRound(s, now);
  if (s.phase !== "playing") return;

  if (s.teamLobby && now >= s.nextBotAt) {
    s.nextBotAt = now + 350;
    if (!s.slots.some(({ owner }) => owner && !owner.bot)) {
      endRound(s, now, "noPlayers");
      return;
    }
    fillBots(s, now);
    actBots(s, now);
  }

  // 復活（自陣の空きから中央列優先で選択）
  let due: Piece[] | null = null;
  for (const p of s.pieces.values()) {
    if (p.deadUntil !== null && now >= p.deadUntil && p.owner.slot !== null) {
      (due ??= []).push(p);
    }
  }
  if (due) {
    due.sort((a, b) => (a.deadUntil as number) - (b.deadUntil as number) || a.owner.num - b.owner.num);
    for (const p of due) {
      if (!placePiece(s, p, true)) continue;
      const pl = p.owner;
      // 属性を変えたときだけ未公開に戻る。変えなければ公開状態を維持
      if (pl.pending?.attr && pl.pending.attr !== p.attr) {
        p.attr = pl.pending.attr;
        p.revealed = false;
      }
      pl.pending = null;
      p.deadUntil = null;
      p.readyAt = now;
      p.protectedUntil = now + C.spawnProtectMs;
      emitSpawn(s, p, true);
    }
  }

}

// ------------------------------------------------------------ 不変条件

/** 整合性の検査。違反の説明を返す（空なら正常）。テストと運用の自己診断用 */
export function checkInvariants(s: ArenaState): string[] {
  const errs: string[] = [];
  const seen = new Map<number, string>();
  for (const t of TEAMS) {
    const k = s.kings[t];
    if (s.occupancy.get(cellKey(k.x, k.y)) !== kingTag(t)) errs.push(`king ${t} cell not reserved`);
  }
  for (const p of s.pieces.values()) {
    if (p.deadUntil !== null) {
      if (s.occupancy.get(cellKey(p.x, p.y)) === p.id) errs.push(`dead piece ${p.id} in occupancy`);
      continue;
    }
    const k = cellKey(p.x, p.y);
    if (p.x < 0 || p.x >= W || p.y < 0 || p.y >= H) errs.push(`${p.id} out of board`);
    const dup = seen.get(k);
    if (dup) errs.push(`cell ${p.x},${p.y} has ${dup} and ${p.id}`);
    seen.set(k, p.id);
    if (s.occupancy.get(k) !== p.id) errs.push(`occupancy mismatch for ${p.id}`);
    if (p.owner.team !== p.team) errs.push(`${p.id} team mismatch`);
  }
  for (const [k, id] of s.occupancy) {
    if (isKingTag(id)) continue;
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
    if (p.slot === null && p.team !== null) {
      for (let i = 0; i < C.slotsPerTeam; i += 1) {
        const pc = s.pieces.get(pieceIdOf(p.team, i));
        if (pc && pc.owner === p) errs.push(`${pc.id} without slot`);
      }
    }
  }
  return errs;
}


export function chooseHand(s: ArenaState, token: string, hand: unknown, now: number): boolean {
  const player = s.players.get(token);
  // カウントダウン中も受け付ける。押した人だけが試合に出る
  if (!s.teamLobby || s.phase !== "lobby" || !player ||
      player.slot === null || player.bot) return false;
  if (!isRoyal(player)) {
    if (!isAttr(hand)) return false;
    player.hand = hand;
  } else if (hand !== null) return false;
  player.confirmed = true;
  setInput(s, player, now);
  touchPlayer(s, player);
  prepareRound(s, now);
  return true;
}

function prepareRound(s: ArenaState, now: number): void {
  if (!s.teamLobby || s.phase !== "lobby" || s.phaseEndsAt !== null) return;
  // 離席・切断中の人間は待たない。いま繋がっている人間の半数以上が「開始する」を
  // 押した時点でカウントダウンへ進む（残りはカウントダウン中にも受け付ける）
  const humans = s.slots.flatMap(({ owner }) => owner && !owner.bot && owner.online ? [owner] : []);
  if (!humans.length) return;
  const ready = humans.filter((p) => p.confirmed).length;
  if (ready * 2 < humans.length) return;
  fillBots(s, now);
  setPhase(s, "lobby", now + C.startCountdownMs);
}

/** カウントダウン中に準備しなかった人間を観戦へ。席は空けて COM に埋めさせる */
function dropUnconfirmed(s: ArenaState): void {
  for (const sl of s.slots) {
    const p = sl.owner;
    if (!p || p.bot || p.confirmed) continue;
    releaseSlot(s, p, "away");
    p.online = false;
    p.hand = null; // 途中復帰で前のラウンドの手を引き継がない
  }
}


function removeBot(s: ArenaState, bot: Player): void {
  releaseSlot(s, bot, "left");
  s.players.delete(bot.token);
  s.byPub.delete(bot.pub);
  s.journal.dirty.delete(bot);
  s.journal.gone.push(bot.pub);
}

/** 枠にサーバーが動かす COM を座らせる。王枠なら NPC の王になる */
function addBot(s: ArenaState, slot: Slot, now: number): Player {
  const num = s.nextNum++;
  const pub = `p${num}`;
  const royal = slot.index === KING_SLOT;
  const bot: Player = {
    token: s.newToken(), pub, num,
    name: royal ? `NPC 王 ${teamName(slot.team)}` : `COM ${slot.team}${slot.index + 1}`,
    npc: true, nextActAt: 0,
    team: slot.team, slot: slot.index, lastSlot: slot.index,
    status: "active", online: true, lastInputAt: now,
    pending: null, stats: emptyStats(), bot: true,
    hand: ATTRS[Math.floor(s.rng() * ATTRS.length)],
    // 王は種類を固定する（他の COM は 5 種からランダム）
    persona: royal ? KING_PERSONA : PERSONA_IDS[Math.floor(s.rng() * PERSONA_IDS.length)],
  };
  s.players.set(bot.token, bot);
  s.byPub.set(pub, bot);
  slot.owner = bot;
  touchPlayer(s, bot);
  if (s.phase === "playing" && !royal) spawnPiece(s, bot, bot.hand!, now);
  return bot;
}

/**
 * 試合中・結果表示中に参加した人間へ、手番のボット 1 体の枠を明け渡す。
 * 手番の駒は位置・属性をそのまま引き継ぐ。王枠は NPC 専用なので明け渡さない。
 * 明け渡せるボットがいなければ false（観戦待ち）。
 */
function handOverBot(s: ArenaState, human: Player, now: number): boolean {
  const candidates: Array<{ team: TeamId; index: number; owner: Player }> = [];
  for (const sl of s.slots) {
    if (sl.owner && sl.owner.bot && sl.index !== KING_SLOT) {
      candidates.push({ team: sl.team, index: sl.index, owner: sl.owner });
    }
  }
  if (candidates.length === 0) return false;

  // 人間が少ないチームを優先。同数なら乱数
  const teams = TEAMS.filter((t) => candidates.some((c) => c.team === t));
  let team = teams[0];
  if (teams.length > 1) {
    const ha = humanCount(s, teams[0]);
    const hb = humanCount(s, teams[1]);
    team = ha === hb ? (s.rng() < 0.5 ? teams[0] : teams[1]) : ha < hb ? teams[0] : teams[1];
  }
  // 王様枠より手番のボットを優先して明け渡す
  const inTeam = candidates.filter((c) => c.team === team);
  const hands = inTeam.filter((c) => c.index !== KING_SLOT);
  const alive = hands.filter((c) => {
    const pc = s.pieces.get(pieceIdOf(c.team, c.index));
    return pc === undefined || pc.deadUntil === null;
  });
  const pool = alive.length > 0 ? alive : hands.length > 0 ? hands : inTeam;
  const target = pool[Math.floor(s.rng() * pool.length)];
  const bot = target.owner;

  // ボットは記録を残さず追跡から外す（人間の退出扱いにしない）
  s.players.delete(bot.token);
  s.byPub.delete(bot.pub);
  s.journal.dirty.delete(bot);
  s.journal.gone.push(bot.pub);

  const w = s.waiting.indexOf(human);
  if (w >= 0) s.waiting.splice(w, 1);
  slotOf(s, team, target.index).owner = human;
  human.team = team;
  human.slot = target.index;
  human.lastSlot = target.index;
  human.status = "active";
  human.pending = null;
  human.online = true;
  human.lastInputAt = now;

  const pc = s.pieces.get(pieceIdOf(team, target.index)) ?? null;
  if (pc) {
    // 次のラウンドでも同じ属性で出られるようにする
    human.hand = pc.attr;
    pc.owner = human;
    emitSpawn(s, pc, true);
  } else {
    human.hand = bot.hand ?? null;
  }
  human.confirmed = true;
  touchPlayer(s, human);
  return true;
}

function fillBots(s: ArenaState, now: number): void {
  for (const slot of s.slots) {
    if (slot.owner) continue;
    addBot(s, slot, now);
  }
}

/** 王枠は常に NPC 専用。人間がいる間は空いた王枠を自動で埋める */
function ensureKingBots(s: ArenaState, now: number): void {
  if (!s.teamLobby) return;
  if (!s.slots.some(({ owner }) => owner && !owner.bot)) return;
  for (const team of TEAMS) {
    const slot = slotOf(s, team, KING_SLOT);
    if (!slot.owner) addBot(s, slot, now);
  }
}

/** 性格に応じた次の行動までの待ち（ms）。せっかちな COM ほど短い */
function botDelay(s: ArenaState, bot: Player, base = C.botJitterMs): number {
  return Math.floor(s.rng() * base * personaOf(bot.persona).thinkMul);
}

/** 狩り型が狙う敵。近さに加え、撃破数の多い相手（エース）を優先する */
function preyFor(s: ArenaState, team: TeamId, unit: Piece, id: PersonaId): Piece | null {
  const aceBias = id === "hunter" ? 1.2 : 0;
  let best: Piece | null = null;
  let bestScore = -Infinity;
  for (const p of s.pieces.values()) {
    if (p.team === team || p.deadUntil !== null) continue;
    const score = -chebyshev(unit.x, unit.y, p.x, p.y) + Math.min(p.owner.stats.kills, 5) * aceBias;
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best;
}

/** (x, y) から自陣チームに最も近い敵駒。いなければ null */
function nearestEnemyPiece(s: ArenaState, team: TeamId, x: number, y: number): Piece | null {
  let best: Piece | null = null;
  let bestD = Infinity;
  for (const p of s.pieces.values()) {
    if (p.team === team || p.deadUntil !== null) continue;
    const d = chebyshev(x, y, p.x, p.y);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}

/**
 * NPC（bot）が次に取りたい 1 歩を score の高い順に返す。移動の最終判定は move が行う。
 * 王に敵が近づくと、周囲の駒は攻めより王の守り（進入路の封鎖）を優先する。
 */
export function rankBotMoves(
  s: ArenaState,
  bot: Player,
  now: number,
): { x: number; y: number; score: number }[] {
  if (!bot.bot || bot.team === null) return [];
  const team = bot.team;
  const royal = isRoyal(bot);
  const unit = royal ? s.kings[team] : pieceOf(s, bot);
  if (!unit || ("deadUntil" in unit && unit.deadUntil !== null) || (unit.readyAt ?? 0) > now) return [];

  const myKing = s.kings[team];
  const enemy = s.kings[other(team)];
  const persona = personaOf(bot.persona);
  // 同じ性格でも個体ごとに攻め寄り/守り寄りへ少し傾ける
  const q = quirk(bot.num);
  const pOffense = persona.offense * q;
  const pDefense = persona.defense * (2 - q);
  const pCaution = persona.caution * (2 - q);
  const pHunt = persona.hunt * q;
  // 自陣王が 2 被弾なら、守り型は範囲を広げて進入路を塞ぎに戻る
  const kingHurt = myKing.hits.length >= 2;
  const holdDefense = pDefense * (kingHurt ? 1.3 : 1);
  const guardRing = persona.guardRing +
    (kingHurt && (persona.id === "guardian" || persona.id === "tactician") ? 1 : 0);
  // 王へ近づく敵。隣接で 3、遠いほど 0。守りに入るかの判断に使う
  const threat = nearestEnemyPiece(s, team, myKing.x, myKing.y);
  const urgency = threat ? Math.max(0, 4 - chebyshev(threat.x, threat.y, myKing.x, myKing.y)) : 0;
  // 王の近くにいる駒だけが守りへ回る。遠い駒は攻めを続ける
  const defend = !royal && threat !== null && urgency > 0 &&
    chebyshev(unit.x, unit.y, myKing.x, myKing.y) <= 3;
  // 敵が遠くても、性格が許す範囲で王の周囲に留まって進入路を塞ぐ（常駐の守り）。
  // ただし敵王が最後の 1 被弾を待つだけで、自分の属性がまだ未被弾なら決めに行く
  const canFinish = "attr" in unit && enemy.hits.length >= ATTRS.length - 1 &&
    !enemy.hits.includes(unit.attr);
  const guard = !royal && !defend && !canFinish && guardRing > 0 &&
    chebyshev(unit.x, unit.y, myKing.x, myKing.y) <= guardRing;
  // 狩り型は敵王より近くの敵駒を狙う。撃破数の多い相手を優先する
  const prey = !royal && persona.hunt > 0 && "attr" in unit ? preyFor(s, team, unit, persona.id) : null;
  // 決めに行ける場面か（未被弾の属性で敵王から 5 マス以内）
  const race = "attr" in unit && !enemy.hits.includes(unit.attr) &&
    chebyshev(unit.x, unit.y, enemy.x, enemy.y) <= 5;
  const noBoost = (unit.boostedUntil ?? 0) <= now;
  // 共食いは味方を 1 体失う。王が危ないとき・守り中・加速中はしない。
  // 決め場面なら全員が前のめりになり、攻め/狩/風は普段から食べる
  const hungry = !royal && !defend && !guard && noBoost && myKing.hits.length < 2 &&
    (race || persona.cannibal >= 0.3);

  const choices: { x: number; y: number; score: number }[] = [];
  for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
    const x = unit.x + dx;
    const y = unit.y + dy;
    if ((!dx && !dy) || x < 0 || y < 0 || x >= W || y >= H) continue;
    const king = kingAt(s, x, y);
    const target = pieceAt(s, x, y);
    if (king === team || (royal && (king || target))) continue;
    // 味方のマスは共食いできる場合だけ候補に残す。人間の味方は食べない
    const ally = target && target.team === team ? target : null;
    const edible = ally !== null && hungry && "attr" in unit && beats(unit.attr, ally.attr) &&
      ally.owner.npc === true && ally.protectedUntil <= now &&
      chebyshev(ally.x, ally.y, myKing.x, myKing.y) > 2;
    if (ally && !edible) continue;
    const distance = chebyshev(x, y, enemy.x, enemy.y);
    let score = (royal ? distance : guard ? -distance * 0.3 : -distance * pOffense) +
      s.rng() * persona.noise;
    if (royal) {
      // 敵王から離れるだけでなく、自分へ近づく敵駒からも逃げる
      if (threat) score += (8 - chebyshev(x, y, threat.x, threat.y)) * 1.2 * pCaution;
    } else if ("attr" in unit) {
      if (king && enemy.hits.includes(unit.attr)) continue;
      if (king) score += 10 + 10 * persona.sacrifice * q;
      if (ally) {
        // 共食い: 味方を失うが 10 秒間 1.5 秒間隔で動ける。決め場面ほど価値が高い
        score += (race ? 22 : 10) * persona.cannibal;
      } else if (target) {
        const win = beats(unit.attr, target.attr);
        const lose = beats(target.attr, unit.attr);
        score += win ? 8 : unit.attr === target.attr ? -2 : -9 * pCaution;
        // 王に迫る敵は、勝てるなら優先して倒し、負けるならぶつからない
        if (chebyshev(target.x, target.y, myKing.x, myKing.y) <= 3) {
          score += win ? 6 * holdDefense : lose ? -10 * pCaution : 0;
        }
        // 狩り型は撃破数の多い敵（エース）を優先して狙う
        if (persona.id === "hunter") score += Math.min(target.owner.stats.kills, 5) * 1.5;
      }
      if (prey) score += pHunt * (6 - chebyshev(x, y, prey.x, prey.y));
      if (defend && threat) {
        // 王と脅威の間へ寄って進入路を塞ぐ。攻めの重みは下げる
        const cover = 8 - chebyshev(x, y, myKing.x, myKing.y);
        const intercept = 8 - chebyshev(x, y, threat.x, threat.y);
        score += (cover * 1.4 + intercept * 0.5) * urgency * holdDefense - distance * 0.15;
      } else if (guard) {
        // 守りは王の隣 (1 マス) を最優先、次に 2 マス。離れるほど大きく減点
        const ring = chebyshev(x, y, myKing.x, myKing.y);
        const ringScore = ring === 1 ? 12 : ring === 2 ? 8 : ring === 3 ? 1 : -4 * ring;
        score += ringScore * holdDefense;
      }
    }
    choices.push({ x, y, score });
  }
  choices.sort((a, b) => b.score - a.score || a.y - b.y || a.x - b.x);
  return choices;
}

function actBots(s: ArenaState, now: number): void {
  for (const slot of s.slots) {
    if (s.phase !== "playing") break;
    const bot = slot.owner;
    if (!bot?.bot) continue;
    const royal = isRoyal(bot);
    const unit = royal ? s.kings[slot.team] : pieceOf(s, bot);
    if (!unit || ("deadUntil" in unit && unit.deadUntil !== null)) continue;
    const readyAt = unit.readyAt ?? 0;
    if (readyAt > now) {
      // クールダウン明けに駒ごとのランダムな待ちを足し、全 COM が同じ tick で動かないようにする
      if (bot.nextActAt <= readyAt) bot.nextActAt = readyAt + botDelay(s, bot);
      continue;
    }
    if (now < bot.nextActAt) continue;
    bot.nextActAt = now + botDelay(s, bot) + 1;
    for (const { x, y } of rankBotMoves(s, bot, now)) if (move(s, bot.token, x, y, now).ok) break;
  }
}
