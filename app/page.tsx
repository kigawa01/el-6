"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { Difficulty } from "@/lib/types";

export default function Home() {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [difficulty, setDifficulty] = useState<Difficulty>("normal");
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

  async function createNpc() {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      const res = await fetch("/api/game", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vsNpc: true, difficulty }),
      });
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

  return (
    <main className="app lobby">
      <div className="hero">
        <h1>
          <img className="brand-logo" src="/icon.svg" alt="" width={40} height={40} />
          じゃんけんチェス
        </h1>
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
        <div className="divider">
          <span>1 人で遊ぶ</span>
        </div>
        <div className="cpurow">
          <select
            value={difficulty}
            onChange={(e) => setDifficulty(e.target.value as Difficulty)}
            aria-label="CPU の強さ"
          >
            <option value="easy">弱い</option>
            <option value="normal">普通</option>
            <option value="hard">強い</option>
          </select>
          <button className="primary" onClick={createNpc} disabled={busy}>
            CPU と対戦
          </button>
        </div>
        {err && <p className="error">{err}</p>}
      </div>

      <section className="rules">
        <h2>ルール早見</h2>
        <ul>
          <li>👑 王様・✊ グー・✌️ チョキ・✋ パーは全て、8方向に1マスずつ、駒ごとに3秒に1回動ける。</li>
          <li>敵とぶつかるとじゃんけん。負けた駒が倒れ、あいこなら両方が5秒間フリーズする。</li>
          <li>王様は敵の3属性を1回ずつ受けると倒れる。敵の攻撃駒は倒れ、味方は元のマスに戻る。</li>
          <li>味方の手の駒を食べると、食べた駒は10秒間、1.5秒に1回動ける。</li>
          <li>倒れた手の駒は15秒後に自陣の角へ復活。</li>
          <li>手番なし。5 分で時間切れ。</li>
        </ul>
      </section>
    </main>
  );
}
