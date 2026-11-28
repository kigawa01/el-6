// インストール可能にするための最小の Service Worker。
// 盤面の状態は SSE で常にサーバーから来るので、ここでは何もキャッシュしない
// （キャッシュすると古い画面が残り、デプロイ後の不具合の元になる）。

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// ハンドラを置くだけでインストール要件を満たす。リクエストはそのままネットワークへ。
self.addEventListener("fetch", () => {});
