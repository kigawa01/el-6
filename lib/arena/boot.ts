// 終了時の後始末。instrumentation.ts から呼ばれる。
// - 最終状態を Redis に保存する
// - リーダーだった場合はロックを手放す（待機中の Pod がすぐ昇格できるように）

import { saveNow } from "./arena";
import { releaseLeadership } from "./cluster";
import { persistEnabled } from "./persist";

export function installSignalSave(): void {
  if (!persistEnabled()) return;
  let done = false;
  const handler = () => {
    if (done) return;
    done = true;
    void (async () => {
      try {
        await saveNow();
      } catch {
        /* 保存できなくても終了は止めない */
      }
      await releaseLeadership();
    })();
  };
  process.once("SIGTERM", handler);
  process.once("SIGINT", handler);
}
