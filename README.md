# じゃんけんチェス アリーナ

1 つの常設盤面に全員が **1 駒**で参加し、緑と紫の 2 チームで戦うリアルタイム三すくみチェス。
王はチームに 1 つ。敵駒が王に入ると犠牲になり、王に 1 被弾。3 属性が揃うとラウンド終了。

- 1 人 1 駒（グー・チョキ・パー）
- 最大 40 人（各チームに王様1人と手の駒19人）。空き枠はCOMが担当
- 9 × 9 の盤、8 分ラウンド
- 部屋コードなし。`/` は `/arena` にリダイレクト

ルールの原典は [janken-chess.md](./janken-chess.md)、アリーナの詳細は
[arena-design.md](./arena-design.md)。

## 起動

```bash
npm install
npm run dev
```

http://localhost:3000/arena を開く（`/` からリダイレクト）。

## 遊び方

1. 「参加する」を押す。最初の手は自動で決まる。
2. 人数の少ないチームに自動で割り当てられ、自陣前列の中央から外側へ順に配置される。
   人間が少ないときは空き枠を COM（NPC）が自動で埋める（ヘッダーに NPC 数、盤面では破線の外枠）。
3. 盤のマスをタップすると、自分の駒から見たその方向へ自動で進む。向きは変えるまで保持され、通常 3 秒ごとに 1 マス進む。その場で止まることはできず、壁や味方の王で進めないときだけ足踏みする（自駒のマスをタップしても止まらない）。
   敵の手に重なるとじゃんけんになり、あいこは両者が5秒フリーズ。味方の手を食べると10秒間、1.5秒間隔で動ける。
4. 王に 3 属性を当てるか、8 分終了時の得点で勝負。
5. 撃破されたら 20 秒後、自陣 3 段の空きマスのうち中央の列に近い所から順に復活。復活前に手を変更できる。

同じブラウザで複数人を試すなら、シークレットウィンドウを分けて開く。

観戦だけしたいときは https://el-6.kigawa.net/watch を開く。保存済みの参加トークンがあっても
参加せず、匿名の SSE で盤面・名簿・ログだけを見る（属性は見えず、操作もできない）。
`/arena` の参加ダイアログから「観戦する」を選んでも同じ状態になる。

## 実装

| パス | 役割 |
| --- | --- |
| `lib/arena/types.ts` | クライアントとサーバーで共有する型 |
| `lib/arena/engine.ts` | 参加・移動・戦闘・王・復活・ラウンドのエンジン |
| `lib/arena/npc.ts` | 従来モード（teamLobby なし）の NPC 補充と自動操作 |
| `lib/arena/arena.ts` | 20Hz tick・patch 配信・購読者管理 |
| `lib/arena/protocol.ts` | snapshot / patch の組み立てと適用 |
| `app/api/arena/{join,hand,move,dir,loadout,leave,state,stream}/route.ts` | 参加 / 手の準備 / 1歩移動 / 進む方向 / 復活時の変更 / 退出 / 状態取得 / SSE |
| `app/arena/page.tsx` / `app/arena/ArenaClient.tsx` | 9×9 盤面・HUD・SSE 受信（`/watch` は観戦専用） |
| `app/components/BoardCanvas.tsx` / `app/components/ArenaHud.tsx` | Canvas 描画 / スコア・操作パネル |
| `app/watch/page.tsx` | 観戦専用ビュー（参加しない・操作不可） |
| `app/page.tsx` | `/arena` へのリダイレクト |
| `app/icon.svg` / `app/favicon.ico` / `app/apple-icon.png` | ファビコン |

- 状態はサーバーのメモリ（`globalThis`）。**単一の Node プロセス前提**。
- 属性は所有者と、戦闘で公開された駒だけクライアントに送る。
- SSE は変化があったときだけ patch を配信し、途切れたら snapshot で復帰する（リングバッファ）。
- `npm test` でエンジン・プロトコル・UI のテストを実行する。

## デプロイ（本番）

- URL: https://el-6.kigawa.net
- 経路: GitHub Actions → Harbor (`harbor.kigawa.net/private/el-6`) → `kigawa-net-k8s` のマニフェスト更新 → ArgoCD
- アプリのリポジトリ: `kigawa01/el-6`（main への push で自動デプロイ）
- マニフェスト: `kigawa-net/kigawa-net-k8s` の `el-6/main/` と `apps/el-6-main.yml`
- 状態をメモリに持つため **replicas: 1**。デプロイは `strategy: RollingUpdate`（`maxUnavailable: 0` / `maxSurge: 1`）で 503 を出さない。Pod が入れ替わると試合は消える（重なる数秒間は空のアリーナが 2 つできる）。
- Markdown だけの変更ではデプロイを走らせない（`deploy.yml` の `paths-ignore`）。

## 未実装

- 複数プロセス（Redis / PubSub）。土台として `kigawa-net-k8s` の `el-6/main/redis.yaml` に Redis を 1 台動かしてある（アプリからは未使用。使うときは Deployment に `REDIS_URL=redis://redis:6379` を追加する）
