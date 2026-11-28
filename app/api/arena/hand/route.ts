import { getArena } from "@/lib/arena/arena";
import { forwardIfFollower } from "@/lib/arena/cluster";
import { chooseHand } from "@/lib/arena/engine";
import { bad, ok, readBody, str } from "@/lib/arena/http";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const fwd = await forwardIfFollower(req);
  if (fwd) return fwd;
  const body = await readBody(req);
  const hub = getArena();
  return chooseHand(hub.state, str(body?.player), body?.hand, Date.now())
    ? ok({ ready: true })
    : bad("現在は手を選べません", 409);
}
