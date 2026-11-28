// 起動時の復元と、終了時の最終保存。
// instrumentation.ts から呼ばれる（リクエストを受ける前に 1 回だけ）。

import { saveNow } from "./arena";
import { loadPersistedArena, persistEnabled } from "./persist";

const g = globalThis as unknown as { __arenaSeed?: unknown };

/** Redis に保存済みの状態があれば、次の getArena() で使う印を付ける */
export async function loadSeedForBoot(): Promise<void> {
  if (!persistEnabled()) return;
  const state = await loadPersistedArena();
  if (!state) return;
  g.__arenaSeed = state;
  console.log(
    `[arena] restored persisted arena: phase=${state.phase} round=${state.round} players=${state.players.size} pieces=${state.pieces.size}`,
  );
}

/** SIGTERM / SIGINT で最終状態を保存する（K8s の猶予 15 秒のうちに） */
export function installSignalSave(): void {
  if (!persistEnabled()) return;
  const handler = () => {
    void saveNow();
  };
  process.once("SIGTERM", handler);
  process.once("SIGINT", handler);
}
