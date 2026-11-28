import { getArena } from "@/lib/arena/arena";
import { bad, ok, readBody, str } from "@/lib/arena/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const body = await readBody(req);
  if (!body) return bad("不正なリクエストです");
  const x = Number(body.x);
  const y = Number(body.y);
  if (!Number.isInteger(x) || !Number.isInteger(y)) return bad("座標が不正です");
  const r = getArena().move(str(body.player), str(body.pieceId, 32), x, y, Date.now());
  if (!r.ok) return bad(r.error);
  return ok({ ok: true, seq: r.seq });
}
