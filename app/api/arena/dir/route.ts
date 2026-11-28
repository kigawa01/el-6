import { getArena } from "@/lib/arena/arena";
import { bad, ok, readBody, str } from "@/lib/arena/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 自動前進の向きを決める。以後は一定間隔で 1 マスずつ進む。dx = dy = 0（停止）は不可。
export async function POST(req: Request) {
  const body = await readBody(req);
  if (!body) return bad("不正なリクエストです");
  const dx = body.dx === undefined ? 0 : Number(body.dx);
  const dy = body.dy === undefined ? 0 : Number(body.dy);
  if (!Number.isInteger(dx) || !Number.isInteger(dy) || Math.abs(dx) > 1 || Math.abs(dy) > 1) {
    return bad("方向が不正です");
  }
  const r = getArena().setDir(str(body.player), dx, dy, Date.now());
  if (!r.ok) return bad(r.error);
  return ok({ ok: true, seq: r.seq });
}
