import { getArena } from "@/lib/arena/arena";
import { forwardIfFollower } from "@/lib/arena/cluster";
import { ok, readBody, str } from "@/lib/arena/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const fwd = await forwardIfFollower(req);
  if (fwd) return fwd;
  const body = (await readBody(req)) ?? {};
  getArena().leave(str(body.player), Date.now());
  return ok({ ok: true });
}
