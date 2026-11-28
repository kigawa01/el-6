import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "じゃんけんチェス",
  description: "リアルタイム三すくみチェス。王に 3 属性を 1 回ずつ当てたら勝ち。",
};

// スマホでノッチ・ホームインジケータを避けるため viewport-fit=cover を指定する
// （arena.css の env(safe-area-inset-*) はこれが無いと 0 になる）
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#072b42",
  // キーボードを開いたときにレイアウト側を縮め、モーダルが入力欄に隠れないようにする
  interactiveWidget: "resizes-content",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="ja">
      <body>{children}</body>
    </html>
  );
}
