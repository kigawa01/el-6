import type { MetadataRoute } from "next";

const BASE_URL = "https://dopaikusa.kigawa.net";

// 公開ページだけを載せる（`/` は `/arena` へリダイレクトするので含めない）。
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    {
      url: `${BASE_URL}/arena`,
      changeFrequency: "always",
      priority: 1,
    },
    {
      url: `${BASE_URL}/watch`,
      changeFrequency: "always",
      priority: 0.6,
    },
  ];
}
