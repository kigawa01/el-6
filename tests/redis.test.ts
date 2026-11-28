import assert from "node:assert/strict";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { redisCommand, redisTargetFromEnv } from "../lib/arena/redis";

/** GET / SET(PX) だけを喋る偽サーバー */
function startFakeRedis(): Promise<{ port: number; close: () => Promise<void>; store: Map<string, string> }> {
  const store = new Map<string, string>();
  const server = net.createServer((socket) => {
    let buf: Buffer = Buffer.alloc(0);
    const reply = (s: string) => socket.write(s);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const parsed = parseCommand(buf);
        if (!parsed) return;
        buf = parsed.rest;
        const [cmd, ...args] = parsed.args;
        const c = cmd.toUpperCase();
        if (c === "SET") {
          store.set(args[0], args[1]);
          reply("+OK\r\n");
        } else if (c === "GET") {
          const v = store.get(args[0]);
          reply(v === undefined ? "$-1\r\n" : `$${Buffer.byteLength(v)}\r\n${v}\r\n`);
        } else if (c === "AUTH") {
          reply("+OK\r\n");
        } else {
          reply(`-ERR unknown command '${cmd}'\r\n`);
        }
      }
    });
    socket.on("error", () => socket.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        store,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function parseCommand(buf: Buffer): { args: string[]; rest: Buffer } | null {
  if (buf.length === 0 || buf[0] !== 0x2a) return null; // '*'
  const nl = buf.indexOf("\r\n");
  if (nl < 0) return null;
  const n = Number(buf.subarray(1, nl).toString());
  let pos = nl + 2;
  const args: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const end = buf.indexOf("\r\n", pos);
    if (end < 0) return null;
    const len = Number(buf.subarray(pos + 1, end).toString());
    const start = end + 2;
    if (buf.length < start + len + 2) return null;
    args.push(buf.subarray(start, start + len).toString("utf8"));
    pos = start + len + 2;
  }
  return { args, rest: buf.subarray(pos) };
}

describe("最小 Redis クライアント", () => {
  let fake: Awaited<ReturnType<typeof startFakeRedis>>;
  before(async () => {
    fake = await startFakeRedis();
  });
  after(async () => {
    await fake.close();
  });

  it("SET / GET が往復し、未設定キーは null", async () => {
    const target = { host: "127.0.0.1", port: fake.port };
    assert.equal(await redisCommand(target, ["SET", "k1", "v1"]), "OK");
    assert.equal(await redisCommand(target, ["GET", "k1"]), "v1");
    assert.equal(await redisCommand(target, ["GET", "missing"]), null);
    assert.equal(fake.store.get("k1"), "v1");
  });

  it("接続できないときは null を返す（例外を投げない）", async () => {
    const dead = { host: "127.0.0.1", port: 1 };
    assert.equal(await redisCommand(dead, ["GET", "x"], 200), null);
  });

  it("REDIS_URL の解釈", () => {
    const saved = process.env.REDIS_URL;
    try {
      delete process.env.REDIS_URL;
      delete process.env.ARENA_REDIS_URL;
      assert.equal(redisTargetFromEnv(), null);
      process.env.REDIS_URL = "redis://redis:6379";
      assert.deepEqual(redisTargetFromEnv(), { host: "redis", port: 6379, password: undefined, db: undefined });
      process.env.REDIS_URL = "https://example.com";
      assert.equal(redisTargetFromEnv(), null);
    } finally {
      if (saved === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = saved;
    }
  });
});
