"use client";

import { useEffect, useRef } from "react";
import type { PublicPiece, Snapshot, TeamId } from "@/lib/arena/types";
import {
  ATTR_ORDER,
  COOLDOWN_MS,
  TEAM_COLOR,
  TEAM_DARK,
} from "@/lib/arena/ui/constants";

interface Props {
  snapshot: Snapshot;
  /** serverNow - Date.now()（ms） */
  clockOffset: number;
  myTeam: TeamId | null;
  controlKing?: boolean;
  selected: boolean;
  targets: Array<[number, number]>;
  /** クールタイム明けに移動する予約マス */
  queuedAt?: [number, number] | null;
  onTileClick: (x: number, y: number) => void;
}

const HANDS = { G: "gu", C: "choki", P: "pa" } as const;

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
    const images = new Map<string, HTMLImageElement>();
    for (const name of [...Object.values(HANDS), "king"]) {
      const image = new Image();
      image.src = `/pieces/enamel-${name}.webp`;
      images.set(name, image);
    }
    /** 盤の下側にいるチーム（自分。観戦時は A） */
    const bottomTeam = (): TeamId => live.current.myTeam ?? "A";

    const drawHand = (name: string, x: number, y: number, size: number, flip = false) => {
      const image = images.get(name);
      if (!image?.complete || !image.naturalWidth) return;
      if (!flip) {
        ctx.drawImage(image, x, y, size, size);
        return;
      }
      // 相手側の駒は手の向きを反転させて、そのチームの側を向かせる
      ctx.save();
      ctx.translate(x + size / 2, y + size / 2);
      ctx.rotate(Math.PI);
      ctx.drawImage(image, -size / 2, -size / 2, size, size);
      ctx.restore();
    };
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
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

    const down = { x: 0, y: 0, id: -1 };
    const onPointerDown = (e: PointerEvent) => {
      down.x = e.clientX;
      down.y = e.clientY;
      down.id = e.pointerId;
    };
    const onClick = (e: PointerEvent) => {
      // 指を滑らせた（スクロール・ドラッグ）ときはマスの選択にしない
      if (e.pointerId !== down.id) return;
      if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 12) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const { snapshot: snap } = live.current;
      const r = canvas.getBoundingClientRect();
      const t = Math.min(r.width / snap.board.w, r.height / snap.board.h);
      const col = Math.floor((e.clientX - r.left - (r.width - snap.board.w * t) / 2) / t);
      const row = Math.floor((e.clientY - r.top - (r.height - snap.board.h * t) / 2) / t);
      const reverse = live.current.myTeam === "B";
      const tx = reverse ? snap.board.w - 1 - col : col;
      const ty = reverse ? snap.board.h - 1 - row : row;
      if (tx >= 0 && tx < snap.board.w && ty >= 0 && ty < snap.board.h) {
        live.current.onTileClick(tx, ty);
      }
    };
    const onPointerCancel = () => {
      down.id = -1;
    };
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointerup", onClick);
    canvas.addEventListener("pointercancel", onPointerCancel);

    const drawBoard = (w: number, h: number, t: number) => {
      ctx.fillStyle = "#0b2233";
      ctx.fillRect(0, 0, w * t, h * t);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          if ((x + y) % 2 === 0) {
            ctx.fillStyle = "rgba(56,182,240,0.06)";
            ctx.fillRect(x * t, y * t, t, t);
          }
        }
      }
      const reverse = live.current.myTeam === "B";
      ctx.fillStyle = reverse ? "rgba(219, 52, 72, 0.24)" : "rgba(243, 247, 255, 0.16)";
      ctx.fillRect(0, 0, w * t, 3 * t);
      ctx.fillStyle = reverse ? "rgba(243, 247, 255, 0.16)" : "rgba(219, 52, 72, 0.24)";
      ctx.fillRect(0, (h - 3) * t, w * t, 3 * t);
      ctx.strokeStyle = "rgba(120,200,240,0.22)";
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

    const viewX = (snap: Snapshot, x: number) => live.current.myTeam === "B" ? snap.board.w - 1 - x : x;
    const viewY = (snap: Snapshot, y: number) => live.current.myTeam === "B" ? snap.board.h - 1 - y : y;

    const drawYou = (x: number, y: number, t: number) => {
      ctx.save();
      ctx.font = `bold ${Math.max(9, Math.round(t * 0.2))}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#101323";
      ctx.fillRect(x - t * 0.27, y - t * 0.12, t * 0.54, t * 0.24);
      ctx.fillStyle = "#ffe28a";
      ctx.fillText("自分", x, y);
      ctx.restore();
    };

    const drawKing = (snap: Snapshot, team: TeamId, t: number) => {
      const k = snap.kings[team];
      const px = viewX(snap, k.x) * t;
      const py = viewY(snap, k.y) * t;
      const controlled = live.current.controlKing && live.current.myTeam === team;
      const boosted = (k.boostedUntil ?? 0) > Date.now() + live.current.clockOffset;
      const plate = ctx.createLinearGradient(px, py, px, py + t);
      plate.addColorStop(0, TEAM_COLOR[team]);
      plate.addColorStop(1, TEAM_DARK[team]);
      ctx.fillStyle = k.dead ? "#4a4f60" : plate;
      ctx.fillRect(px + 1, py + 1, t - 2, t - 2);
      ctx.lineWidth = Math.max(2, t * 0.06);
      ctx.strokeStyle = k.dead ? "#6b7288" : TEAM_COLOR[team];
      ctx.strokeRect(px + 2, py + 2, t - 4, t - 4);
      if (boosted || controlled) {
        ctx.strokeStyle = boosted || live.current.selected ? "#ffdc69" : "#fff";
        ctx.lineWidth = Math.max(2, t * 0.045);
        ctx.strokeRect(px + 4, py + 4, t - 8, t - 8);
        if (controlled) drawYou(px + t / 2, py + t * 0.9, t);
      }
      ctx.fillStyle = "#ffd166";
      ctx.font = `bold ${Math.round(t * 0.42)}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      if (k.dead) ctx.fillText("✕", px + t / 2, py + t * 0.36);
      else drawHand("king", px + t * 0.19, py + t * 0.03, t * 0.62, team !== bottomTeam());
      ATTR_ORDER.forEach((attr, i) => {
        const x = px + t * (0.09 + i * 0.28);
        const y = py + t * 0.67;
        const hit = k.hits.includes(attr);
        ctx.save();
        ctx.fillStyle = hit ? "#535962" : "#f8e4a6";
        ctx.fillRect(x, y, t * 0.26, t * 0.26);
        if (hit) {
          ctx.filter = "grayscale(1)";
          ctx.globalAlpha = 0.33;
        }
        drawHand(HANDS[attr], x, y, t * 0.26);
        ctx.restore();
      });
    };

    const drawPiece = (p: PublicPiece, px: number, py: number, t: number, now: number, mine: boolean, npc = false, trait?: string) => {
      const cx = px + t / 2;
      const cy = py + t / 2;
      const r = t * 0.38;
      const remaining = p.readyAt - now;
      const stunned = remaining > COOLDOWN_MS;
      const prot = p.protectedUntil > now;
      ctx.save();
      if (prot) ctx.globalAlpha = 0.45 + 0.4 * Math.abs(Math.sin(now / 150));
      const plate = ctx.createLinearGradient(cx, cy - r, cx, cy + r);
      plate.addColorStop(0, TEAM_COLOR[p.team]);
      plate.addColorStop(1, TEAM_DARK[p.team]);
      ctx.fillStyle = plate;
      ctx.fillRect(cx - r, cy - r, 2 * r, 2 * r);
      ctx.lineWidth = Math.max(1, t * 0.035);
      ctx.strokeStyle = TEAM_DARK[p.team];
      ctx.strokeRect(cx - r, cy - r, 2 * r, 2 * r);
      if (mine || npc) {
        const edge = r + t * 0.055;
        ctx.lineWidth = Math.max(1, t * (mine ? 0.055 : 0.025));
        ctx.strokeStyle = mine && live.current.selected ? "#ffe38b" : "#fff";
        if (npc) ctx.setLineDash([t * 0.09, t * 0.07]);
        ctx.strokeRect(cx - edge, cy - edge, 2 * edge, 2 * edge);
      }
      ctx.restore();
      if (remaining > 0 && !stunned) {
        const frac = Math.min(1, remaining / COOLDOWN_MS);
        ctx.beginPath();
        ctx.arc(cx, cy, r + t * 0.12, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
        ctx.lineWidth = Math.max(2, t * 0.06);
        ctx.strokeStyle = "#ffd166";
        ctx.stroke();
      }
      if (p.attr) {
        ctx.save();
        if (stunned) ctx.filter = "grayscale(1)";
        drawHand(HANDS[p.attr], cx - t * 0.36, cy - t * 0.36, t * 0.72, p.team !== bottomTeam());
        ctx.restore();
      }
      if ((p.boostedUntil ?? 0) > now) {
        const rotation = reducedMotion.matches ? 0 : now / 180;
        ctx.save();
        ctx.shadowColor = "#ffcb52";
        ctx.shadowBlur = 12;
        ctx.lineWidth = Math.max(2, t * 0.055);
        ctx.strokeStyle = "#fff293";
        ctx.setLineDash([t * 0.14, t * 0.09]);
        ctx.beginPath();
        ctx.arc(cx, cy, r + t * 0.08, rotation, rotation + Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      if (npc && trait) {
        // 性格（攻 / 守 / 狩 / 策 / 風）を駒の右下に出す
        ctx.save();
        ctx.font = `bold ${Math.max(7, Math.round(t * 0.2))}px sans-serif`;
        ctx.textAlign = "right";
        ctx.textBaseline = "alphabetic";
        ctx.lineWidth = Math.max(2, t * 0.04);
        ctx.strokeStyle = "rgba(0,0,0,0.55)";
        ctx.strokeText(trait, cx + r - t * 0.01, cy + r - t * 0.02);
        ctx.fillStyle = "#fff";
        ctx.fillText(trait, cx + r - t * 0.01, cy + r - t * 0.02);
        ctx.restore();
      }
      if (mine) {
        ctx.fillStyle = "#fff";
        ctx.font = `bold ${Math.max(8, Math.round(t * 0.2))}px sans-serif`;
        drawYou(cx, py + t * 0.9, t);
      }
    };

    const frame = (nowPerf: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(100, nowPerf - last);
      last = nowPerf;
      const { snapshot: snap, clockOffset: off, myTeam } = live.current;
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
      for (const [x, y] of live.current.targets) {
        const px = viewX(snap, x) * t;
        const py = viewY(snap, y) * t;
        ctx.fillStyle = "rgba(255,218,115,0.18)";
        ctx.fillRect(px, py, t, t);
        ctx.strokeStyle = "#ffe38b";
        ctx.lineWidth = 2;
        ctx.strokeRect(px + 2, py + 2, t - 4, t - 4);
      }
      const queued = live.current.queuedAt;
      if (queued) {
        const qx = viewX(snap, queued[0]) * t;
        const qy = viewY(snap, queued[1]) * t;
        const pulse = reducedMotion.matches ? 0.75 : 0.45 + 0.35 * Math.abs(Math.sin(now / 220));
        ctx.save();
        ctx.strokeStyle = `rgba(255, 227, 139, ${pulse})`;
        ctx.lineWidth = 3;
        ctx.setLineDash([t * 0.17, t * 0.1]);
        ctx.strokeRect(qx + 3, qy + 3, t - 6, t - 6);
        ctx.setLineDash([]);
        ctx.fillStyle = "#ffe38b";
        ctx.beginPath();
        ctx.arc(qx + t / 2, qy + t / 2, t * 0.12, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      drawKing(snap, "A", t);
      drawKing(snap, "B", t);

      // 復活待ち: 自分の枠を点滅
      const mine = snap.you ? snap.pieces.find((p) => p.owner === snap.you) : undefined;
      if (mine?.dead) {
        const sx = viewX(snap, mine.x);
        const sy = viewY(snap, mine.y);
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
      const npcOwners = new Set(snap.players.filter((p) => p.npc || p.bot).map((p) => p.id));
      const traits = new Map(snap.players.flatMap((p) => (p.trait ? [[p.id, p.trait] as const] : [])));
      let own: PublicPiece | null = null;
      for (const p of snap.pieces) {
        if (p.dead) { seen.delete(p.id); continue; }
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
        drawPiece(p, viewX(snap, s.x) * t, viewY(snap, s.y) * t, t, now, false, npcOwners.has(p.owner), traits.get(p.owner));
      }
      if (own) {
        const s = seen.get(own.id)!;
        const px = viewX(snap, s.x) * t;
        const py = viewY(snap, s.y) * t;
        drawPiece(own, px, py, t, now, true);

      }
      for (const event of snap.events) {
        if (event.x === undefined || event.y === undefined ||
            !["combat", "kinghit", "kingdown"].includes(event.kind)) continue;
        const progress = (now - event.at) / 850;
        if (progress < 0 || progress >= 1) continue;
        const x = (viewX(snap, event.x) + 0.5) * t;
        const y = (viewY(snap, event.y) + 0.5) * t;
        const phase = reducedMotion.matches ? 0.4 : progress;
        const color = event.effect === "tie" ? "#aaf2ff" :
          event.effect === "boost" || event.kind !== "combat" ? "#ffdc69" : "#ff794e";
        ctx.save();
        ctx.globalAlpha = 1 - progress;
        ctx.fillStyle = color;
        ctx.strokeStyle = color;
        ctx.shadowColor = color;
        ctx.shadowBlur = t * 0.32;
        ctx.lineWidth = Math.max(2, t * 0.07);
        ctx.beginPath();
        ctx.arc(x, y, t * (0.18 + phase * 0.9), 0, Math.PI * 2);
        ctx.stroke();
        for (let i = 0; i < 12; i += 1) {
          const theta = i * Math.PI / 6 + event.id;
          const d = t * (0.2 + phase * (i % 2 === 0 ? 1.2 : 0.8));
          ctx.beginPath();
          ctx.arc(x + Math.cos(theta) * d, y + Math.sin(theta) * d, t * 0.045, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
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
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointerup", onClick);
      canvas.removeEventListener("pointercancel", onPointerCancel);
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
