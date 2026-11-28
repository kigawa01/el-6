// 依存を増やさないための最小 RESP クライアント。
// GET / SET (PX) 程度しか使わないので、コマンドごとに 1 接続して 1 往復する。
// 失敗したら null を返して呼び出し側で無視する（ゲームを止めない）。

import net from "node:net";

export interface RedisTarget {
  host: string;
  port: number;
  password?: string;
  db?: number;
}

const DEFAULT_TIMEOUT_MS = 800;

export function redisTargetFromEnv(): RedisTarget | null {
  const raw = process.env.ARENA_REDIS_URL ?? process.env.REDIS_URL;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "redis:") return null;
    const db = u.pathname && u.pathname !== "/" ? Number(u.pathname.slice(1)) : undefined;
    return {
      host: u.hostname || "127.0.0.1",
      port: u.port ? Number(u.port) : 6379,
      password: u.password ? decodeURIComponent(u.password) : undefined,
      db: Number.isInteger(db) ? db : undefined,
    };
  } catch {
    return null;
  }
}

function encode(args: string[]): string {
  let out = `*${args.length}\r\n`;
  for (const a of args) out += `$${Buffer.byteLength(a)}\r\n${a}\r\n`;
  return out;
}

interface Reply {
  value: string | null;
  error: string | null;
  rest: Buffer;
  done: boolean;
}

/** バッファの先頭から 1 応答を読む。足りなければ done=false */
function parse(buf: Buffer): Reply {
  if (buf.length === 0) return { value: null, error: null, rest: buf, done: false };
  const type = String.fromCharCode(buf[0]);
  const nl = buf.indexOf("\r\n");
  if (nl < 0) return { value: null, error: null, rest: buf, done: false };
  const line = buf.subarray(1, nl).toString("utf8");
  const rest = buf.subarray(nl + 2);
  switch (type) {
    case "+":
      return { value: line, error: null, rest, done: true };
    case "-":
      return { value: null, error: line, rest, done: true };
    case ":":
      return { value: line, error: null, rest, done: true };
    case "$": {
      const len = Number(line);
      if (len < 0) return { value: null, error: null, rest, done: true };
      if (rest.length < len + 2) return { value: null, error: null, rest: buf, done: false };
      return { value: rest.subarray(0, len).toString("utf8"), error: null, rest: rest.subarray(len + 2), done: true };
    }
    default:
      return { value: null, error: `unexpected reply: ${type}`, rest, done: true };
  }
}

/** 1 コマンド実行。接続失敗・タイムアウト・エラー応答はすべて null */
export function redisCommand(
  target: RedisTarget,
  args: string[],
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(v);
    };
    const socket = net.createConnection({ host: target.host, port: target.port });
    const timer = setTimeout(() => finish(null), timeoutMs);
    let buf: Buffer = Buffer.alloc(0);
    let stage: "auth" | "select" | "command" = target.password ? "auth" : target.db ? "select" : "command";

    const send = () => {
      if (stage === "auth") socket.write(encode(["AUTH", target.password as string]));
      else if (stage === "select") socket.write(encode(["SELECT", String(target.db)]));
      else socket.write(encode(args));
    };

    socket.on("connect", send);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const r = parse(buf);
        if (!r.done) return;
        buf = r.rest;
        if (r.error) return finish(null);
        if (stage === "auth") {
          stage = target.db ? "select" : "command";
          send();
          continue;
        }
        if (stage === "select") {
          stage = "command";
          send();
          continue;
        }
        return finish(r.value);
      }
    });
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
    socket.setNoDelay(true);
  });
}
