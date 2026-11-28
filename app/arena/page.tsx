import type { Metadata } from "next";
import ArenaClient from "./ArenaClient";

export const metadata: Metadata = {
  title: "ドパ戦",
  alternates: { canonical: "/arena" },
};

// 状態は SSE で取る。HTML をフルルートキャッシュに載せると
// デプロイ後も古い画面が s-maxage=1年で返り続けるため、常に動的生成にする。
export const dynamic = "force-dynamic";

export default function ArenaPage() {
  return <ArenaClient />;
}
