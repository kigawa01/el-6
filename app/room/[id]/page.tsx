"use client";

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useParams } from "next/navigation";
import type { Attr, PublicPiece, PublicState, Side } from "@/lib/types";
import { fitCell } from "@/lib/fitCell";

const BOARD = 8;
const MATCH_MS = 5 * 60 * 1000;
const ATTR_ICON: Record<Attr, string> = { G: "✊", C: "✌️", P: "✋" };
const ATTR_LABEL: Record<Attr, string> = { G: "グー", C: "チョキ", P: "パー" };
const ATTR_ORDER: Attr[] = ["G", "C", "P"];
const SIDE_LABEL: Record<Side, string> = { A: "青", B: "赤" };
const DIFFICULTY_LABEL: Record<string, string> = {
  easy: "弱い",
  normal: "普通",
  hard: "強い",
};

function sideLabel(side: Side, npc: boolean): string {
  return side === "B" && npc ? "CPU" : SIDE_LABEL[side];
}

function pieceIcon(attr: Attr | null): string {
  return attr === null ? "👑" : ATTR_ICON[attr];
}

function legalTargets(
  piece: PublicPiece,
  pieces: PublicPiece[],
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const tx = piece.x + dx;
      const ty = piece.y + dy;
      if (tx < 0 || tx >= BOARD || ty < 0 || ty >= BOARD) continue;
      if (piece.attr === null && pieces.some(
        (p) => !p.dead && p.side !== piece.side && p.x === tx && p.y === ty,
      )) continue;
      out.push([tx, ty]);
    }
  }
  return out;
}

function fmtClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function RoomPage() {
  const params = useParams<{ id: string }>();
  const roomId = String(params.id);
  return <Game roomId={roomId} />;
}

function HitRow({
  label,
  hits,
}: {
  label: string;
  hits: Attr[];
}) {
  return (
    <div className="hits">
      <span className="hitlabel">{label}</span>
      {ATTR_ORDER.map((a) => (
        <span key={a} className={`chip ${hits.includes(a) ? "on" : ""} ${a}`}>
          {ATTR_LABEL[a]}
        </span>
      ))}
    </div>
  );
}

function Game({ roomId }: { roomId: string }) {
  const [token, setToken] = useState<string | null>(null);
  const [state, setState] = useState<PublicState | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conn, setConn] = useState<"connecting" | "live" | "error">(
    "connecting",
  );
  const [clock, setClock] = useState(0);
  const [offset, setOffset] = useState(0);
  const [boardPx, setBoardPx] = useState(560);
  const initRef = useRef(false);

  useEffect(() => {
    setClock(Date.now());
    const t = setInterval(() => setClock(Date.now()), 100);
    return () => clearInterval(t);
  }, []);

  // 盤のマスを「端末ピクセルで整数」にそろえる。半端なマス幅はアンチエイリアスで
  // にじみ・ちらつきの原因になる。
  useEffect(() => {
    const fit = () => {
      const avail = Math.min(560, document.documentElement.clientWidth - 32);
      const { board } = fitCell(
        avail,
        BOARD,
        70,
        window.devicePixelRatio || 1,
      );
      setBoardPx(board);
    };
    fit();
    window.addEventListener("resize", fit);
    const mq = window.matchMedia(
      `(resolution: ${window.devicePixelRatio}dppx)`,
    );
    mq.addEventListener?.("change", fit);
    return () => {
      window.removeEventListener("resize", fit);
      mq.removeEventListener?.("change", fit);
    };
  }, []);

  useEffect(() => {
    if (initRef.current) return;
    initRef.current = true;
    (async () => {
      let t = localStorage.getItem(`jc:${roomId}`);
      if (!t) {
        try {
          const res = await fetch(`/api/game/${encodeURIComponent(roomId)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "join" }),
          });
          if (res.ok) {
            const data = await res.json();
            const playerId: unknown = data?.playerId;
            if (typeof playerId === "string") {
              t = playerId;
              localStorage.setItem(`jc:${roomId}`, playerId);
            }
          }
        } catch {
          /* spectator */
        }
      }
      setToken(t ?? "");
    })();
  }, [roomId]);

  useEffect(() => {
    if (token === null) return;
    const url = `/api/game/${encodeURIComponent(roomId)}?player=${encodeURIComponent(
      token,
    )}&stream=1`;
    const es = new EventSource(url);
    setConn("connecting");
    es.onopen = () => setConn("live");
    es.onmessage = (ev) => {
      try {
        const s = JSON.parse(ev.data) as PublicState;
        if (typeof s?.serverNow === "number") {
          setState(s);
          setOffset(s.serverNow - Date.now());
          setConn("live");
        }
      } catch {
        /* ignore malformed frame */
      }
    };
    es.onerror = () => setConn("error");
    es.addEventListener("gone", () => setConn("error"));
    return () => es.close();
  }, [roomId, token]);

  const me: Side | null = state?.you ?? null;
  const npc = Boolean(state?.npc);
  const npcLabel = state?.npcDifficulty
    ? DIFFICULTY_LABEL[state.npcDifficulty]
    : "";
  const serverNow = clock + offset;
  const alivePieces = state ? state.pieces.filter((p) => !p.dead) : [];
  const selectedPiece =
    state && selected
      ? (state.pieces.find((p) => p.id === selected && !p.dead) ?? null)
      : null;
  const targets =
    state?.status === "playing" && selectedPiece && selectedPiece.readyAt <= serverNow
      ? legalTargets(selectedPiece, alivePieces)
      : [];
  const targetSet = new Set(targets.map(([x, y]) => `${x},${y}`));
  const matchRemain = state?.startedAt
    ? state.startedAt + MATCH_MS - serverNow
    : null;

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(roomId);
      setNotice("部屋コードをコピーしました");
      setTimeout(() => setNotice(""), 1500);
    } catch {
      setNotice("コピーできませんでした");
    }
  }

  async function doMove(pieceId: string, x: number, y: number) {
    if (!token) return;
    setError("");
    try {
      const res = await fetch(`/api/game/${encodeURIComponent(roomId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "move", player: token, pieceId, x, y }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(typeof data?.error === "string" ? data.error : "動かせません");
        return;
      }
      if (data.state) {
        const next = data.state as PublicState;
        setState(next);
        setOffset(next.serverNow - Date.now());
      }
      setSelected(null);
    } catch {
      setError("通信に失敗しました");
    }
  }

  function onCell(x: number, y: number) {
    if (!state || state.status !== "playing" || !me) return;
    const key = `${x},${y}`;
    if (selected && targetSet.has(key)) {
      void doMove(selected, x, y);
      return;
    }
    const p = alivePieces.find((q) => q.x === x && q.y === y);
    if (p && p.side === me) {
      setSelected(p.id === selected ? null : p.id);
      setError("");
    } else {
      setSelected(null);
    }
  }

  if (token === null || !state) {
    return (
      <main className="app game">
        <p className="muted">接続中… 部屋 {roomId}</p>
      </main>
    );
  }

  const cells: ReactNode[] = [];
  for (let y = 0; y < BOARD; y += 1) {
    for (let x = 0; x < BOARD; x += 1) {
      const piece = alivePieces.find((p) => p.x === x && p.y === y);
      const dark = (x + y) % 2 === 1;
      const isSel = Boolean(piece && piece.id === selected);
      const isTarget = targetSet.has(`${x},${y}`);
      const cd = piece ? Math.max(0, piece.readyAt - serverNow) : 0;
      const boosted = piece ? piece.boostedUntil > serverNow : false;
      const frozen = piece ? piece.frozenUntil > serverNow : false;
      const label = piece
        ? `${sideLabel(piece.side, npc)}の${piece.attr === null ? "王様" : ATTR_LABEL[piece.attr]}`
        : "";
      cells.push(
        <div
          key={`${x},${y}`}
          className={`cell ${dark ? "dark" : "light"} ${
            isSel ? "sel" : ""
          } ${isTarget ? "target" : ""}`}
          onClick={() => onCell(x, y)}
        >
          {piece && (
            <div
              className={`piece ${piece.side} ${
                piece.side === me ? "mine" : ""
              } ${cd > 0 ? "cooling" : ""} ${frozen ? "frozen" : ""} ${boosted ? "boosted" : ""}`}
              title={`${label}${frozen ? "・フリーズ中" : ""}${boosted ? "・加速中" : ""}`}
            >
              <span className="glyph" role="img" aria-label={label}>{pieceIcon(piece.attr)}</span>
              {cd > 0 && <span className="cd">{(cd / 1000).toFixed(1)}</span>}
            </div>
          )}
        </div>,
      );
    }
  }

  const dead = state.pieces.filter((p) => p.dead && p.deadUntil !== null);
  const log = state.events.slice(-8).reverse();

  const winner = state.winner;
  let title = "終了";
  if (winner === "draw") {
    title = "引き分け";
  } else if (winner) {
    title =
      me === null
        ? `${sideLabel(winner, npc)}の勝利`
        : winner === me
          ? "勝利！"
          : "敗北";
  }

  return (
    <main className="app game">
      <header className="topbar">
        <div>
          <h1>
            <img className="brand-logo" src="/icon.svg" alt="" width={26} height={26} />
            じゃんけんチェス
          </h1>
          <div className="roomcode">
            部屋 <b>{roomId}</b>
            <button onClick={copyCode}>コピー</button>
            {me && (
              <span>
                {" "}
                ・ あなたは <b>{sideLabel(me, npc)}</b>
              </span>
            )}
          </div>
        </div>
        <div className="statusline">
          <span className={`dot ${conn}`} />
          {conn === "live"
            ? "接続中"
            : conn === "error"
              ? "再接続中…"
              : "接続中…"}
          {state.status === "waiting" && (
            <span className="waiting">相手を待っています</span>
          )}
          {npc && state.status === "playing" && (
            <span className="waiting">CPU（{npcLabel}）</span>
          )}
        </div>
      </header>

      {notice && <p className="muted">{notice}</p>}

      <div className="cols">
        <section className="boardwrap">
          <div
            className="board"
            style={{
              width: boardPx,
              height: boardPx,
              // 枠はレイアウトを食わない box-shadow で描く（border だとマス幅が半端になる）
              border: 0,
              boxShadow: "0 0 0 2px var(--line)",
              gridTemplateRows: "repeat(8, 1fr)",
            }}
          >
            {cells}
          </div>
          {error && <p className="error">{error}</p>}
          {me && state.status === "playing" && (
            <p className="muted">駒を選んで隣のマスへ。味方の手の駒を選ぶと共食いします。</p>
          )}
          {me === null && (
            <p className="muted">
              {npc
                ? "観戦中です（CPU 対戦のため参加できません）。"
                : "観戦中です（満員のため参加できません）。"}
            </p>
          )}
        </section>

        <aside className="side">
          <div className="card">
            <h3>王の被弾</h3>
            <HitRow
              label={me === "A" ? "あなたの王" : `${sideLabel("A", npc)}の王`}
              hits={state.kingHits.A}
            />
            <HitRow
              label={me === "B" ? "あなたの王" : `${sideLabel("B", npc)}の王`}
              hits={state.kingHits.B}
            />
          </div>

          <div className="card">
            <h3>残り時間</h3>
            <div className="timer">
              {matchRemain === null ? "—" : fmtClock(matchRemain)}
            </div>
            <p className="muted" style={{ margin: "6px 0 0" }}>
              {state.status === "waiting"
                ? "2 人目が入ると開始します"
                : state.status === "finished"
                  ? state.endReason ?? "終了"
                  : npc
                    ? "CPU と対戦中。手番なし。"
                    : "手番なし。同時に動かせます"}
            </p>
          </div>

          <div className="card">
            <h3>復活待ち</h3>
            {dead.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                なし
              </p>
            ) : (
              <ul className="deadlist">
                {dead.map((p) => {
                  const remain = Math.max(
                    0,
                    (p.deadUntil ?? serverNow) - serverNow,
                  );
                  return (
                    <li key={p.id} className={p.side}>
                      <span>
                        <b>{sideLabel(p.side, npc)}</b> {pieceIcon(p.attr)}
                      </span>
                      <span>{(remain / 1000).toFixed(1)}s</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="card">
            <h3>ログ</h3>
            {log.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                まだ動きはありません
              </p>
            ) : (
              <ul className="log">
                {log.map((e) => (
                  <li key={e.id}>{e.text}</li>
                ))}
              </ul>
            )}
          </div>
        </aside>
      </div>

      {state.status === "finished" && (
        <div className="overlay">
          <div className="modal">
            <h2>{title}</h2>
            <p>{state.endReason ?? ""}</p>
            <button onClick={() => (window.location.href = "/")}>
              新しい部屋へ
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
