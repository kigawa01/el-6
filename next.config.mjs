/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  eslint: { ignoreDuringBuilds: true },
  output: "standalone",
  async redirects() {
    return [
      {
        // 2026-11-28 に el-6.kigawa.net から dopaikusa.kigawa.net へ変更した。
        // 旧ドメインのブックマーク・開いたままのタブを壊さないため 308 で転送する
        // （Ingress は旧ホストも受ける。308 なので POST もメソッドを保ったまま転送される）。
        source: "/:path*",
        has: [{ type: "host", value: "el-6.kigawa.net" }],
        destination: "https://dopaikusa.kigawa.net/:path*",
        permanent: true,
      },
    ];
  },
  async headers() {
    return [
      {
        // HSTS。サブドメインは含めない（他のサービスに影響させない）。
        // 1 年で固定するので、このホストを HTTP で提供し直す予定ができたら
        // max-age=0 を返してから外すこと。
        source: "/:path*",
        headers: [
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
