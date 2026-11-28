"use client";

import { useEffect, useRef } from "react";
import type { PublicPiece, Snapshot, TeamId } from "@/lib/arena/types";
import {
  ATTR_ORDER,
  ATTR_SHORT,
  COOLDOWN_MS,
  SLOTS_PER_TEAM,
  TEAM_COLOR,
  TEAM_DARK,
  TYPE_LABEL,
  slotCell,
} from "@/lib/arena/ui/constants";

interface Props {
  snapshot: Snapshot;
  /** serverNow - Date.now()（ms） */
  clockOffset: number;
  myTeam: TeamId | null;
  mySlot: number | null;
  selected: boolean;
  targets: Array<[number, number]>;
  onTileClick: (x: number, y: number) => void;
}

const isEnemyKingCell = (snap: Snapshot, team: TeamId, x: number, y: number) => {
  const k = snap.kings[team === "A" ? "B" : "A"];
  return k.x === x && k.y === y;
};

const ATTR_COLOR = { G: "#c0392b", C: "#2e8b57", P: "#2f6fc0" } as const;

/** 盤全体を 1 枚の canvas に収めて描く（カメラなし） */
export default function BoardCanvas(props: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const live = useRef(props);
  live.current = props;
  const size = useRef({ w: 0, h: 0, dpr: 1 });
  const shown = useRef(new Map<string, { x: number; y: number }>());

  useEffect(() => {
    const wrap = wrapRef.current!;
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    let raf = 0;
    let last = performance.now();

    const resize = () => {
      const r = wrap.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      size.current = { w: r.width, h: r.height, dpr };
      canvas.width = Math.max(1, Math.round(r.width * dpr));
      canvas.height = Math.max(1, Math.round(r.height * dpr));
      canvas.style.width = `${r.width}px`;
      canvas.style.height = `${r.height}px`;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const onClick = (e: PointerEvent) => {
      const { snapshot: snap } = live.current;
      const r = canvas.getBoundingClientRect();
      const tx = Math.floor(((e.clientX - r.left) / r.width) * snap.board.w);
      const ty = Math.floor(((e.clientY - r.top) / r.height) * snap.board.h);
      if (tx >= 0 && tx < snap.board.w && ty >= 0 && ty < snap.board.h) {
        live.current.onTileClick(tx, ty);
      }
    };
    canvas.addEventListener("pointerup", onClick);

    const drawBoard = (w: number, h: number, t: number) => {
      ctx.fillStyle = "#10172c";
      ctx.fillRect(0, 0, w * t, h * t);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          if ((x + y) % 2 === 0) {
            ctx.fillStyle = "rgba(255,255,255,0.03)";
            ctx.fillRect(x * t, y * t, t, t);
          }
        }
      }
      // スポーン帯（A=青は下 2 行、B=赤は上 2 行）と枠
      ctx.fillStyle = "rgba(255,95,126,0.12)";
      ctx.fillRect(0, 0, w * t, 2 * t);
      ctx.fillStyle = "rgba(79,134,255,0.12)";
      ctx.fillRect(0, (h - 2) * t, w * t, 2 * t);
      for (const team of ["A", "B"] as TeamId[]) {
        ctx.strokeStyle = team === "A" ? "rgba(79,134,255,0.35)" : "rgba(255,95,126,0.35)";
        ctx.lineWidth = 1;
        for (let i = 0; i < SLOTS_PER_TEAM; i += 1) {
          const [sx, sy] = slotCell(team, i, h);
          ctx.strokeRect(sx * t + 2.5, sy * t + 2.5, t - 5, t - 5);
        }
      }
      ctx.strokeStyle = "rgba(255,209,102,0.25)";
      ctx.lineWidth = 2;
      ctx.setLineDash([10, 8]);
      ctx.beginPath();
      ctx.moveTo(0, (h / 2) * t);
      ctx.lineTo(w * t, (h / 2) * t);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = "rgba(143,154,184,0.18)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x <= w; x += 1) {
        ctx.moveTo(x * t + 0.5, 0);
        ctx.lineTo(x * t + 0.5, h * t);
      }
      for (let y = 0; y <= h; y += 1) {
        ctx.moveTo(0, y * t + 0.5);
        ctx.lineTo(w * t, y * t + 0.5);
      }
      ctx.stroke();
    };

    const drawKing = (snap: Snapshot, team: TeamId, t: number) => {
      const k = snap.kings[team];
      const px = k.x * t;
      const py = k.y * t;
      ctx.fillStyle = k.dead ? "#4a4f60" : TEAM_DARK[team];
      ctx.fillRect(px + 1, py + 1, t - 2, t - 2);
      ctx.lineWidth = Math.max(2, t * 0.06);
      ctx.strokeStyle = k.dead ? "#6b7288" : TEAM_COLOR[team];
      ctx.strokeRect(px + 2, py + 2, t - 4, t - 4);
      ctx.fillStyle = "#ffd166";
      ctx.font = `bold ${Math.round(t * 0.42)}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(k.dead ? "✕" : "王", px + t / 2, py + t * 0.36);
      // 被弾 3 スロット
      const r = t * 0.12;
      ATTR_ORDER.forEach((a, i) => {
        const cx = px + t * (0.22 + 0.28 * i);
        const cy = py + t * 0.78;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        const on = k.hits.includes(a);
        ctx.fillStyle = on ? ATTR_COLOR[a] : "rgba(255,255,255,0.12)";
        ctx.fill();
        if (on && t >= 26) {
          ctx.fillStyle = "#fff";
          ctx.font = `bold ${Math.round(t * 0.16)}px sans-serif`;
          ctx.fillText(ATTR_SHORT[a], cx, cy + 0.5);
        }
      });
    };

    const drawPiece = (p: PublicPiece, px: number, py: number, t: number, now: number, mine: boolean) => {
      const cx = px + t / 2;
      const cy = py + t / 2;
      const r = t * 0.38;
      const remaining = p.readyAt - now;
      const stunned = remaining > COOLDOWN_MS[p.type];
      const prot = p.protectedUntil > now;
      ctx.save();
      if (prot) ctx.globalAlpha = 0.45 + 0.4 * Math.abs(Math.sin(now / 150));
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = stunned ? "#6b7288" : TEAM_COLOR[p.team];
      ctx.fill();
      ctx.lineWidth = Math.max(1, t * 0.05);
      ctx.strokeStyle = TEAM_DARK[p.team];
      ctx.stroke();
      if (mine) {
        ctx.beginPath();
        ctx.arc(cx, cy, r + t * 0.05, 0, Math.PI * 2);
        ctx.lineWidth = Math.max(2, t * 0.08);
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
      }
      ctx.restore();
      if (remaining > 0 && !stunned) {
        const frac = Math.min(1, remaining / COOLDOWN_MS[p.type]);
        ctx.beginPath();
        ctx.arc(cx, cy, r + t * 0.12, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
        ctx.lineWidth = Math.max(2, t * 0.06);
        ctx.strokeStyle = "#ffd166";
        ctx.stroke();
      }
      ctx.fillStyle = "#fff";
      ctx.font = `bold ${Math.round(t * 0.4)}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(TYPE_LABEL[p.type], cx, cy + t * 0.03);
      if (p.attr) {
        const bx = cx + r * 0.78;
        const by = cy + r * 0.78;
        ctx.beginPath();
        ctx.arc(bx, by, t * 0.17, 0, Math.PI * 2);
        ctx.fillStyle = p.revealed ? "#ffd166" : "#e9edf9";
        ctx.fill();
        ctx.fillStyle = "#1a1d2b";
        ctx.font = `bold ${Math.round(t * 0.21)}px sans-serif`;
        ctx.fillText(ATTR_SHORT[p.attr], bx, by + t * 0.01);
      }
      if (mine) {
        ctx.fillStyle = "#fff";
        ctx.font = `bold ${Math.max(8, Math.round(t * 0.2))}px sans-serif`;
        ctx.fillText("YOU", cx, py + t * 0.08);
      }
    };

    const frame = (nowPerf: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(100, nowPerf - last);
      last = nowPerf;
      const { snapshot: snap, clockOffset: off, myTeam, mySlot, selected, targets } = live.current;
      const { w: vw, h: vh, dpr } = size.current;
      if (vw <= 0 || vh <= 0) return;
      const { w, h } = snap.board;
      const t = Math.min(vw / w, vh / h);
      const now = Date.now() + off;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, vw, vh);
      ctx.save();
      ctx.translate((vw - w * t) / 2, (vh - h * t) / 2);
      drawBoard(w, h, t);
      drawKing(snap, "A", t);
      drawKing(snap, "B", t);

      // 移動可能マス（敵王マスは「犠牲」表示）
      for (const [x, y] of targets) {
        const king = myTeam !== null && isEnemyKingCell(snap, myTeam, x, y);
        ctx.fillStyle = king ? "rgba(255,80,80,0.35)" : "rgba(255,255,255,0.2)";
        ctx.strokeStyle = king ? "rgba(255,120,120,0.9)" : "rgba(255,255,255,0.55)";
        ctx.lineWidth = king ? 2 : 1;
        ctx.fillRect(x * t + 1, y * t + 1, t - 2, t - 2);
        ctx.strokeRect(x * t + 1.5, y * t + 1.5, t - 3, t - 3);
        if (king && t >= 20) {
          ctx.fillStyle = "#ffdede";
          ctx.font = `bold ${Math.round(t * 0.2)}px sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText("犠牲", x * t + t / 2, y * t + t * 0.2);
        }
      }

      // 復活待ち: 自分の枠を点滅
      const mine = snap.you ? snap.pieces.find((p) => p.owner === snap.you) : undefined;
      if (mine && mine.dead && myTeam && mySlot !== null) {
        const [sx, sy] = slotCell(myTeam, mySlot, h);
        const a = 0.35 + 0.45 * Math.abs(Math.sin(now / 250));
        ctx.strokeStyle = `rgba(255,255,255,${a})`;
        ctx.fillStyle = `rgba(255,255,255,${a * 0.25})`;
        ctx.lineWidth = 3;
        ctx.fillRect(sx * t + 1, sy * t + 1, t - 2, t - 2);
        ctx.strokeRect(sx * t + 2, sy * t + 2, t - 4, t - 4);
        const sec = Math.max(0, Math.ceil(((mine.deadUntil ?? now) - now) / 1000));
        ctx.fillStyle = "#fff";
        ctx.font = `bold ${Math.round(t * 0.45)}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(sec), sx * t + t / 2, sy * t + t / 2);
      }

      // 駒（表示位置を ~80ms で追従）
      const k = 1 - Math.exp(-dt / 70);
      const seen = shown.current;
      let own: PublicPiece | null = null;
      for (const p of snap.pieces) {
        if (p.dead) continue;
        let s = seen.get(p.id);
        if (!s || Math.abs(s.x - p.x) > 8 || Math.abs(s.y - p.y) > 8) {
          s = { x: p.x, y: p.y };
          seen.set(p.id, s);
        } else {
          s.x += (p.x - s.x) * k;
          s.y += (p.y - s.y) * k;
        }
        if (snap.you && p.owner === snap.you) {
          own = p;
          continue;
        }
        drawPiece(p, s.x * t, s.y * t, t, now, false);
      }
      if (own) {
        const s = seen.get(own.id)!;
        drawPiece(own, s.x * t, s.y * t, t, now, true);
        if (selected) {
          ctx.strokeStyle = "#ffd166";
          ctx.lineWidth = 3;
          ctx.strokeRect(s.x * t + 1.5, s.y * t + 1.5, t - 3, t - 3);
        }
      }
      if (seen.size > snap.pieces.length + 64) {
        const ids = new Set(snap.pieces.map((p) => p.id));
        for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
      }
      ctx.restore();
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener("pointerup", onClick);
    };
  }, []);

  const { w, h } = props.snapshot.board;
  return (
    <div className="arena-board-box">
      <div ref={wrapRef} className="arena-board" style={{ aspectRatio: `${w} / ${h}`, ["--ar" as string]: w / h }}>
        <canvas ref={canvasRef} className="arena-canvas" />
      </div>
    </div>
  );
}
