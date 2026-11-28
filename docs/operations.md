# アリーナ運用ランブック

対象: https://dopaikusa.kigawa.net（`kigawa01/el-6`）

旧ドメイン `https://el-6.kigawa.net` はアプリが 308 で新ドメインへ転送する（Ingress は両方のホストを受ける）。

## 構成

- 2 Pod 構成（`replicas: 2`、`RollingUpdate` / `maxUnavailable: 0` / `maxSurge: 1`）
- **リーダー Pod だけ**がゲームエンジンを動かす。フォロワーはリクエストと SSE をリーダーの Pod IP へ転送する
- リーダーは Redis のロック（`arena:leader`、TTL 1.5 秒・0.5 秒ごとに更新）で選出する。値は `id|ip|port`
- フォロワーは 0.5 秒キャッシュでリーダーの IP を見て転送する。リーダー不在なら 503 + `Retry-After: 1`
- 状態はリーダーのメモリにあり、**1 秒ごと**に Redis の `arena:state` へ退避する（TTL 60 秒）。`ARENA_PERSIST_MS` で変更できる
- 起動時に `arena:state` から復元する。60 秒以内の再起動・デプロイなら試合が続く（巻き戻りは最大 1 秒）
- SIGTERM では最終保存とロック解放のあと**プロセスを終了する**（Next の `server.close()` は SSE の終了を待つため、任せると 15 秒間 無通信で固まる）
- Redis が無い／落ちているときは fail-open で新しいアリーナを開始する

## デプロイ

1. `kigawa01/el-6` の `main` へ push
2. GitHub Actions が CI（`npm test` / `npm run build`）→ Harbor へ image push → `kigawa-net/kigawa-net-k8s` の `el-6/main/deployment.yaml` を更新
3. ArgoCD が同期して Pod を入れ替える

- Markdown だけの変更はデプロイしない（`deploy.yml` の `paths-ignore: **.md`）
- 進捗: `gh run watch <run-id> --exit-status`
- image: `kubectl --context prod get deploy el-6 -n kigawa-net-el-6 -o jsonpath='{.spec.template.spec.containers[0].image}'`

## 死活確認

```bash
kubectl --context prod get deploy,pod -n kigawa-net-el-6 -o wide
kubectl --context prod get pod -n kigawa-net-el-6
kubectl --context prod logs -n kigawa-net-el-6 -l app=el-6 --tail=50
```

外部経路は Cloudflare の IP を `--resolve` で指定する（内部 DNS は 10.0.0.240 を返し、Cloudflare を通らない）。

```bash
CF=$(dig +short dopaikusa.kigawa.net @1.1.1.1 | head -1)
curl -s -o /dev/null -w '%{http_code}\n' --resolve dopaikusa.kigawa.net:443:$CF https://dopaikusa.kigawa.net/arena
curl -s -o /dev/null -w '%{http_code}\n' --resolve dopaikusa.kigawa.net:443:$CF https://dopaikusa.kigawa.net/watch
```

## API スモーク

デプロイ直後はスクリプトで一括確認する（参加 → 準備 → SSE → 退出、`/watch` のキャッシュ再発も見る）。

```bash
node scripts/smoke.mjs --base https://dopaikusa.kigawa.net
# → 12/12 ok で終了コード 0。NG があれば 1
```

個別に叩く場合:

```bash
curl -s -X POST https://dopaikusa.kigawa.net/api/arena/join \
  -H 'Content-Type: application/json' -d '{"name":"smoke"}'
# → {"playerId":"...","you":"p1","team":"A","slot":0,...}

curl -s 'https://dopaikusa.kigawa.net/api/arena/state?player=<playerId>'
# → phase / players / pieces / kings / result
```

- 準備: `POST /api/arena/hand` に `{player, hand}`。手の駒は `G` / `C` / `P`、王は `hand: null`
- オンラインの人間の半数以上が準備すると **5 秒**のカウントダウン後に `playing`（`ARENA_START_COUNTDOWN_MS`）
- カウントダウン中も受け付け、押さなかった人と 60 秒無操作の人は観戦（`ARENA_AWAY_MS`）
- 移動: `POST /api/arena/move` に `{player, x, y}`（隣接 1 マス）

## リーダーと復元

```bash
kubectl --context prod logs -n kigawa-net-el-6 -l app=el-6 --tail=100 | grep -E 'leader|restored'
```

- `[arena] promoted to leader: <IP>` の Pod がリーダー
- `[arena] restored persisted arena: phase=... round=... players=...` が出れば Redis から復元済み
- リーダーが落ちると、残りの Pod が数秒で昇格し、`arena:state` から再開する

## よくある症状

| 症状 | 確認 | 対処 |
| --- | --- | --- |
| `/arena` が 503 | Pod の Ready / Service の endpoints | `get pod`、`describe pod`、image pull の失敗を確認 |
| ラウンドが始まらない | オンラインの人間が準備していない | `confirmed` がオンライン人数の半数以上か確認。押さない人は観戦になる |
| 試合が消えた | Redis / TTL 60 秒 / リーダー交代 | `redis` Pod と復元ログ。60 秒を超える停止は復元不可 |
| SSE が切れる | リーダー Pod / Ingress の timeout | Ingress は `timeout-server: 3600s`。リーダーのログを確認 |
| 盤面が止まり「再接続中」が続く | リーダー交代中の 503、Pod 入れ替え中の 5xx | EventSource は 5xx で自動再接続しない。クライアントが 1〜8 秒のバックオフで開き直す。サーバーは 5 秒ごとにハートビート（`{"type":"hb"}`）を data フレームで送り、15 秒途切れたらクライアントが SSE を張り直す |
| 古い Pod が Terminating のまま | worker の containerd | 30 秒待つ。直らなければノードの containerd を疑う |
| 転送が遅い | フォロワー → リーダーの Pod IP | リーダーの負荷と Pod 間通信を確認 |
| デプロイ直後に `move` が 400（`参加者ではありません`） | リーダー交代でトークンが失効 | クライアントは自動で再参加する。復元が 60 秒を超えた場合は新規参加扱い |

## 設定

| 環境変数 | 既定 | 意味 |
| --- | --- | --- |
| `REDIS_URL` | （なし） | 設定時だけ永続化・リーダー選出が有効 |
| `ARENA_START_COUNTDOWN_MS` | 5000 | 半数の準備から試合開始までのカウントダウン |
| `ARENA_IDLE_MS` | 30000 | 休止表示にするまでの無操作時間 |
| `ARENA_AWAY_MS` | 60000 | 駒を撤収して観戦にするまでの無操作時間 |
| `ARENA_PERSIST_MS` | 5000 | Redis への退避間隔 |
| `ARENA_MAX_PLAYERS` | 30 | 実際の上限は 2 チーム × 枠数 |

盤・人数・時間の調整は `lib/arena/config.ts` に集約されている。

## 注意

- `kubectl` は必ず `--context prod` を付ける（省略すると別クラスタを見る）
- 状態はリーダーのメモリが正で、Redis は退避先。Redis を消してもゲームは止まらないが、再起動で試合は消える
- Redis にはゲームのトークンが含まれる。秘密情報（パスワード等）は置かない
