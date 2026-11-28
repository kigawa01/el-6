import { redirect } from "next/navigation";

// リダイレクトも静的キャッシュに載せない（s-maxage=1年を避ける）。
export const dynamic = "force-dynamic";

export default function Home() {
  redirect("/arena");
}
