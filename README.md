# ドパ戦（どぱいくさ）

1 つの常設盤面に全員が **1 駒**で参加し、赤と白の 2 チームで戦うリアルタイム三すくみチェス。
王はチームに 1 つ。敵駒が王に入ると犠牲になり、王に 1 被弾。3 属性が揃うとラウンド終了。

- 1 人 1 駒（グー・チョキ・パー）
- 最大 40 人（各チームに手の駒 19 と王 1）。王は NPC が操作し、人間は王になれない。空き枠も COM が担当
- 9 × 9 の盤、ラウンドは時間制限なし（王が落ちるまで）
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

1. 参加するとチームと担当の駒が決まる。名前は任意で、空欄なら「名無し」になる（重複可）。
2. 手の駒の担当者はグー・チョキ・パーを選び「開始する」を押す。オンラインの人数の半数以上が押すと 5 秒のカウントダウン後に試合が始まる（1 人だけなら、その 1 人で始まる。離席中の人は数えない）。カウントダウン中に押した人も参加でき、押さなかった人は観戦になる。王は NPC が担当し、COM が空きを埋める。
   COM はヘッダーの NPC 数と盤面の破線の外枠で見分けられる。
   敵が自陣の王に近づくと、王の近くの COM は攻めをやめて守りに回る。
   敵が遠くても、王の周囲にいる COM はその場に留まって進入路を塞ぐ。
   COM には「攻・守・狩・策・風」の性格がある（盤面には表示しない。王は「守」で固定）。
   同じ性格でも個体差があり、ログには `p12・攻` のように出る。
   COM は勝てる味方を共食いして加速することもある（人間の味方は食べない）。
   試合中の途中参加は、そのチームの COM 1 体と入れ替わり、位置と属性をそのまま引き継ぐ。
3. 自分の駒をタップし、続けて移動先の隣接マスをタップする。
   クールタイム中でも次の移動先をタップでき、時間が明けると自動で動く（予約中に駒をタップすると取り消し）。
   敵の手に重なるとじゃんけんになり、あいこは両者が5秒フリーズ。味方の手に重なると共食いになり、同じくじゃんけんで判定して勝てば10秒間、1.5秒間隔で動ける（負けると自分が倒れる）。
4. 王に 3 属性を当てたら勝ち。時間切れはなく、どちらかの王が落ちるまで続く。
   結果画面の「次のゲーム」で待ち時間を飛ばして次の準備へ、「観戦する」で観戦に切り替える。
5. 撃破されたら 20 秒後、自陣 3 段の空きマスのうち中央の列に近い所から順に復活。復活前に手を何度でも変更できる。

同じブラウザで複数人を試すなら、シークレットウィンドウを分けて開く。

スマホはブラウザのメニューから「ホーム画面に追加」すると、ブラウザの UI なしで
全画面のまま遊べる（PWA。`app/manifest.ts` / `public/sw.js`）。

一定時間操作がないと観戦になる（30 秒で休止表示、60 秒で駒を撤収して枠を COM に明け渡す）。「復帰する」で同じチームに戻れる。

観戦だけしたいときは https://dopaikusa.kigawa.net/watch を開く。保存済みの参加トークンがあっても
参加せず、匿名の SSE で盤面・名簿・ログだけを見る。
`/arena` の参加ダイアログから「観戦する」を選んでも同じ状態になる。
対戦中でも HUD の「観戦する」でいつでも観戦へ切り替えられる（席は COM に明け渡す）。

## 実装

| パス | 役割 |
| --- | --- |
| `lib/arena/types.ts` | クライアントとサーバーで共有する型 |
| `lib/arena/engine.ts` | 参加・移動・戦闘・王・復活・ラウンドのエンジン |
| `lib/arena/npc.ts` | 従来モード（teamLobby なし）の NPC 補充と自動操作 |
| `lib/arena/arena.ts` | 20Hz tick・patch 配信・購読者管理 |
| `lib/arena/protocol.ts` | snapshot / patch の組み立てと適用 |
| `app/api/arena/{join,move,hand,loadout,next,leave,state,stream}/route.ts` | 参加 / 1歩移動 / 手の選択 / 復活時の変更 / 次のゲーム / 退出 / 状態取得 / SSE |
| `app/arena/page.tsx` / `app/arena/ArenaClient.tsx` | 9×9 盤面・HUD・SSE 受信（`/watch` は観戦専用） |
| `app/components/BoardCanvas.tsx` / `app/components/ArenaHud.tsx` | Canvas 描画 / 操作パネル |
| `app/watch/page.tsx` | 観戦専用ビュー（参加しない・操作不可） |
| `app/page.tsx` | `/arena` へのリダイレクト |
| `app/robots.ts` / `app/sitemap.ts` | 検索エンジン向けの robots.txt / sitemap.xml |
| `app/icon.svg` / `app/favicon.ico` / `app/apple-icon.png` | ファビコン |

- 状態はリーダー Pod のメモリ（`globalThis`）。engine を動かすのは Redis ロック（`arena:leader`）を取った 1 Pod だけで、他の Pod はリクエストをリーダーの Pod IP へ転送する（SSE もストリームのまま）。
- 状態は 1 秒ごとに Redis（`arena:state`、TTL 60 秒）へ退避し、起動時に復元する。`REDIS_URL` があるときだけ動く。60 秒以内の再起動・デプロイなら試合が続く。
- 属性は所有者と、戦闘で公開された駒だけクライアントに送る。
- SSE は変化があったときだけ patch を配信し、途切れたら snapshot で復帰する（リングバッファ）。
- `npm test` でエンジン・プロトコル・UI のテストを実行する。

## デプロイ（本番）

運用・障害時の確認手順は [docs/operations.md](./docs/operations.md) にまとめている。

- URL: https://dopaikusa.kigawa.net（旧 `https://el-6.kigawa.net` は 308 で転送）
- 経路: GitHub Actions → Harbor (`harbor.kigawa.net/private/el-6`) → `kigawa-net-k8s` のマニフェスト更新 → ArgoCD
- アプリのリポジトリ: `kigawa01/el-6`（main への push で自動デプロイ）
- マニフェスト: `kigawa-net/kigawa-net-k8s` の `el-6/main/` と `apps/el-6-main.yml`
- **replicas: 2** + `strategy: RollingUpdate`（`maxUnavailable: 0` / `maxSurge: 1`）。リーダーが落ちても残りが数秒で昇格し、Redis の退避状態から試合を再開する（巻き戻りは最大 1 秒）。
- Markdown だけの変更ではデプロイを走らせない（`deploy.yml` の `paths-ignore`）。

## スケール方針

- engine を動かすのはリーダー 1 Pod だけ。他の Pod は転送に徹するため、SSE の帯域はリーダーに集中する。
- 想定規模（最大 40 人、1 クライアント 2〜5KB/s）では 1 Pod で十分なので、**読み取りの分散（状態ミラー + Pub/Sub 配信）は行わない**。
- 計測結果は [docs/load-test.md](./docs/load-test.md)（40 人 + 観戦 120 で CPU 13%、p95 8ms 未満）
- 必要になったら: 各 Pod が Redis の状態 + 公開 patch を購読して自前の snapshot を作り、SSE だけを分散する（`arena-design.md` §3.6）。状態の書き込みは今と同じくリーダーのみ。

## 未実装

- なし
