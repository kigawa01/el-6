import { getArena } from "@/lib/arena/arena";
import { forwardIfFollower } from "@/lib/arena/cluster";
import { ok } from "@/lib/arena/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const fwd = await forwardIfFollower(req);
  if (fwd) return fwd;
  const player = new URL(req.url).searchParams.get("player");
  // クライアントは snapshot をそのまま（seq 付きで）受け取る
  const msg = getArena().snapshotFor(player || null, Date.now());
  return ok({ ...msg.state, seq: msg.seq });
}
