"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function Home() {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function create() {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      const res = await fetch("/api/game", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "部屋を作れませんでした");
      localStorage.setItem(`jc:${data.id}`, data.playerId);
      router.push(`/room/${data.id}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "エラーが発生しました");
    } finally {
      setBusy(false);
    }
  }

  async function join() {
    const id = code.trim().toUpperCase();
    if (!id || busy) return;
    setBusy(true);
    setErr("");
    try {
      const res = await fetch(`/api/game/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "join" }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "参加できませんでした");
      localStorage.setItem(`jc:${id}`, data.playerId);
      router.push(`/room/${id}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "エラーが発生しました");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="app lobby">
      <div className="hero">
        <h1>じゃんけんチェス</h1>
        <p className="lead">
          リアルタイム三すくみチェス。
          <br />
          王にグー・チョキ・パーを 1 回ずつ当てたら勝ち。
        </p>
      </div>

      <div className="panel">
        <button className="primary" onClick={create} disabled={busy}>
          部屋を作る
        </button>
        <div className="divider">
          <span>または</span>
        </div>
        <div className="joinrow">
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="部屋コード"
            maxLength={4}
            onKeyDown={(e) => {
              if (e.key === "Enter") join();
            }}
          />
          <button onClick={join} disabled={busy || code.trim().length < 4}>
            参加
          </button>
        </div>
        {err && <p className="error">{err}</p>}
      </div>

      <section className="rules">
        <h2>ルール早見</h2>
        <ul>
          <li>全駒 8 方向。歩 1・走 2・飛 任意・王 1 マス。</li>
          <li>グー &gt; チョキ &gt; パー &gt; グー。勝った方が残る。</li>
          <li>王に 3 属性を 1 回ずつ当てたら勝ち。進入した駒は犠牲。</li>
          <li>死んだ駒は 15 秒で自陣の角に復活。</li>
          <li>手番なし。5 分で時間切れ。</li>
        </ul>
      </section>
    </main>
  );
}
