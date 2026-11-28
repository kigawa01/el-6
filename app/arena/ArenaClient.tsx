"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Attr, Patch, PieceType, ServerMessage, Snapshot } from "@/lib/arena/types";
import { applyPatch } from "@/lib/arena/ui/applyPatch";
import { TYPE_DESC, TYPE_LABEL, TYPE_ORDER } from "@/lib/arena/ui/constants";
import { buildOccupancy, legalTargets } from "@/lib/arena/ui/legalTargets";
import BoardCanvas from "../components/BoardCanvas";
import ArenaHud from "../components/ArenaHud";
import "./arena.css";

export type Conn = "connecting" | "live" | "reconnecting" | "error";

const STORAGE_KEY = "jc:arena";
const JOIN_RETRY_MS = 5000;
const TYPE_KEY = "jc:arena:type";
const RESYNC_MIN_GAP_MS = 2000;

async function postJson(url: string, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* 本文なし */
  }
  if (!res.ok) {
    const msg =
      data && typeof data === "object" && "error" in data
        ? String((data as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

type StateWithSeq = Snapshot & { seq?: number };

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStored(key: string, v: string | null) {
  try {
    if (v === null) localStorage.removeItem(key);
    else localStorage.setItem(key, v);
  } catch {
    /* private mode 等 */
  }
}

export default function ArenaClient() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");
  // undefined = 未決定（起動中）, null = 観戦, string = 参加中のトークン
  const [playerId, setPlayerId] = useState<string | null | undefined>(undefined);
  const [showPicker, setShowPicker] = useState(false);
  const [pickType, setPickType] = useState<PieceType>("P");
  const [joinError, setJoinError] = useState("");
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(false);
  const [clockOffset, setClockOffset] = useState(0);
  const [now, setNow] = useState(0);
  const [loadoutSent, setLoadoutSent] = useState(false);
  const [retryKey, setRetryKey] = useState(0);

  const snapRef = useRef<Snapshot | null>(null);
  const seqRef = useRef<number | null>(null);
  const offsetRef = useRef(0);
  const sendingRef = useRef(false);
  const reloginAt = useRef(0);
  const errTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resync = useRef({ busy: false, at: 0, latest: 0, pending: [] as Patch[] });

  const curPid = useRef<string | null | undefined>(undefined);
  const snapPid = useRef<string | null | undefined>(undefined);

  const commit = useCallback((s: Snapshot) => {
    snapRef.current = s;
    snapPid.current = curPid.current;
    setSnapshot(s);
  }, []);

  const syncClock = useCallback((serverNow: number) => {
    offsetRef.current = serverNow - Date.now();
    setClockOffset(offsetRef.current);
  }, []);

  const showError = useCallback((msg: string) => {
    setError(msg);
    if (errTimer.current) clearTimeout(errTimer.current);
    errTimer.current = setTimeout(() => setError(""), 4500);
  }, []);

  /** 参加（または再参加）。成功したらトークンを保存して参加中にする */
  const doJoin = useCallback(async (token: string | null, type: PieceType): Promise<boolean> => {
    setJoining(true);
    try {
      const data = (await postJson("/api/arena/join", {
        ...(token ? { player: token } : {}),
        type,
      })) as { playerId?: unknown };
      if (typeof data?.playerId !== "string") throw new Error("参加応答が不正です");
      writeStored(STORAGE_KEY, data.playerId);
      writeStored(TYPE_KEY, type);
      setJoinError("");
      setShowPicker(false);
      setPlayerId(data.playerId);
      return true;
    } catch (e) {
      setJoinError(e instanceof Error ? e.message : "参加に失敗しました");
      return false;
    } finally {
      setJoining(false);
    }
  }, []);

  // 起動: トークンがあれば自動再参加、なければ観戦しつつ駒種選択を出す
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stored = readStored(STORAGE_KEY);
    const storedType = readStored(TYPE_KEY);
    const type: PieceType = TYPE_ORDER.includes(storedType as PieceType) ? (storedType as PieceType) : "P";
    setPickType(type);
    if (!stored) {
      setPlayerId((cur) => (cur === undefined ? null : cur));
      setShowPicker(true);
      return;
    }
    const attempt = async () => {
      const ok = await doJoin(stored, type);
      if (cancelled || ok) return;
      // 満員・一時障害は観戦として続行し、定期的に再試行
      setPlayerId((cur) => (cur === undefined ? null : cur));
      timer = setTimeout(attempt, JOIN_RETRY_MS);
    };
    void attempt();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [retryKey, doJoin]);

  const fetchState = useCallback(
    async (pid: string | null) => {
      const r = resync.current;
      r.busy = true;
      try {
        const res = await fetch(
          `/api/arena/state${pid ? `?player=${encodeURIComponent(pid)}` : ""}`,
          { cache: "no-store" },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const state = (await res.json()) as StateWithSeq;
        syncClock(state.serverNow);
        const queued = r.pending;
        r.pending = [];
        queued.sort((a, b) => a.seq - b.seq);
        let next: Snapshot = state;
        let seq = typeof state.seq === "number" ? state.seq : null;
        if (seq === null) {
          seqRef.current = null;
          commit(next);
          return true;
        }
        for (const p of queued) {
          if (p.seq <= seq) continue;
          if (p.seq !== seq + 1) break;
          const applied = applyPatch(next, p);
          next = applied.snap;
          seq = p.seq;
          if (applied.needResync) break;
        }
        seqRef.current = seq;
        commit(next);
        return true;
      } catch {
        return false;
      } finally {
        r.busy = false;
      }
    },
    [commit, syncClock],
  );

  // ---- SSE ----
  useEffect(() => {
    if (playerId === undefined) return;
    curPid.current = playerId;
    const url = `/api/arena/stream${playerId ? `?player=${encodeURIComponent(playerId)}` : ""}`;
    let es: EventSource | null = new EventSource(url);
    let closed = false;
    seqRef.current = null;

    const requestResync = async () => {
      const r = resync.current;
      if (r.busy) return;
      if (Date.now() - r.at < RESYNC_MIN_GAP_MS) return;
      r.at = Date.now();
      const ok = await fetchState(playerId);
      if (!ok && !closed) {
        es?.close();
        seqRef.current = null;
        es = new EventSource(url);
        wire(es);
      }
    };

    const onMessage = (ev: MessageEvent) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(ev.data as string) as ServerMessage;
      } catch {
        return;
      }
      if (msg.type === "snapshot") {
        resync.current.pending = [];
        seqRef.current = msg.seq;
        syncClock(msg.state.serverNow);
        commit(msg.state);
        setConn("live");
        return;
      }
      if (msg.type !== "patch") return;
      setConn("live");
      resync.current.latest = msg.seq;
      if (resync.current.busy) {
        resync.current.pending.push(msg);
        return;
      }
      const snap = snapRef.current;
      if (!snap) return;
      const last = seqRef.current;
      if (last !== null && msg.seq <= last) return;
      if (last === null || msg.seq > last + 1) {
        void requestResync();
        return;
      }
      seqRef.current = msg.seq;
      syncClock(msg.serverNow);
      const res = applyPatch(snap, msg);
      commit(res.snap);
      if (res.needResync) void requestResync();
    };

    const wire = (source: EventSource) => {
      source.onopen = () => setConn((c) => (c === "live" ? c : "connecting"));
      source.onmessage = onMessage;
      source.onerror = () => {
        setConn(source.readyState === EventSource.CLOSED ? "error" : "reconnecting");
      };
    };
    wire(es);

    return () => {
      closed = true;
      resync.current.pending = [];
      es?.close();
      es = null;
    };
  }, [playerId, fetchState, commit, syncClock]);

  // HUD 用の時計
  useEffect(() => {
    const tick = () => setNow(Date.now() + offsetRef.current);
    tick();
    const t = setInterval(tick, 250);
    return () => clearInterval(t);
  }, []);

  useEffect(
    () => () => {
      if (errTimer.current) clearTimeout(errTimer.current);
    },
    [],
  );

  const you = snapshot?.you ?? null;
  const me = useMemo(
    () => (snapshot && you ? (snapshot.players.find((p) => p.id === you) ?? null) : null),
    [snapshot, you],
  );
  const myPiece = useMemo(
    () => (snapshot && you ? (snapshot.pieces.find((p) => p.owner === you) ?? null) : null),
    [snapshot, you],
  );
  const targets = useMemo(
    () =>
      snapshot && selected && myPiece && !myPiece.dead && snapshot.phase === "playing"
        ? legalTargets(snapshot, myPiece, buildOccupancy(snapshot))
        : [],
    [snapshot, selected, myPiece, ],
  );
  const targetsRef = useRef(targets);
  targetsRef.current = targets;

  // 参加中なのに you が null = トークン失効（サーバー再起動など）。同じ駒種で再参加する
  useEffect(() => {
    if (!snapshot || !playerId || snapshot.you !== null) return;
    if (snapPid.current !== playerId) return; // 前の接続の snapshot では判定しない
    if (Date.now() - reloginAt.current < 5000) return;
    reloginAt.current = Date.now();
    writeStored(STORAGE_KEY, null);
    void doJoin(null, pickType);
  }, [snapshot, playerId, doJoin, pickType]);

  // 選択解除（死亡・観戦）、復活したら変更予約フラグを戻す
  const dead = !!myPiece && myPiece.dead;
  useEffect(() => {
    if (!myPiece || dead) setSelected(false);
    if (!dead) setLoadoutSent(false);
  }, [myPiece, dead]);

  const onTileClick = useCallback(
    async (x: number, y: number) => {
      const snap = snapRef.current;
      if (!snap || !snap.you || !playerId) return;
      const piece = snap.pieces.find((p) => p.owner === snap.you);
      if (!piece || piece.dead) return;
      if (selected && targetsRef.current.some(([tx, ty]) => tx === x && ty === y)) {
        if (sendingRef.current) return;
        sendingRef.current = true;
        try {
          await postJson("/api/arena/move", { player: playerId, x, y });
          setSelected(false);
        } catch (e) {
          showError(e instanceof Error ? e.message : "移動に失敗しました");
        } finally {
          sendingRef.current = false;
        }
        return;
      }
      setSelected(piece.x === x && piece.y === y ? (v) => !v : false);
    },
    [playerId, selected, showError],
  );

  const onLoadout = useCallback(
    async (type: PieceType | undefined, attr: Attr | undefined) => {
      if (!playerId) return;
      try {
        await postJson("/api/arena/loadout", { player: playerId, type, attr });
        setLoadoutSent(true);
        if (type) writeStored(TYPE_KEY, type);
      } catch (e) {
        showError(e instanceof Error ? e.message : "変更に失敗しました");
      }
    },
    [playerId, showError],
  );

  const onLeave = useCallback(async () => {
    const pid = playerId;
    setPlayerId(null);
    writeStored(STORAGE_KEY, null);
    setSelected(false);
    if (pid) {
      try {
        await postJson("/api/arena/leave", { player: pid });
      } catch {
        /* 退出失敗は無視（AFK で撤収される） */
      }
    }
    setShowPicker(true);
  }, [playerId]);

  const onRejoin = useCallback(() => {
    void doJoin(playerId ?? null, pickType);
  }, [doJoin, playerId, pickType]);

  if (!snapshot) {
    return (
      <div className="arena-root arena-center">
        {conn === "error" || (joinError && conn === "reconnecting") ? (
          <div className="arena-fail">
            <h2>アリーナに接続できません</h2>
            <p>{joinError || "サーバーに接続できませんでした。"}</p>
            <button
              type="button"
              onClick={() => {
                setPlayerId(undefined);
                setConn("connecting");
                setRetryKey((k) => k + 1);
              }}
            >
              再試行
            </button>
          </div>
        ) : (
          <p className="arena-loading">アリーナに接続中…</p>
        )}
      </div>
    );
  }

  const joined = !!playerId;
  return (
    <div className="arena-root">
      <ArenaHud
        snapshot={snapshot}
        now={now}
        conn={conn}
        me={me}
        myPiece={myPiece}
        selected={selected}
        error={error}
        joined={joined}
        loadoutSent={loadoutSent}
        onLoadout={onLoadout}
        onRejoin={onRejoin}
        onLeave={onLeave}
        onOpenJoin={() => setShowPicker(true)}
      />
      <main className="a-main">
        <BoardCanvas
          snapshot={snapshot}
          clockOffset={clockOffset}
          myTeam={me?.team ?? null}
          mySlot={me?.slot ?? null}
          selected={selected}
          targets={targets}
          onTileClick={onTileClick}
        />
      </main>
      {showPicker && !joined && (
        <div className="a-overlay result">
          <div className="a-card a-picker">
            <h2>アリーナに参加</h2>
            <p className="a-hint">駒種を選んでください（チームは自動、属性は伏せて配られます）</p>
            <div className="a-seg big">
              {TYPE_ORDER.map((t) => (
                <button key={t} type="button" className={pickType === t ? "on" : ""} onClick={() => setPickType(t)}>
                  <b>{TYPE_LABEL[t]}</b>
                  <small>{TYPE_DESC[t]}</small>
                </button>
              ))}
            </div>
            {joinError && <p className="a-err">{joinError}</p>}
            <div className="a-actions">
              <button type="button" className="a-primary" disabled={joining} onClick={() => void doJoin(null, pickType)}>
                {joining ? "参加中…" : "参加する"}
              </button>
              <button type="button" className="a-ghost" onClick={() => setShowPicker(false)}>
                観戦する
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
