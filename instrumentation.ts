// 起動時に 1 回だけ走る。Redis からアリーナ状態を復元し、終了時の保存を仕込む。
// 参考: https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { loadSeedForBoot, installSignalSave } = await import("./lib/arena/boot");
    await loadSeedForBoot();
    installSignalSave();
  } catch (e) {
    // 復元できなくてもゲームは始められる
    console.error("[arena] boot restore skipped:", e instanceof Error ? e.message : e);
  }
}
