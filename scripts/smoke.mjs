#!/usr/bin/env node
// 本番・ローカル共通のスモークテスト。
// デプロイ直後に「古いバンドルが返る」「/watch がキャッシュされる」「参加できない」を検出する。
//
//   node scripts/smoke.mjs --base https://dopaikusa.kigawa.net
//   npm run smoke
//
// 終了コード: 0 = 全項目 OK / 1 = 失敗あり

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
}

const BASE = (args.get("base") ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const SSE_MS = Number(args.get("sse-ms") ?? 6000);
const NAME = args.get("name") ?? "smoke";

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "NG  "} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* 本文なし */
  }
  return { status: res.status, json };
}

async function get(path) {
  const res = await fetch(BASE + path, { cache: "no-store" });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* HTML など */
  }
  return { status: res.status, json, res };
}

async function main() {
  console.log(`smoke: base=${BASE}`);

  // 1. 画面が返る
  for (const path of ["/arena", "/watch"]) {
    const r = await fetch(BASE + path, { cache: "no-store" });
    const html = await r.text();
    record(`${path} が 200`, r.status === 200, `status=${r.status}`);
    record(`${path} の HTML が新しい`, html.includes("アリーナ"), `${html.length} bytes`);
  }

  // 2. /watch がフルルートキャッシュに載っていない（s-maxage=1年 の再発検知）
  const watch = await fetch(BASE + "/watch", { cache: "no-store" });
  const cc = watch.headers.get("cache-control") ?? "";
  const prerender = watch.headers.get("x-nextjs-prerender");
  record(
    "/watch がキャッシュされない",
    !/s-maxage=\d{5,}/.test(cc) && !prerender,
    `cache-control=${cc || "(なし)"} prerender=${prerender ?? "なし"}`,
  );

  // 3. 状態 API
  const state0 = await get("/api/arena/state");
  const s0 = state0.json;
  record(
    "/api/arena/state が状態を返す",
    state0.status === 200 && typeof s0?.phase === "string" && typeof s0?.seq === "number",
    `phase=${s0?.phase} seq=${s0?.seq} players=${s0?.players?.length} pieces=${s0?.pieces?.length}`,
  );

  // 4. 参加
  const join = await post("/api/arena/join", { name: NAME });
  const token = join.json?.playerId;
  record(
    "参加できる",
    join.status === 200 && typeof token === "string" && typeof join.json?.you === "string",
    `status=${join.status} you=${join.json?.you} team=${join.json?.team} waiting=${join.json?.waiting}`,
  );
  if (!token) return finish();

  try {
    const st = await get(`/api/arena/state?player=${encodeURIComponent(token)}`);
    const me = st.json?.players?.find((p) => p.id === st.json?.you);
    record("自分が state に出る", st.json?.you === join.json.you, `you=${st.json?.you}`);
    record("王かどうかが分かる", typeof me?.royal === "boolean", `royal=${me?.royal}`);

    // 5. 準備（ロビーのときだけ。試合中は handOverBot で合流する）
    if (st.json?.phase === "lobby" && !me?.confirmed) {
      const hand = await post("/api/arena/hand", {
        player: token,
        hand: me?.royal ? null : "G",
      });
      record("手を選べる", hand.status === 200, `status=${hand.status} ${JSON.stringify(hand.json)}`);
    } else {
      record("手を選ぶ（ロビー外なので skip）", true, `phase=${st.json?.phase}`);
    }

    // 6. SSE が流れる
    const ac = new AbortController();
    let frames = 0;
    let bytes = 0;
    try {
      const res = await fetch(`${BASE}/api/arena/stream?player=${encodeURIComponent(token)}`, {
        headers: { Accept: "text/event-stream" },
        signal: ac.signal,
      });
      if (res.ok && res.body) {
        const reader = res.body.getReader();
        const timer = setTimeout(() => ac.abort(), SSE_MS);
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.length;
            frames += new TextDecoder().decode(value).split("\n\n").length - 1;
          }
        } catch {
          /* abort は正常 */
        }
        clearTimeout(timer);
      }
    } catch {
      /* 下で判定 */
    }
    record("SSE が届く", frames > 0, `${frames} frames / ${bytes} bytes`);
  } finally {
    const leave = await post("/api/arena/leave", { player: token });
    record("退出できる", leave.status === 200, `status=${leave.status}`);
  }

  return finish();
}

function finish() {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} ok`);
  return bad.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("smoke failed:", e?.message ?? e);
    process.exit(1);
  });
