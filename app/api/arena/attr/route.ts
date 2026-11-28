import { getArena } from "@/lib/arena/arena";
import { bad, ok, readBody, str } from "@/lib/arena/http";
import type { Attr } from "@/lib/arena/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const body = await readBody(req);
  if (!body) return bad("不正なリクエストです");
  const r = getArena().setAttr(
    str(body.player),
    str(body.pieceId, 32),
    str(body.attr, 1) as Attr,
    Date.now(),
  );
  if (!r.ok) return bad(r.error);
  return ok({ ok: true });
}
