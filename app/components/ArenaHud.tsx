"use client";

import { useState } from "react";
import type { Attr, PlayerPublic, PublicPiece, Snapshot } from "@/lib/arena/types";
import {
  ATTR_LABEL,
  ATTR_ORDER,
  ATTR_SHORT,
  TEAM_COLOR,
  TEAM_LABEL,
} from "@/lib/arena/ui/constants";
import type { Conn } from "../arena/ArenaClient";

const PHASE_LABEL = { lobby: "待機中", playing: "対戦中", result: "結果発表" } as const;
const CONN_LABEL: Record<Exclude<Conn, "live">, string> = {
  connecting: "接続中",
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
  loadoutAttr: Attr | null;
  /** クールタイム明けに実行する移動先を予約済みか */
  queued: boolean;
  onLoadout: (attr: Attr | undefined) => void;
  onRejoin: () => void;
  /** 席を空けて観戦に切り替える（参加ダイアログは出さない） */
  onSpectate: () => void;
  onNextGame: () => void;
  onOpenJoin: () => void;
  spectate?: boolean;
  /** 観戦中（操作できない状態）か。画面の枠とバッジの表示に使う */
  spectating?: boolean;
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
  pending,
  onLoadout,
}: {
  piece: PublicPiece;
  pending: Attr | null;
  onLoadout: (attr: Attr | undefined) => void;
}) {
  const [attr, setAttr] = useState<Attr | null>(pending);
  const curA = attr ?? piece.attr;
  return (
    <div className="a-loadout">
      <h4>復活時の変更</h4>
      <p className="a-hint">
        {pending
          ? `予約中: ${ATTR_LABEL[pending]}（選ぶとすぐ変更、復活まで何度でも可）`
          : "属性を選ぶと予約されます（復活まで何度でも変更できます）"}
      </p>
      <div className="a-seg">
        {ATTR_ORDER.map((a) => (
          <button key={a} type="button"
            className={`${curA === a ? "on" : ""} ${a}`.trim()}
            onClick={() => {
              setAttr(a);
              onLoadout(a);
            }}>
            {ATTR_LABEL[a]}
          </button>
        ))}
      </div>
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
  loadoutAttr,
  queued,
  onLoadout,
  onRejoin,
  onSpectate,
  onNextGame,
  onOpenJoin,
  spectate = false,
  spectating = false,
}: Props) {
  const { players, phase, phaseEndsAt, events, kings, result } = snapshot;
  const remain = phaseEndsAt !== null ? phaseEndsAt - now : null;
  const npcCount = players.filter((p) => p.npc || p.bot).length;

  const attackers = result?.attackers ?? [];
  const logs = events.slice(-6);

  const seated = !!me && me.team !== null && me.slot !== null;
  const dead = !!myPiece && myPiece.dead;
  const idle = !!me && (me.status === "away" || me.status === "left");
  const waiting = !!me && me.status === "waiting";

  return (
    <>
      <header className="a-top">
        <div className="a-team" style={{ ["--c" as string]: TEAM_COLOR.A }}>
          <span>赤</span>
          <Hits hits={kings.A.hits} dead={kings.A.dead} />
        </div>
        <div className="a-center">
          <span className="a-phase">
            {PHASE_LABEL[phase]}
            {phase !== "lobby" ? ` R${snapshot.round}` : ""}
          </span>
          {spectating && <span className="a-spectate-badge">観戦中</span>}
        </div>
        <div className="a-team" style={{ ["--c" as string]: TEAM_COLOR.B }}>
          <Hits hits={kings.B.hits} dead={kings.B.dead} />
          <span>白</span>
        </div>
        <div className="a-meta">
          {npcCount > 0 && <span className="a-npc-count">COM {npcCount}</span>}
          {conn !== "live" && (
            <span className={`a-conn ${conn}`}>{CONN_LABEL[conn]}</span>
          )}
        </div>
      </header>

      {error && (
        <div className="a-toast" role="alert">
          {error}
        </div>
      )}

      <div className="a-dock" role="group" aria-label="自分の状態と操作">
        <div className="a-dock-status">
          <span className="a-dock-title">
            {spectating || !joined || idle ? "観戦" : "あなた"}{" "}
            {me && <b className="a-myname">{displayName(me)}</b>}{" "}
            {seated && me?.team && (
              <small style={{ color: TEAM_COLOR[me.team] }}>{slotLabel(me)}</small>
            )}
          </span>
          {joined && idle && (
            <span className="a-hint">
              放置のため観戦中です。復帰すると試合に戻れます。
            </span>
          )}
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
                    <span className="cd">
                      次まで {((myPiece.readyAt - now) / 1000).toFixed(1)}s
                      {queued && "・移動先を予約"}
                    </span>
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
                ? "王様をタップしてから移動先をタップ。味方を食べると加速します。"
                : "開始まで待機中です。"}
              {(snapshot.kings[me.team].readyAt ?? 0) > now &&
                ` 次の移動まで ${(((snapshot.kings[me.team].readyAt ?? 0) - now) / 1000).toFixed(1)} 秒${
                  queued ? "（移動先を予約）" : ""
                }`}
            </span>
          )}
          {joined && seated && myPiece && dead && (
            <LoadoutPicker piece={myPiece} pending={loadoutAttr} onLoadout={onLoadout} />
          )}
          {joined && seated && myPiece && !dead && phase === "playing" && (
            <span className="a-hint">
              {queued
                ? "クールタイム明けに予約したマスへ移動します。駒をタップすると取り消せます。"
                : "自分の駒をタップしてから、移動先をタップ（クールタイム中でも予約できます）"}
            </span>
          )}
          {joined && (
            <button type="button" className="a-ghost" onClick={onSpectate}>
              観戦する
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
              {result.reason === "noPlayers"
                ? "プレイヤーがいなくなったため終了"
                : result.winner === "draw"
                  ? "引き分け"
                  : `${TEAM_LABEL[result.winner]}チームの勝利`}
              {me?.team && result.winner !== "draw" && (
                <small>{me.team === result.winner ? "  勝ち" : "  負け"}</small>
              )}
            </h2>
            {result.reason === "noPlayers" && (
              <p className="a-hint">
                対戦中の人間が全員いなくなったため、ラウンドを終了しました。
              </p>
            )}
            {result.reason === "timeout" && result.winner === "draw" && (
              <p className="a-hint">制限時間が来たため、引き分けで終了しました。</p>
            )}
            {result.winner !== "draw" && attackers.length > 0 && (
              <div className="a-attackers">
                <p className="a-hint">
                  {TEAM_LABEL[result.winner === "A" ? "B" : "A"]}チームの王を撃破した3人
                </p>
                <ul>
                  {attackers.map(({ attr, by }) => {
                    const p = players.find((x) => x.id === by) ?? null;
                    return (
                      <li key={attr}>
                        <span className={`a-chip ${attr} on`}>{ATTR_SHORT[attr]}</span>
                        <span>{p ? displayName(p) : by}</span>
                        {p && <small>{slotLabel(p)}</small>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            <p className="a-next">次のラウンドまで {remain !== null ? sec(remain) : "-"} 秒</p>
            {joined && (
              <div className="a-actions">
                <button type="button" className="a-primary" onClick={onNextGame}>
                  次のゲーム
                </button>
                <button type="button" className="a-ghost" onClick={onSpectate}>
                  観戦する
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {phase === "lobby" && (
        <div className="a-overlay light">
          <div className="a-card">
            <h2>
              {spectating
                ? "観戦中　ゲーム開始を待っています"
                : "対戦相手を待っています"}
            </h2>
            {remain !== null && <p>開始まで {sec(remain)} 秒</p>}
          </div>
        </div>
      )}
    </>
  );
}
