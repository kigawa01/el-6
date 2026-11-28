// アリーナの調整値（v0.2 / 1 人 1 駒）。ここだけを触れば挙動を変えられる。
// 主要値は環境変数（ARENA_*）で上書きできる。秘密情報は置かない。

function envNum(name: string, def: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : def;
}

function envInt(name: string, def: number, min = 0): number {
  return Math.floor(envNum(name, def, min));
}

const boardW = 9;
const boardH = 9;
// 王将は別枠。残りは奥の段に8枚、中段に2枚、前段に9枚。
const slotsPerTeam = 19;

export const CONFIG = {
  boardW,
  boardH,
  /** 実際に使う最大人数（2 チーム × slotsPerTeam） */
  maxPlayers: slotsPerTeam * 2,
  slotsPerTeam,
  /** 王の x（両チーム共通）。A は最下行、B は最上行 */
  kingX: Math.floor(boardW / 2),
  /** 追跡するプレイヤー総数の上限（退出者・観戦待ちを含む）。メモリ保護 */
  maxTracked: envInt("ARENA_MAX_TRACKED", 300, 2),

  /** 射程（マス）。王は駒ではないので持たない */
  range: 1,
  /** 移動クールダウン（ms） */
  moveCd: 3_000,
  /** COM（teamLobby の bot）が動くまでのランダムな待ちの上限（ms）。全員が一斉に動かないようばらけさせる */
  botJitterMs: envInt("ARENA_BOT_JITTER_MS", 1_500, 0),

  respawnMs: envInt("ARENA_RESPAWN_MS", 20_000),
  spawnProtectMs: envInt("ARENA_SPAWN_PROTECT_MS", 2_000),
  tieStaggerMs: envInt("ARENA_TIE_STAGGER_MS", 5_000),

  /** 1 ラウンドの制限時間（ms）。0 で無制限（どちらかの王が落ちるまで続く） */
  roundMs: envInt("ARENA_ROUND_MS", 0, 0),
  intervalMs: envInt("ARENA_INTERVAL_MS", 20_000),
  lobbyDelayMs: envInt("ARENA_LOBBY_DELAY_MS", 10_000),
  /** 着席したまま手を選ばない人を自動で確定するまでの時間（0 で無効）。放置タブでラウンドが始まらないのを防ぐ */
  confirmTimeoutMs: envInt("ARENA_CONFIRM_TIMEOUT_MS", 30_000, 0),

  /** 無操作でこの時間が過ぎると online=false（駒は残る） */
  idleMs: envInt("ARENA_IDLE_MS", 90_000),
  /** 無操作でこの時間が過ぎると駒を撤収して枠を解放する */
  awayMs: envInt("ARENA_AWAY_MS", 180_000),

  // --- NPC（人間が少ないときの自動参加） ---
  /** 0 で無効。1 以上で有効 */
  npcEnabled: envInt("ARENA_NPC_ENABLED", 1, 0) !== 0,
  /** 人間を含めて各チームをこの人数まで NPC で埋める */
  npcTargetPerTeam: envInt("ARENA_NPC_PER_TEAM", 5, 0),
  /** NPC が次の行動を考える間隔（ms） */
  npcThinkMs: envInt("ARENA_NPC_THINK_MS", 1_200, 100),
  /** NPC が未被弾の王へ犠牲を狙う確率（%） */
  npcSacrificePct: envInt("ARENA_NPC_SACRIFICE_PCT", 25, 0),

  points: {
    kill: envInt("ARENA_POINT_KILL", 1),
    kingHit: envInt("ARENA_POINT_KING_HIT", 3),
    kingKill: envInt("ARENA_POINT_KING_KILL", 10),
  },

  // --- 配信 ---
  tickMs: 50,
  flushMs: 100,
  ringSize: 300,
  heartbeatMs: 5_000,
  backpressureStrikes: 3,
  eventKeep: 30,
  /** Redis へ状態を退避する間隔（REDIS_URL があるときだけ動く）。落ちたときの巻き戻りはこの分だけ */
  persistMs: envInt("ARENA_PERSIST_MS", 1_000, 200),
} as const;

export type ArenaConfig = typeof CONFIG;
