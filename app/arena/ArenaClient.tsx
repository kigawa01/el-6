"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { Attr, Patch, ServerMessage, Snapshot } from "@/lib/arena/types";
import { applyPatch } from "@/lib/arena/ui/applyPatch";
import { ATTR_LABEL, ATTR_ORDER, TEAM_LABEL } from "@/lib/arena/ui/constants";
import BoardCanvas from "../components/BoardCanvas";
import ArenaHud from "../components/ArenaHud";
import "./arena.css";

export type Conn = "connecting" | "live" | "reconnecting" | "error";

const STORAGE_KEY = "jc:arena";
const JOIN_RETRY_MS = 5000;
const RESYNC_MIN_GAP_MS = 2000;
/** 4xx/5xx で EventSource が CLOSED になったときの開き直し間隔 */
const REOPEN_BASE_MS = 1000;
const REOPEN_MAX_MS = 8000;
/** サーバーのハートビートは 5 秒ごと。これを超えて無通信なら接続が死んでいる */
const STALE_MS = 12_000;
const WATCHDOG_MS = 4_000;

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

type StateWithSeq = Snapshot & { seq?: number; epoch?: string };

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

export default function ArenaClient({ spectate = false }: { spectate?: boolean }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");
  // undefined = 未決定（起動中）, null = 観戦, string = 参加中のトークン
  const [playerId, setPlayerId] = useState<string | null | undefined>(undefined);
  const [showPicker, setShowPicker] = useState(false);
  const [name, setName] = useState("");
  const [joinError, setJoinError] = useState("");
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState("");
  const [clockOffset, setClockOffset] = useState(0);
  const [now, setNow] = useState(0);
  const [loadoutAttr, setLoadoutAttr] = useState<Attr | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  // クールタイム中に指定した次の移動先（明けたら自動で送る）
  const [queued, setQueuedState] = useState<{ x: number; y: number } | null>(null);
  const router = useRouter();

  const snapRef = useRef<Snapshot | null>(null);
  const seqRef = useRef<number | null>(null);
  /** リーダーの世代。Pod 入れ替えで変わる（seq は 0 から振り直される） */
  const epochRef = useRef<string | null>(null);
  const offsetRef = useRef(0);
  const sendingRef = useRef(false);
  const queuedRef = useRef<{ x: number; y: number } | null>(null);
  const reloginAt = useRef(0);
  const errTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resync = useRef({ busy: false, at: 0, latest: 0, pending: [] as Patch[] });

  const curPid = useRef<string | null | undefined>(undefined);
  const snapPid = useRef<string | null | undefined>(undefined);

  /** state と ref を同時に更新する（setTimeout から最新値を読むため） */
  const setQueued = useCallback((move: { x: number; y: number } | null) => {
    queuedRef.current = move;
    setQueuedState(move);
  }, []);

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
  const doJoin = useCallback(async (token: string | null, nameArg: string): Promise<boolean> => {
    setJoining(true);
    try {
      const data = (await postJson("/api/arena/join", {
        ...(token ? { player: token } : {}),
        name: nameArg,
      })) as { playerId?: unknown; name?: unknown };
      if (typeof data?.playerId !== "string") throw new Error("参加応答が不正です");
      // 空欄のまま開始した場合は表示名が「名無し」になる。入力欄には残さない
      const submitted = nameArg.trim();
      const assigned =
        typeof data.name === "string" && data.name.length > 0 ? data.name : submitted;
      const inputName = submitted ? assigned : "";
      writeStored(STORAGE_KEY, data.playerId);
      setName(inputName);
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

  // 起動: トークンがあれば自動再参加、なければ観戦しつつ参加画面を出す
  useEffect(() => {
    if (spectate) {
      // 観戦専用: 保存済みトークンがあっても参加しない
      setPlayerId((cur) => (cur === undefined ? null : cur));
      setShowPicker(false);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stored = readStored(STORAGE_KEY);
    if (!stored) {
      setPlayerId((cur) => (cur === undefined ? null : cur));
      setShowPicker(true);
      return;
    }
    const attempt = async () => {
      const ok = await doJoin(stored, "");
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
  }, [retryKey, doJoin, spectate]);

  const fetchState = useCallback(
    async (pid: string | null) => {
      const r = resync.current;
      if (r.busy) return false;
      r.busy = true;
      try {
        const res = await fetch(
          `/api/arena/state${pid ? `?player=${encodeURIComponent(pid)}` : ""}`,
          { cache: "no-store" },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const state = (await res.json()) as StateWithSeq;
        syncClock(state.serverNow);
        const epoch = typeof state.epoch === "string" ? state.epoch : null;
        // リーダーが入れ替わると epoch が変わり seq は 0 から振り直される。
        // 古い seq と比べて捨てると、そのまま固まるので新しい世代は無条件で採用する
        const epochChanged =
          epoch !== null && epochRef.current !== null && epoch !== epochRef.current;
        if (epoch !== null) epochRef.current = epoch;
        const queued = epochChanged ? [] : r.pending;
        r.pending = [];
        queued.sort((a, b) => a.seq - b.seq);
        let next: Snapshot = state;
        let seq = typeof state.seq === "number" ? state.seq : null;
        if (seq === null || epochChanged) {
          seqRef.current = seq;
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
        // 取得中に snapshot が先に届いて seq が進んでいたら、古い応答で巻き戻さない
        if (seqRef.current !== null && seq < seqRef.current) return true;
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
    let es: EventSource | null = null;
    let closed = false;
    let reopenTimer: ReturnType<typeof setTimeout> | null = null;
    let resyncTimer: ReturnType<typeof setTimeout> | null = null;
    let reopenAttempt = 0;
    /** 最後にフレーム（snapshot / patch / hb）を受けた時刻 */
    let lastFrameAt = Date.now();
    seqRef.current = null;

    /**
     * EventSource は 4xx/5xx（リーダー交代中の 503 など）を受けると readyState=CLOSED になり、
     * ブラウザは二度と再接続しない。放っておくと盤面が固まったままになるので自分で開き直す。
     */
    const scheduleReopen = () => {
      if (closed || reopenTimer) return;
      const delay = Math.min(REOPEN_BASE_MS * 2 ** reopenAttempt, REOPEN_MAX_MS);
      reopenAttempt += 1;
      reopenTimer = setTimeout(() => {
        reopenTimer = null;
        if (!closed) openSource();
      }, delay);
    };

    const openSource = () => {
      if (closed) return;
      lastFrameAt = Date.now();
      es?.close();
      const source = new EventSource(url);
      es = source;
      source.onopen = () => {
        lastFrameAt = Date.now();
        reopenAttempt = 0;
        setConn((c) => (c === "live" ? c : "connecting"));
      };
      source.onmessage = onMessage;
      source.onerror = () => {
        if (closed) return;
        setConn("reconnecting");
        if (source.readyState === EventSource.CLOSED) {
          // 一応ポーリングでも取りに行き、次の開き直しを待つ
          void fetchState(playerId);
          scheduleReopen();
        }
        // CONNECTING はブラウザが retry 間隔で自動再接続する
      };
    };

    const requestResync = async () => {
      const r = resync.current;
      if (r.busy) return;
      const wait = RESYNC_MIN_GAP_MS - (Date.now() - r.at);
      if (wait > 0) {
        // 間引いた要求を捨てると、次の patch が来るまで盤面が古いままになる
        if (!resyncTimer) {
          resyncTimer = setTimeout(() => {
            resyncTimer = null;
            void requestResync();
          }, wait);
        }
        return;
      }
      r.at = Date.now();
      const ok = await fetchState(playerId);
      if (!ok && !closed) {
        seqRef.current = null;
        openSource();
      }
    };

    const onMessage = (ev: MessageEvent) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(ev.data as string) as ServerMessage;
      } catch {
        return;
      }
      lastFrameAt = Date.now();
      if (msg.type === "hb") {
        // 無通信でないことの確認だけ。盤面は変えない
        syncClock(msg.serverNow);
        setConn("live");
        return;
      }
      if (msg.type === "snapshot") {
        resync.current.pending = [];
        seqRef.current = msg.seq;
        if (typeof msg.epoch === "string") epochRef.current = msg.epoch;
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

    openSource();

    // 無通信の検知。Ingress は timeout-server 3600s なので、落ちた Pod への SSE が
    // 開いたまま残り、盤面だけが固まることがある（onerror は飛ばない）。
    // ハートビートが STALE_MS 途切れたら接続を捨てて開き直す
    const watchdog = setInterval(() => {
      if (closed) return;
      if (Date.now() - lastFrameAt < STALE_MS) return;
      lastFrameAt = Date.now();
      setConn("reconnecting");
      seqRef.current = null;
      resync.current.pending = [];
      void fetchState(playerId);
      openSource();
    }, WATCHDOG_MS);

    // スマホでタブに戻ったとき・回線が戻ったときは SSE を張り直す
    // （iOS はバックグラウンドで接続を落とすが、死んだ接続がそのまま残ることがある。
    //   新しい接続はサーバーが snapshot から送るので、状態はこれだけで追いつく）
    const onResume = () => {
      if (closed) return;
      if (document.visibilityState !== "visible") return;
      lastFrameAt = Date.now();
      seqRef.current = null;
      resync.current.pending = [];
      openSource();
    };
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("online", onResume);

    return () => {
      closed = true;
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("online", onResume);
      resync.current.pending = [];
      if (reopenTimer) clearTimeout(reopenTimer);
      if (resyncTimer) clearTimeout(resyncTimer);
      reopenTimer = null;
      resyncTimer = null;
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
  const royal = me?.royal && me.team ? snapshot?.kings[me.team] ?? null : null;

  // 参加中なのに you が null = トークン失効（サーバー再起動など）。同じ名前で再参加する
  useEffect(() => {
    if (!snapshot || !playerId || snapshot.you !== null) return;
    if (snapPid.current !== playerId) return; // 前の接続の snapshot では判定しない
    if (Date.now() - reloginAt.current < 5000) return;
    reloginAt.current = Date.now();
    writeStored(STORAGE_KEY, null);
    void doJoin(null, name);
  }, [snapshot, playerId, doJoin, name]);

  // 選択解除（死亡・観戦）、復活したら変更予約フラグを戻す
  const dead = !!myPiece && myPiece.dead;
  useEffect(() => {
    if (!dead) setLoadoutAttr(null);
  }, [dead]);

  const [selected, setSelected] = useState(false);
  const [hand, setHand] = useState<Attr | null>(null);
  const controlled = royal ?? myPiece;
  const targets: Array<[number, number]> = [];
  if (selected && controlled && !controlled.dead && snapshot?.phase === "playing") {
    for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
      const x = controlled.x + dx;
      const y = controlled.y + dy;
      if ((!dx && !dy) || x < 0 || y < 0 || x >= snapshot.board.w || y >= snapshot.board.h) continue;
      if (royal && (Object.values(snapshot.kings).some((k) => k.x === x && k.y === y) ||
        snapshot.pieces.some((p) => !p.dead && p.team !== royal.team && p.x === x && p.y === y))) continue;
      targets.push([x, y]);
    }
  }
  useEffect(() => {
    if (!controlled || controlled.dead || snapshot?.phase !== "playing") {
      setSelected(false);
      setQueued(null);
    }
  }, [controlled, snapshot?.phase, setQueued]);
  useEffect(() => {
    if (snapshot?.phase !== "lobby") setHand(null);
  }, [snapshot?.phase]);

  const submitMove = useCallback(
    async (x: number, y: number): Promise<boolean> => {
      if (!playerId || sendingRef.current) return false;
      sendingRef.current = true;
      try {
        await postJson("/api/arena/move", { player: playerId, x, y });
        return true;
      } catch (e) {
        const message = e instanceof Error ? e.message : "移動に失敗しました";
        // トークン失効（デプロイ・リーダー交代）はエラーではなく、そのまま再参加する
        if (message === "参加者ではありません") {
          reloginAt.current = Date.now();
          writeStored(STORAGE_KEY, null);
          void doJoin(null, name);
          return false;
        }
        if (message !== "クールダウン中です") showError(message);
        return false;
      } finally {
        sendingRef.current = false;
      }
    },
    [playerId, showError, doJoin, name],
  );

  /** 予約した移動先をクールタイム明けに送る */
  const fireQueued = useCallback(async () => {
    const move = queuedRef.current;
    if (!move) return;
    setQueued(null);
    if (await submitMove(move.x, move.y)) setSelected(false);
  }, [setQueued, submitMove]);

  useEffect(() => {
    if (!queued) return;
    if (!controlled || controlled.dead || snapshot?.phase !== "playing") {
      setQueued(null);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const attempt = () => {
      // 送信中の移動があれば終わるまで待つ
      if (sendingRef.current) {
        timer = setTimeout(attempt, 120);
        return;
      }
      void fireQueued();
    };
    const delay = (controlled.readyAt ?? 0) - (Date.now() + offsetRef.current);
    timer = setTimeout(attempt, Math.max(0, delay) + 30);
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [queued, controlled, snapshot?.phase, fireQueued, setQueued]);

  async function onTileClick(x: number, y: number) {
    if (!controlled || controlled.dead || snapshot?.phase !== "playing" || !playerId) return;
    if (controlled.x === x && controlled.y === y) {
      if (selected) setQueued(null);
      setSelected((value) => !value);
      return;
    }
    if (!targets.some(([tx, ty]) => tx === x && ty === y) || sendingRef.current) return;
    // クールタイム中は移動先だけ予約し、明けたら自動で動かす
    if ((controlled.readyAt ?? 0) > Date.now() + clockOffset) {
      setQueued({ x, y });
      return;
    }
    setQueued(null);
    if (await submitMove(x, y)) setSelected(false);
  }

  const onLoadout = useCallback(
    async (attr: Attr | undefined) => {
      if (!playerId) return;
      try {
        await postJson("/api/arena/loadout", { player: playerId, attr });
        setLoadoutAttr(attr ?? null);
      } catch (e) {
        showError(e instanceof Error ? e.message : "変更に失敗しました");
      }
    },
    [playerId, showError],
  );

  /** 席を空けて観戦に切り替える（対戦中でも使える） */
  const onSpectate = useCallback(async () => {
    const pid = playerId;
    setPlayerId(null);
    writeStored(STORAGE_KEY, null);
    if (pid) {
      try {
        await postJson("/api/arena/leave", { player: pid });
      } catch {
        /* 退出失敗は無視（AFK で撤収される） */
      }
    }
    setShowPicker(false);
  }, [playerId]);

  /** リザルトの待ち時間を飛ばして次のゲーム準備へ */
  const onNextGame = useCallback(() => {
    if (!playerId) return;
    // すでに次へ進んでいる場合（409）は何もしない。SSE 側で画面が切り替わる
    void postJson("/api/arena/next", { player: playerId }).catch(() => {});
  }, [playerId]);

  const onOpenJoin = useCallback(() => {
    if (spectate) {
      router.push("/arena");
      return;
    }
    setShowPicker(true);
  }, [router, spectate]);

  const onRejoin = useCallback(() => {
    void doJoin(playerId ?? null, name);
  }, [doJoin, playerId, name]);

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
  // /watch・未参加・放置中は操作できない観戦状態。画面の縁の枠と HUD のバッジで示す
  const spectating =
    spectate || !joined || me?.status === "away" || me?.status === "left";
  return (
    <div className={`arena-root${spectating ? " is-spectating" : ""}`}>
      <ArenaHud
        snapshot={snapshot}
        now={now}
        conn={conn}
        me={me}
        myPiece={myPiece}
        error={error}
        joined={joined}
        loadoutAttr={loadoutAttr}
        queued={queued !== null}
        onLoadout={onLoadout}
        onRejoin={onRejoin}
        onSpectate={onSpectate}
        onNextGame={onNextGame}
        onOpenJoin={onOpenJoin}
        spectate={spectate}
        spectating={spectating}
      />
      <main className="a-main">
        <BoardCanvas
          snapshot={snapshot}
          clockOffset={clockOffset}
          myTeam={me?.team ?? null}
          onTileClick={onTileClick}
          controlKing={Boolean(royal)}
          selected={selected}
          targets={targets}
          queuedAt={queued ? [queued.x, queued.y] : null}
        />
      </main>
      {snapshot.phase === "lobby" && ((joined && me?.team && me.slot !== null) || snapshot.phaseEndsAt !== null) && (
        <div className="a-overlay result match-roster">
          <div className="team-modals">
            {(["A", "B"] as const).map((team) => (
              <section key={team} className={`a-card a-picker team-lobby team-panel ${team}`}>
                <h2 className={`team-heading ${team}`}>{TEAM_LABEL[team]}チーム</h2>
                <ul className="team-list">
                  {snapshot.players.filter((p) => p.team === team && p.slot !== null).map((p) => (
                    <li key={p.id} className={p.id === you ? "roster-you" : ""}>
                      {p.royal ? "👑 " : ""}{p.name}{p.id === you ? "（あなた）" : ""}
                      {p.confirmed ? " · 準備完了" : " · 準備中"}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            <section className="a-card a-picker team-lobby lobby-panel">
              <h2>{snapshot.phaseEndsAt !== null ? `試合開始まで ${Math.max(0, Math.ceil((snapshot.phaseEndsAt - now) / 1000))} 秒` : "あなたの準備"}</h2>
              {me && me.slot !== null && (
                <>
                  {snapshot.phaseEndsAt !== null && !me.confirmed && (
                    <p className="a-hint">
                      カウントダウン中に押すと参加できます。押さない場合は観戦になります。
                    </p>
                  )}
                  {me.royal ? <p>あなたは王様です。</p> : (
                    <div className="a-seg">
                      {ATTR_ORDER.map((attr) => (
                        <button key={attr} type="button" aria-pressed={hand === attr}
                          className={`${hand === attr ? "on" : ""} ${attr}`.trim()} disabled={me.confirmed}
                          onClick={() => setHand(attr)}>{ATTR_LABEL[attr]}</button>
                      ))}
                    </div>
                  )}
                  {error && <p className="a-err">{error}</p>}
                  <div className="a-actions lobby-actions">
                    <button type="button" className="a-primary"
                      disabled={me.confirmed || (!me.royal && hand === null)}
                      onClick={async () => {
                        try {
                          await postJson("/api/arena/hand", { player: playerId, hand: me.royal ? null : hand });
                        } catch (e) {
                          showError(e instanceof Error ? e.message : "開始できませんでした");
                        }
                      }}>{me.confirmed
                        ? snapshot.phaseEndsAt !== null ? "参加します" : "開始待ち"
                        : "開始する"}</button>
                    <button type="button" className="a-ghost" onClick={onSpectate}>観戦する</button>
                  </div>
                </>
              )}
            </section>
          </div>
        </div>
      )}
      {showPicker && !joined && !spectate && !(snapshot.phase === "lobby" && snapshot.phaseEndsAt !== null) && (
        <div className="a-overlay result">
          <div className="a-card a-picker">
            <h2>アリーナに参加</h2>
            <p className="a-hint">参加するとチームが決まります。王は NPC が担当します。使う手を選んで開始を押してください。オンラインの半数以上が押すと 5 秒後に試合が始まります（1 人でも始められます）。押さなかった人は観戦になります。</p>
            <label className="a-namefield">
              <span>名前（任意・12 文字まで。空欄なら「名無し」）</span>
              <input
                type="text"
                value={name}
                maxLength={12}
                placeholder="例: たろう"
                autoComplete="nickname"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !joining) void doJoin(null, name);
                }}
              />
            </label>
            {joinError && <p className="a-err">{joinError}</p>}
            <div className="a-actions">
              <button type="button" className="a-primary" disabled={joining} onClick={() => void doJoin(null, name)}>
                {joining ? "振り分け中…" : "参加する"}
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
