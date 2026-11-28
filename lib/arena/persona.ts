// NPC の性格（ペルソナ）。サーバーが動かす COM ごとに 1 つ選び、
// 攻め・守り・狩り・リスクの取り方・判断の速さを変える。
// 数値は「標準 = 1.0」の倍率として engine.rankBotMoves / actBots が使う。

export type PersonaId = "attacker" | "guardian" | "hunter" | "tactician" | "trickster";

export interface Persona {
  id: PersonaId;
  /** 盤面とロビーに出す 1 文字のラベル */
  label: string;
  /** 敵王へ向かう強さ */
  offense: number;
  /** 自陣王の周囲どれだけを常駐で守るか（0 = 常駐しない） */
  guardRing: number;
  /** 王に迫る敵への守りの強さ */
  defense: number;
  /** 敵王より近くの敵駒を狩る強さ */
  hunt: number;
  /** じゃんけんで負ける相手を避ける強さ */
  caution: number;
  /** 敵王への犠牲（進入）を狙う強さ */
  sacrifice: number;
  /** 判断のばらつき。大きいほど読みにくい */
  noise: number;
  /** 思考間隔の倍率。小さいほどせっかち */
  thinkMul: number;
  /** 味方を共食いして加速してよい度合い。0 は決め場面以外では食べない */
  cannibal: number;
}

export const PERSONAS: Record<PersonaId, Persona> = {
  attacker: {
    id: "attacker", label: "攻",
    offense: 1.4, guardRing: 0, defense: 0.6, hunt: 0.3,
    caution: 0.5, sacrifice: 1.1, noise: 1.0, thinkMul: 0.85, cannibal: 0.5,
  },
  guardian: {
    id: "guardian", label: "守",
    offense: 0.6, guardRing: 3, defense: 1.5, hunt: 0.5,
    caution: 1.2, sacrifice: 0.3, noise: 0.8, thinkMul: 1.0, cannibal: 0.05,
  },
  hunter: {
    id: "hunter", label: "狩",
    offense: 0.9, guardRing: 1, defense: 0.5, hunt: 1.5,
    caution: 0.7, sacrifice: 1.2, noise: 0.9, thinkMul: 0.9, cannibal: 0.35,
  },
  tactician: {
    id: "tactician", label: "策",
    offense: 1.0, guardRing: 2, defense: 1.0, hunt: 0.8,
    caution: 1.6, sacrifice: 0.6, noise: 0.4, thinkMul: 1.0, cannibal: 0.1,
  },
  trickster: {
    id: "trickster", label: "風",
    offense: 0.8, guardRing: 1, defense: 0.8, hunt: 1.2,
    caution: 0.4, sacrifice: 0.8, noise: 2.0, thinkMul: 1.15, cannibal: 0.4,
  },
};

/** ランダムに選ぶときの候補。表示順もこの順 */
export const PERSONA_IDS: PersonaId[] = ["attacker", "guardian", "hunter", "tactician", "trickster"];

/**
 * 王（`royal`）の性格は固定。守り型は慎重さが最も高く、ばらつきが小さいので、
 * 敵駒から離れる王の動きが毎回同じように読める。
 */
export const KING_PERSONA: PersonaId = "guardian";

/** 古い保存データなど、性格が無い bot の既定値（従来と同じ動き） */
export const DEFAULT_PERSONA: Persona = {
  id: "tactician", label: "策",
  offense: 1.0, guardRing: 2, defense: 1.0, hunt: 0,
  caution: 1.0, sacrifice: 1.0, noise: 1.0, thinkMul: 1.0, cannibal: 0.1,
};

export function personaOf(id: PersonaId | undefined): Persona {
  const known = id ? (PERSONAS as Record<string, Persona | undefined>)[id] : undefined;
  return known ?? DEFAULT_PERSONA;
}

/** 公開 ID から安定して性格を選ぶ（保存データに性格が無いとき用） */
export function personaFromKey(key: string): PersonaId {
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return PERSONA_IDS[h % PERSONA_IDS.length];
}
