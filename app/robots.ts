import type { MetadataRoute } from "next";

// Cloudflare の Managed robots.txt はオリジンの応答に前置きされる。
// ここで Sitemap を出しておくと、検索エンジンが sitemap.xml を見つけられる。
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/" }],
    sitemap: "https://dopaikusa.kigawa.net/sitemap.xml",
  };
}
