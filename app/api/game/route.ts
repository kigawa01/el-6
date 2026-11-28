import { createGame } from "@/lib/game";
import type { Difficulty } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DIFFICULTIES: Difficulty[] = ["easy", "normal", "hard"];

export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    const raw: unknown = await req.json();
    if (raw && typeof raw === "object") {
      body = raw as Record<string, unknown>;
    }
  } catch {
    /* 空ボディは 2 人対戦 */
  }

  let vsNpc: Difficulty | null = null;
  if (body.vsNpc === true) {
    vsNpc =
      typeof body.difficulty === "string" &&
      DIFFICULTIES.includes(body.difficulty as Difficulty)
        ? (body.difficulty as Difficulty)
        : "normal";
  }

  const { game, playerId } = createGame(vsNpc);
  return Response.json({ id: game.id, playerId });
}
