"use client";

import { useEffect } from "react";

/** 本番だけ Service Worker を登録する（開発中は常に最新を見たいので登録しない） */
export default function ServiceWorkerRegistrar() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* 登録できなくてもゲームは動く */
    });
  }, []);
  return null;
}
