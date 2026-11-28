// アリーナの調整値。ここだけを触れば挙動を変えられる。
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

const boardW = envInt("ARENA_BOARD_W", 32, 4);
const boardH = envInt("ARENA_BOARD_H", 22, 8);
// 1 枠 = 幅 2 列。1 チームの枠数は盤幅 / 2 を超えられない。
const maxPlayers = Math.min(
  envInt("ARENA_MAX_PLAYERS", 30, 2),
  2 * Math.floor(boardW / 2),
);
const slotsPerTeam = Math.floor(maxPlayers / 2);

export const CONFIG = {
  boardW,
  boardH,
  /** 実際に使う最大人数（2 チーム × slotsPerTeam） */
  maxPlayers: slotsPerTeam * 2,
  slotsPerTeam,
  /** 追跡するプレイヤー総数の上限（退出者・観戦待ちを含む）。メモリ保護 */
  maxTracked: envInt("ARENA_MAX_TRACKED", 300, 2),

  /** 射程（マス） */
  range: {
    K: 1,
    R: envInt("ARENA_RANGE_R", 10, 1),
    N: 2,
    P: 1,
  },
  /** 移動クールダウン（ms） */
  moveCd: {
    K: envInt("ARENA_CD_K", 1_500),
    R: envInt("ARENA_CD_R", 2_500),
    N: envInt("ARENA_CD_N", 1_800),
    P: envInt("ARENA_CD_P", 1_200),
  },

  respawnMs: envInt("ARENA_RESPAWN_MS", 15_000),
  respawnStaggerMs: envInt("ARENA_RESPAWN_STAGGER_MS", 1_000),
  kingReturnMs: envInt("ARENA_KING_RETURN_MS", 30_000),
  spawnProtectMs: envInt("ARENA_SPAWN_PROTECT_MS", 3_000),
  winStaggerMs: 3_000,
  tieStaggerMs: 2_000,

  roundMs: envInt("ARENA_ROUND_MS", 10 * 60_000, 1_000),
  intervalMs: envInt("ARENA_INTERVAL_MS", 20_000),
  lobbyDelayMs: envInt("ARENA_LOBBY_DELAY_MS", 10_000),

  idleMs: envInt("ARENA_IDLE_MS", 90_000),
  awayMs: envInt("ARENA_AWAY_MS", 180_000),
  /** 明示退出後に枠を保持する時間 */
  holdMs: envInt("ARENA_HOLD_MS", 30_000),

  points: {
    kill: envInt("ARENA_POINT_KILL", 1),
    kingHit: envInt("ARENA_POINT_KING_HIT", 3),
    kingKill: envInt("ARENA_POINT_KING_KILL", 10),
  },
  /** 王以外 5 駒の属性配分（グー / チョキ / パー） */
  attrDist: { G: 2, C: 2, P: 1 },
  /** 駒の構成（インデックス 0 が王）。枠のセル配置と対応 */
  pieceTypes: ["K", "R", "N", "N", "P", "P"] as const,

  // --- 配信 ---
  tickMs: 50,
  flushMs: 100,
  ringSize: 300,
  heartbeatMs: 5_000,
  backpressureStrikes: 3,
  eventKeep: 30,
} as const;

export type ArenaConfig = typeof CONFIG;
