import { getArena } from "@/lib/arena/arena";
import { bad, ok, readBody, str } from "@/lib/arena/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 復活待ち中の駒種・属性の変更。次回の復活に反映される（1 回の復活待ちにつき 1 回）。
export async function POST(req: Request) {
  const body = await readBody(req);
  if (!body) return bad("不正なリクエストです");
  const r = getArena().setLoadout(
    str(body.player),
    body.type === undefined ? undefined : str(body.type, 1),
    body.attr === undefined ? undefined : str(body.attr, 1),
    Date.now(),
  );
  if (!r.ok) return bad(r.error);
  return ok({ ok: true });
}
