import { applyMove, getGame, joinGame, sanitize } from "@/lib/game";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

function sse(req: Request, id: string, player: string): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;

      const push = () => {
        if (closed) return;
        const game = getGame(id);
        if (!game) {
          try {
            controller.enqueue(encoder.encode("event: gone\ndata: {}\n\n"));
          } catch {
            /* already closed */
          }
          closed = true;
          if (timer) clearInterval(timer);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
          return;
        }
        const state = sanitize(game, player);
        try {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(state)}\n\n`),
          );
        } catch {
          closed = true;
          if (timer) clearInterval(timer);
        }
      };

      push();
      timer = setInterval(push, 250);

      req.signal.addEventListener("abort", () => {
        closed = true;
        if (timer) clearInterval(timer);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
    },
    cancel() {
      if (timer) clearInterval(timer);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const url = new URL(req.url);
  const player = url.searchParams.get("player") ?? "";

  const game = getGame(id);
  if (!game) {
    return Response.json({ error: "部屋がありません" }, { status: 404 });
  }

  if (url.searchParams.get("stream") === "1") {
    return sse(req, id, player);
  }

  return Response.json(sanitize(game, player));
}

export async function POST(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return Response.json({ error: "不正なリクエストです" }, { status: 400 });
  }
  const body = (raw ?? {}) as Record<string, unknown>;
  const action = typeof body.action === "string" ? body.action : "";

  const game = getGame(id);
  if (!game) {
    return Response.json({ error: "部屋がありません" }, { status: 404 });
  }

  if (action === "join") {
    const known = typeof body.player === "string" ? body.player : "";
    if (known) {
      const side =
        game.players.A === known ? "A" : game.players.B === known ? "B" : null;
      if (side) return Response.json({ playerId: known, side });
    }
    const joined = joinGame(id);
    if (!joined) {
      return Response.json({ error: "満員です" }, { status: 409 });
    }
    return Response.json({ playerId: joined.playerId, side: joined.side });
  }

  if (action === "move") {
    const player = typeof body.player === "string" ? body.player : "";
    const pieceId = typeof body.pieceId === "string" ? body.pieceId : "";
    const x = Number(body.x);
    const y = Number(body.y);
    if (!Number.isInteger(x) || !Number.isInteger(y)) {
      return Response.json({ error: "座標が不正です" }, { status: 400 });
    }
    const result = applyMove(id, player, pieceId, x, y);
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: 400 });
    }
    return Response.json({ ok: true, state: sanitize(game, player) });
  }

  return Response.json({ error: "不明な操作です" }, { status: 400 });
}
