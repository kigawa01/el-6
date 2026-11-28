import type { Metadata, Viewport } from "next";
import ServiceWorkerRegistrar from "./components/ServiceWorkerRegistrar";
import "./globals.css";

export const metadata: Metadata = {
  title: "ドパ戦",
  applicationName: "ドパ戦",
  description: "ドパ戦（どぱいくさあ）。リアルタイム三すくみチェス。王に 3 属性を 1 回ずつ当てたら勝ち。",
  // iOS でホーム画面から起動したときも全画面（ブラウザ UI なし）で遊ぶ
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "ドパ戦",
  },
  formatDetection: { telephone: false },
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
      <head>
        {/* iOS でホーム画面から起動したとき全画面にする（Next は mobile-web-app-capable だけを出す） */}
        <meta name="apple-mobile-web-app-capable" content="yes" />
      </head>
      <body>
        {children}
        <ServiceWorkerRegistrar />
      </body>
    </html>
  );
}
