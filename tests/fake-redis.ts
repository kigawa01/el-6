// テスト用の極小 Redis（GET / SET [NX] [PX ms] / DEL / AUTH / SELECT）。
import net from "node:net";

export interface FakeRedis {
  port: number;
  store: Map<string, { value: string; expiresAt: number | null }>;
  close: () => Promise<void>;
}

function parse(buf: Buffer): { args: string[]; rest: Buffer } | null {
  if (buf.length === 0 || buf[0] !== 0x2a) return null;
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

export function startFakeRedis(): Promise<FakeRedis> {
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const alive = (k: string) => {
    const e = store.get(k);
    if (!e) return null;
    if (e.expiresAt !== null && e.expiresAt <= Date.now()) {
      store.delete(k);
      return null;
    }
    return e;
  };
  const bulk = (v: string | null) =>
    v === null ? "$-1\r\n" : `$${Buffer.byteLength(v)}\r\n${v}\r\n`;

  const server = net.createServer((socket) => {
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const p = parse(buf);
        if (!p) return;
        buf = p.rest;
        const [cmd, ...args] = p.args;
        switch (cmd.toUpperCase()) {
          case "SET": {
            const [key, value, ...opts] = args;
            const nx = opts.some((o) => o.toUpperCase() === "NX");
            const pxIdx = opts.findIndex((o) => o.toUpperCase() === "PX");
            const px = pxIdx >= 0 ? Number(opts[pxIdx + 1]) : null;
            if (nx && alive(key)) {
              socket.write(bulk(null));
              break;
            }
            store.set(key, { value, expiresAt: px === null ? null : Date.now() + px });
            socket.write("+OK\r\n");
            break;
          }
          case "GET": {
            const e = alive(args[0]);
            socket.write(bulk(e ? e.value : null));
            break;
          }
          case "DEL": {
            const n = args.reduce((acc, k) => acc + (store.delete(k) ? 1 : 0), 0);
            socket.write(`:${n}\r\n`);
            break;
          }
          case "AUTH":
          case "SELECT":
            socket.write("+OK\r\n");
            break;
          default:
            socket.write(`-ERR unknown '${cmd}'\r\n`);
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
