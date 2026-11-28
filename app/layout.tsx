import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "じゃんけんチェス",
  description: "リアルタイム三すくみチェス。王に 3 属性を 1 回ずつ当てたら勝ち。",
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
