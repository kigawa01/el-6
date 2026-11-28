import { getArena } from "@/lib/arena/arena";
import { ok } from "@/lib/arena/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const player = new URL(req.url).searchParams.get("player");
  // クライアントは snapshot をそのまま（seq 付きで）受け取る
  const msg = getArena().snapshotFor(player || null, Date.now());
  return ok({ ...msg.state, seq: msg.seq });
}
