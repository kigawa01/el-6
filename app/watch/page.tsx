import type { Metadata } from "next";
import ArenaClient from "../arena/ArenaClient";

export const metadata: Metadata = {
  title: "ドパ戦（観戦）",
  description: "ドパ戦（どぱいくさ）の観戦専用ビュー。",
  alternates: { canonical: "/watch" },
};

// 観戦専用: 保存済みトークンがあっても参加せず、匿名の SSE だけで盤面を見る
// `/arena` と同じく、HTML をフルルートキャッシュに載せない（s-maxage=1年で古い画面が残る）
export const dynamic = "force-dynamic";

export default function WatchPage() {
  return <ArenaClient spectate />;
}
