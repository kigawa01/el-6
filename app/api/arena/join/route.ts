import { getArena } from "@/lib/arena/arena";
import { forwardIfFollower } from "@/lib/arena/cluster";
import { bad, ok, readBody, str } from "@/lib/arena/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const fwd = await forwardIfFollower(req);
  if (fwd) return fwd;
  const body = (await readBody(req)) ?? {};
  // await の後は同期処理のみ
  const r = getArena().join(
    str(body.player) || undefined,
    Date.now(),
    str(body.name, 64),
  );
  if (!r.ok) return bad(r.error, 503);
  return ok({
    playerId: r.token,
    you: r.pub,
    name: r.name,
    team: r.team,
    slot: r.slot,
    resumed: r.resumed,
    waiting: r.waiting,
  });
}
