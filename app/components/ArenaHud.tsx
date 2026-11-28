"use client";

import { useState } from "react";
import type { Attr, Dir, PlayerPublic, PublicPiece, Snapshot } from "@/lib/arena/types";
import {
  ATTR_LABEL,
  ATTR_ORDER,
  ATTR_SHORT,
  REASON_LABEL,
  TEAM_COLOR,
  TEAM_LABEL,
  fmtClock,
} from "@/lib/arena/ui/constants";
import type { Conn } from "../arena/ArenaClient";

const PHASE_LABEL = { lobby: "待機中", playing: "対戦中", result: "結果発表" } as const;
const CONN_LABEL: Record<Conn, string> = {
  connecting: "接続中",
  live: "LIVE",
  reconnecting: "再接続中",
  error: "切断",
};

interface Props {
  snapshot: Snapshot;
  now: number;
  conn: Conn;
  me: PlayerPublic | null;
  myPiece: PublicPiece | null;
  error: string;
  joined: boolean;
  loadoutSent: boolean;
  onLoadout: (attr: Attr | undefined) => void;
  onDir: (dir: Dir) => void;
  onRejoin: () => void;
  onLeave: () => void;
  onOpenJoin: () => void;
  spectate?: boolean;
}

const slotLabel = (p: PlayerPublic) =>
  p.team && p.slot !== null ? `${TEAM_LABEL[p.team]}${p.slot + 1}` : p.id;

const displayName = (p: PlayerPublic) => p.name || p.id;

const sec = (ms: number) => Math.max(0, Math.ceil(ms / 1000));

function Hits({ hits, dead }: { hits: Attr[]; dead: boolean }) {
  return (
    <span className={`a-hits ${dead ? "dead" : ""}`}>
      {ATTR_ORDER.map((a) => (
        <span key={a} className={`a-chip ${a} ${hits.includes(a) ? "on" : ""}`}>
          {ATTR_SHORT[a]}
        </span>
      ))}
    </span>
  );
}

function LoadoutPicker({
  piece,
  sent,
  onLoadout,
}: {
  piece: PublicPiece;
  sent: boolean;
  onLoadout: (attr: Attr | undefined) => void;
}) {
  const [attr, setAttr] = useState<Attr | null>(null);
  const curA = attr ?? piece.attr;
  return (
    <div className="a-loadout">
      <h4>復活時の変更（1回だけ）</h4>
      {sent ? (
        <p className="a-hint">変更を予約しました。次の復活に反映されます。</p>
      ) : (
        <>
          <div className="a-seg">
            {ATTR_ORDER.map((a) => (
              <button key={a} type="button" className={curA === a ? "on" : ""} onClick={() => setAttr(a)}>
                {ATTR_LABEL[a]}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="a-primary"
            disabled={attr === null}
            onClick={() => onLoadout(attr ?? undefined)}
          >
            変更を予約
          </button>
        </>
      )}
    </div>
  );
}

function DirPad({
  dir,
  attr,
  onDir,
}: {
  dir: Dir | null;
  attr: Attr | null;
  onDir: (d: Dir) => void;
}) {
  const cells: Array<{ dx: number; dy: number; label: string; title: string }> = [
    { dx: -1, dy: -1, label: "↖", title: "左上" },
    { dx: 0, dy: -1, label: "↑", title: "上" },
    { dx: 1, dy: -1, label: "↗", title: "右上" },
    { dx: -1, dy: 0, label: "←", title: "左" },
    { dx: 1, dy: 0, label: "→", title: "右" },
    { dx: -1, dy: 1, label: "↙", title: "左下" },
    { dx: 0, dy: 1, label: "↓", title: "下" },
    { dx: 1, dy: 1, label: "↘", title: "右下" },
  ];
  const buttons = cells.map(({ dx, dy, label, title }) => {
    const on = dir ? dir.dx === dx && dir.dy === dy : false;
    return (
      <button
        key={`${dx},${dy}`}
        type="button"
        className={on ? "on" : ""}
        title={title}
        aria-label={title}
        aria-pressed={on}
        onClick={() => onDir({ dx, dy })}
      >
        {label}
      </button>
    );
  });
  return (
    <div className="a-pad" role="group" aria-label="進む方向">
      {buttons.slice(0, 4)}
      {/* 中央は停止ボタンではなく、止まれないことの表示 */}
      <span className="a-pad-mid" title="向きは変えるまで保持（その場では止まれません）" aria-hidden="true">
        {attr ? ATTR_SHORT[attr] : "–"}
      </span>
      {buttons.slice(4)}
    </div>
  );
}

export default function ArenaHud({
  snapshot,
  now,
  conn,
  me,
  myPiece,
  error,
  joined,
  loadoutSent,
  onLoadout,
  onDir,
  onRejoin,
  onLeave,
  onOpenJoin,
  spectate = false,
}: Props) {
  const { players, scores, phase, phaseEndsAt, events, kings, result } = snapshot;
  const remain = phaseEndsAt !== null ? phaseEndsAt - now : null;
  const npcCount = players.filter((p) => p.npc || p.bot).length;

  const mvp = result?.mvp ? (players.find((p) => p.id === result.mvp) ?? null) : null;
  const logs = events.slice(-6);

  const seated = !!me && me.team !== null && me.slot !== null;
  const dead = !!myPiece && myPiece.dead;
  const idle = !!me && (me.status === "away" || me.status === "left");
  const waiting = !!me && me.status === "waiting";

  return (
    <>
      <header className="a-top">
        <div className="a-score" style={{ ["--c" as string]: TEAM_COLOR.A }}>
          <span>緑</span>
          <b>{scores.A}</b>
          <Hits hits={kings.A.hits} dead={kings.A.dead} />
        </div>
        <div className="a-center">
          <span className="a-phase">
            {PHASE_LABEL[phase]}
            {phase !== "lobby" ? ` R${snapshot.round}` : ""}
          </span>
          <span className="a-clock">{remain !== null ? fmtClock(remain) : "--:--"}</span>
        </div>
        <div className="a-score" style={{ ["--c" as string]: TEAM_COLOR.B }}>
          <Hits hits={kings.B.hits} dead={kings.B.dead} />
          <b>{scores.B}</b>
          <span>紫</span>
        </div>
        {npcCount > 0 && <span className="a-npc-count">NPC {npcCount}</span>}
        <span className={`a-conn ${conn}`}>{CONN_LABEL[conn]}</span>
      </header>

      {error && (
        <div className="a-toast" role="alert">
          {error}
        </div>
      )}

      <div className="a-dock" role="group" aria-label="自分の状態と操作">
        <div className="a-dock-status">
          <span className="a-dock-title">
            {spectate ? "観戦" : "あなた"}{" "}
            {me && <b className="a-myname">{displayName(me)}</b>}{" "}
            {seated && me?.team && (
              <small style={{ color: TEAM_COLOR[me.team] }}>{slotLabel(me)}</small>
            )}
          </span>
          {!joined && (
            <span className="a-hint">
              {spectate
                ? "観戦専用ビューです。属性は見えず、操作もできません。"
                : "観戦中です。属性は見えません。"}
            </span>
          )}
          {joined && idle && <span className="a-hint">休止中です。駒は撤収されました。</span>}
          {joined && waiting && (
            <span className="a-hint">満員のため待機中です。枠が空くと自動で参戦します。</span>
          )}
          {joined && seated && !myPiece && !me?.royal && (
            <span className="a-hint">
              {phase === "result" ? "次のラウンドから参戦します。" : "駒を配置しています…"}
            </span>
          )}
          {joined && seated && myPiece && (
            <>
              <span className="a-mypiece">
                {myPiece.attr ? ATTR_LABEL[myPiece.attr] : "属性不明"}
              </span>
              {dead ? (
                <span className="a-dead">
                  復活待ち {sec((myPiece.deadUntil ?? now) - now)} 秒
                </span>
              ) : (
                <span className="a-dock-timers">
                  {(myPiece.boostedUntil ?? 0) > now && (
                    <span>加速 {sec((myPiece.boostedUntil ?? 0) - now)}秒</span>
                  )}
                  {myPiece.protectedUntil > now && (
                    <span>保護 {sec(myPiece.protectedUntil - now)}s</span>
                  )}
                  {myPiece.readyAt > now && (
                    <span className="cd">次まで {((myPiece.readyAt - now) / 1000).toFixed(1)}s</span>
                  )}
                  {myPiece.protectedUntil <= now && myPiece.readyAt <= now && <span>行動可能</span>}
                </span>
              )}
            </>
          )}
        </div>

        <div className="a-dock-controls">
          {!joined && (
            <button type="button" className="a-primary" onClick={onOpenJoin}>
              {spectate ? "参加する（/arena）" : "参加する"}
            </button>
          )}
          {joined && idle && (
            <button type="button" className="a-primary" onClick={onRejoin}>
              復帰する
            </button>
          )}
          {joined && seated && me?.royal && me.team && (
            <span className="a-hint">
              👑 王様です。
              {phase === "playing"
                ? "隣のマスをタップして移動。味方を食べると加速します。"
                : "開始まで待機中です。"}
              {(snapshot.kings[me.team].readyAt ?? 0) > now &&
                ` 次の移動まで ${(((snapshot.kings[me.team].readyAt ?? 0) - now) / 1000).toFixed(1)} 秒`}
            </span>
          )}
          {joined && seated && myPiece && dead && (
            <LoadoutPicker piece={myPiece} sent={loadoutSent} onLoadout={onLoadout} />
          )}
          {joined && seated && myPiece && !dead && phase === "playing" && (
            <DirPad
              dir={
                myPiece.dir && me?.team === "B"
                  ? { dx: -myPiece.dir.dx, dy: -myPiece.dir.dy }
                  : myPiece.dir
              }
              attr={myPiece.attr}
              onDir={(d) => onDir(me?.team === "B" ? { dx: -d.dx, dy: -d.dy } : d)}
            />
          )}
          {joined && (
            <button type="button" className="a-ghost" onClick={onLeave}>
              退出
            </button>
          )}
        </div>
      </div>

      <ul className="a-log">
        {logs.map((e) => (
          <li key={e.id} style={e.team ? { borderLeftColor: TEAM_COLOR[e.team] } : undefined}>
            {e.text}
          </li>
        ))}
      </ul>

      {phase === "result" && result && (
        <div className="a-overlay result">
          <div className="a-card">
            <h2>
              {result.winner === "draw" ? "引き分け" : `${TEAM_LABEL[result.winner]}チームの勝利`}
              {me?.team && result.winner !== "draw" && (
                <small>{me.team === result.winner ? "  勝ち" : "  負け"}</small>
              )}
            </h2>
            <p className="a-hint">決め手: {REASON_LABEL[result.reason]}</p>
            <div className="a-final">
              <span style={{ color: TEAM_COLOR.A }}>緑 {scores.A}</span>
              <span>-</span>
              <span style={{ color: TEAM_COLOR.B }}>{scores.B} 紫</span>
            </div>
            <p>
              MVP:{" "}
              {mvp ? (
                <b style={{ color: mvp.team ? TEAM_COLOR[mvp.team] : undefined }}>
                  {displayName(mvp)}（{slotLabel(mvp)}: {mvp.stats.kills}撃破 / 王被弾{mvp.stats.kingHits} / 王撃破{mvp.stats.kingKills}）
                </b>
              ) : (
                "なし"
              )}
            </p>
            <p className="a-next">次のラウンドまで {remain !== null ? sec(remain) : "-"} 秒</p>
          </div>
        </div>
      )}

      {phase === "lobby" && (
        <div className="a-overlay light">
          <div className="a-card">
            <h2>対戦相手を待っています</h2>
            {remain !== null && <p>開始まで {sec(remain)} 秒</p>}
          </div>
        </div>
      )}
    </>
  );
}
