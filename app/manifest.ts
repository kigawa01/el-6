import type { MetadataRoute } from "next";

// ホーム画面に追加したときブラウザ UI なしで遊べるようにする（PWA）
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "じゃんけんチェス アリーナ",
    short_name: "じゃんけんチェス",
    description:
      "リアルタイム三すくみチェス。常設の盤面に 1 駒で参加する 2 チーム戦。",
    lang: "ja",
    start_url: "/arena",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: "#072b42",
    theme_color: "#072b42",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      {
        src: "/icons/maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
