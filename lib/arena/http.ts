// route 共通の入力処理。await は body 読み取りだけで、状態操作は同期で行う。

export async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await req.json();
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function str(v: unknown, max = 128): string {
  return typeof v === "string" && v.length <= max ? v : "";
}

export function bad(error: string, status = 400): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

export function ok(body: unknown): Response {
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}
