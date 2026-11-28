#!/usr/bin/env node
// アリーナの簡易負荷試験。
// 30 人を参加させ、SSE の帯域・メッセージ数・移動 API の遅延を測る。
//
//   node scripts/load-arena.mjs --base http://127.0.0.1:3000 --players 30 --seconds 60
//
// サーバーは別プロセスで起動しておくこと（next start / node .next/standalone/server.js）。

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
}

const BASE = args.get("base") ?? "http://127.0.0.1:3000";
const PLAYERS = Number(args.get("players") ?? 30);
const SECONDS = Number(args.get("seconds") ?? 60);
const MOVE_MS = Number(args.get("move-ms") ?? 700);
const LOBBY_WAIT_MS = Number(args.get("lobby-wait-ms") ?? 11_000);
const TYPES = ["P", "N", "R"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(path, body) {
  const started = performance.now();
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const ms = performance.now() - started;
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 本文なし */
  }
  if (!res.ok) {
    const error =
      data && typeof data === "object" && "error" in data
        ? String(data.error)
        : `HTTP ${res.status}`;
    return { ok: false, error, ms };
  }
  return { ok: true, data, ms };
}

class SseCounter {
  constructor() {
    this.bytes = 0;
    this.messages = 0;
    this.snapshots = 0;
    this.patches = 0;
    this.errors = 0;
    this.controller = new AbortController();
    this.done = null;
  }

  start(url) {
    this.done = (async () => {
      try {
        const res = await fetch(url, {
          signal: this.controller.signal,
          headers: { Accept: "text/event-stream" },
        });
        if (!res.ok || !res.body) {
          this.errors += 1;
          return;
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = dec.decode(value, { stream: true });
          this.bytes += Buffer.byteLength(chunk);
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            for (const line of frame.split("\n")) {
              if (!line.startsWith("data: ")) continue;
              this.messages += 1;
              try {
                const msg = JSON.parse(line.slice(6));
                if (msg.type === "snapshot") this.snapshots += 1;
                else if (msg.type === "patch") this.patches += 1;
              } catch {
                /* 不正なフレームは無視 */
              }
            }
          }
        }
      } catch {
        if (!this.controller.signal.aborted) this.errors += 1;
      }
    })();
  }

  stop() {
    this.controller.abort();
    return this.done;
  }
}

function pct(sorted, q) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

async function main() {
  console.log(
    `load-arena: base=${BASE} players=${PLAYERS} seconds=${SECONDS} move-ms=${MOVE_MS}`,
  );

  const players = [];
  for (let i = 0; i < PLAYERS; i += 1) {
    const type = TYPES[i % TYPES.length];
    const r = await post("/api/arena/join", { type });
    if (!r.ok) {
      console.error(`join ${i} failed: ${r.error}`);
      continue;
    }
    const j = r.data;
    players.push({
      token: j.playerId,
      pub: j.you,
      team: j.team,
      slot: j.slot,
      waiting: Boolean(j.waiting),
      x: j.slot !== null ? 3 + j.slot : 0,
      y: j.team === "A" ? 14 : 1,
    });
  }
  const seated = players.filter((p) => !p.waiting && p.team);
  console.log(
    `joined=${players.length} seated=${seated.length} waiting=${players.length - seated.length}`,
  );
  if (seated.length === 0) {
    console.error("no seated players");
    process.exit(1);
  }

  const streams = players.map((p) => {
    const s = new SseCounter();
    s.start(`${BASE}/api/arena/stream?player=${encodeURIComponent(p.token)}`);
    return s;
  });
  await sleep(1000);

  if (LOBBY_WAIT_MS > 0) {
    console.log(`waiting ${LOBBY_WAIT_MS}ms for the round to start`);
    await sleep(LOBBY_WAIT_MS);
  }

  const latencies = [];
  const errors = new Map();
  let attempts = 0;
  let okMoves = 0;
  const endAt = Date.now() + SECONDS * 1000;

  while (Date.now() < endAt) {
    const started = Date.now();
    await Promise.all(
      seated.map(async (p) => {
        const dir = p.team === "A" ? -1 : 1;
        const ty = p.y + dir;
        if (ty < 0 || ty > 15) return;
        attempts += 1;
        const r = await post("/api/arena/move", {
          player: p.token,
          x: p.x,
          y: ty,
        });
        latencies.push(r.ms);
        if (r.ok) {
          okMoves += 1;
          p.y = ty;
        } else {
          errors.set(r.error, (errors.get(r.error) ?? 0) + 1);
        }
      }),
    );
    const elapsed = Date.now() - started;
    if (elapsed < MOVE_MS) await sleep(MOVE_MS - elapsed);
  }

  await Promise.all(streams.map((s) => s.stop()));
  await sleep(300);

  const seconds = SECONDS + 2;
  const totalBytes = streams.reduce((a, s) => a + s.bytes, 0);
  const totalMsgs = streams.reduce((a, s) => a + s.messages, 0);
  const snapshots = streams.reduce((a, s) => a + s.snapshots, 0);
  const patches = streams.reduce((a, s) => a + s.patches, 0);
  const sseErrors = streams.reduce((a, s) => a + s.errors, 0);
  const sorted = latencies.slice().sort((a, b) => a - b);
  const errorSummary = [...errors.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);

  console.log("--- result ---");
  console.log(
    `sse: ok=${streams.length - sseErrors}/${streams.length} errors=${sseErrors} messages=${totalMsgs} (snapshot=${snapshots}, patch=${patches})`,
  );
  console.log(
    `bandwidth: total=${(totalBytes * 8 / seconds / 1e6).toFixed(2)} Mbps per-client=${(totalBytes / streams.length / seconds / 1024).toFixed(1)} KB/s`,
  );
  console.log(
    `move: ok=${okMoves}/${attempts} p50=${pct(sorted, 0.5).toFixed(1)}ms p95=${pct(sorted, 0.95).toFixed(1)}ms max=${(sorted.at(-1) ?? 0).toFixed(1)}ms`,
  );
  console.log(
    `move errors: ${
      errorSummary.length
        ? errorSummary.map(([k, v]) => `${k}=${v}`).join(", ")
        : "none"
    }`,
  );

  const viewer = seated[0].token;
  try {
    const state = await fetch(
      `${BASE}/api/arena/state?player=${encodeURIComponent(viewer)}`,
      { cache: "no-store" },
    ).then((r) => r.json());
    console.log(
      `final: phase=${state.phase} round=${state.round} players=${state.players?.length} pieces=${state.pieces?.length} scores=${JSON.stringify(state.scores)}`,
    );
  } catch {
    console.error("final state fetch failed");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
