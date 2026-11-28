import { getArena, type Subscription } from "@/lib/arena/arena";

import { forwardIfFollower } from "@/lib/arena/cluster";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const fwd = await forwardIfFollower(req);
  if (fwd) return fwd;
  const player = new URL(req.url).searchParams.get("player");
  const lastId = req.headers.get("last-event-id");
  const hub = getArena();
  const enc = new TextEncoder();
  let sub: Subscription | null = null;

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        sub = hub.subscribe(
          player || null,
          lastId,
          {
            send: (chunk) => controller.enqueue(enc.encode(chunk)),
            desiredSize: () => controller.desiredSize,
            close: () => {
              try {
                controller.close();
              } catch {
                /* すでに閉じている */
              }
            },
          },
          Date.now(),
        );
        req.signal.addEventListener("abort", () => {
          if (sub) hub.unsubscribe(sub);
        });
      },
      cancel() {
        if (sub) hub.unsubscribe(sub);
      },
    },
    new CountQueuingStrategy({ highWaterMark: 8 }),
  );

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
