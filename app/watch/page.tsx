import type { Metadata } from "next";
import ArenaClient from "../arena/ArenaClient";

export const metadata: Metadata = {
  title: "じゃんけんチェス アリーナ（観戦）",
  description: "観戦専用ビュー。属性は見えず、操作はできません。",
};

// 観戦専用: 保存済みトークンがあっても参加せず、匿名の SSE だけで盤面を見る
export default function WatchPage() {
  return <ArenaClient spectate />;
}
