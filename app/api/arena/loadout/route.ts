import { getArena } from "@/lib/arena/arena";
import { forwardIfFollower } from "@/lib/arena/cluster";
import { bad, ok, readBody, str } from "@/lib/arena/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 復活待ち中の属性の変更。次回の復活に反映される（復活待ちの間は何度でも変更できる）。
export async function POST(req: Request) {
  const fwd = await forwardIfFollower(req);
  if (fwd) return fwd;
  const body = await readBody(req);
  if (!body) return bad("不正なリクエストです");
  const r = getArena().setLoadout(
    str(body.player),
    body.attr === undefined ? undefined : str(body.attr, 1),
    Date.now(),
  );
  if (!r.ok) return bad(r.error);
  return ok({ ok: true });
}
