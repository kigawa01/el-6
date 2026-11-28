// 起動時に 1 回だけ走る。リーダー選出を開始し、終了時の保存を仕込む。
// 参考: https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { installSignalSave } = await import("./lib/arena/boot");
    const { startCluster } = await import("./lib/arena/cluster");
    startCluster();
    installSignalSave();
  } catch (e) {
    // 選出に失敗しても単一プロセスとして動き続けられる
    console.error("[arena] cluster boot skipped:", e instanceof Error ? e.message : e);
  }
}
