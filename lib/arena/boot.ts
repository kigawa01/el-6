// 終了時の後始末。instrumentation.ts から呼ばれる。
// - 最終状態を Redis に保存する
// - リーダーだった場合はロックを手放す（待機中の Pod がすぐ昇格できるように）
// - プロセスを終了する。Next の server.close() は SSE の終了を待つため、
//   任せると terminationGracePeriodSeconds（15 秒）まで無通信のまま残り、
//   クライアントの盤面がその間固まる。

import { saveNow } from "./arena";
import { releaseLeadership } from "./cluster";
import { persistEnabled } from "./persist";

/** 保存が詰まってもこの時間で終了する（Redis は 800ms でタイムアウトする） */
const EXIT_DEADLINE_MS = 5_000;

export function installSignalSave(): void {
  if (!persistEnabled()) return;
  let done = false;
  const handler = () => {
    if (done) return;
    done = true;
    // 保存に失敗しても終了は止めない。開いたままの接続はプロセス終了で切れる
    const force = setTimeout(() => process.exit(0), EXIT_DEADLINE_MS);
    force.unref?.();
    void (async () => {
      try {
        await saveNow();
      } catch {
        /* 保存できなくても終了は止めない */
      }
      await releaseLeadership();
    })().finally(() => {
      clearTimeout(force);
      process.exit(0);
    });
  };
  process.once("SIGTERM", handler);
  process.once("SIGINT", handler);
}
