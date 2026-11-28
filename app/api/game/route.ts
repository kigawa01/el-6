import { createGame } from "@/lib/game";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  const { game, playerId } = createGame();
  return Response.json({ id: game.id, playerId });
}
