/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  eslint: { ignoreDuringBuilds: true },
  output: "standalone",
  async headers() {
    return [
      {
        // Cloudflare の Web Analytics（RUM）は edge で HTML に beacon.min.js を注入する。
        // Cache-Control に no-transform があると Cloudflare は本文を書き換えないので注入も止まる
        // （https://developers.cloudflare.com/web-analytics/faq/ の no-transform の項）。
        // 値は force-dynamic なページに Next が付けるものと同じで、no-transform だけ足している
        // （public を付けないので CDN には載らない）。
        // 副作用: Cloudflare の他の HTML 変換（Rocket Loader / メール難読化など）も効かなくなる。
        source: "/:path*",
        has: [{ type: "header", key: "accept", value: ".*text/html.*" }],
        headers: [
          {
            key: "Cache-Control",
            value: "private, no-cache, no-store, max-age=0, must-revalidate, no-transform",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
