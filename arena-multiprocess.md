# アリーナ 複数プロセス対応 設計（Redis / Pub/Sub）

[arena-design.md](./arena-design.md) §3.6 の具体化。**フェーズ A（骨格 + テスト）と フェーズ B のうち Redis バックエンド（`redis.ts`）は実装済み**で、アプリには未接続。
フェーズ C の核（**`ClusterHub` + `LeaderClient`。メモリバックエンドのテストまで**）も実装済み。HTTP 内部 API・route 接続は未着手（§13 フェーズ C）。
**実 Redis での動作（Lua を含む）は未検証**（§13 フェーズ B「未検証事項」）。

## 1. 目標と非目標

目標

- 複数レプリカで **1 つのアリーナ**を共有する。
- SSE（`/api/arena/stream`）はどのレプリカでも受信できる。join / move / dir / hand / loadout / leave もどのレプリカでも受け付ける。
- リーダー障害時に **数秒（TTL 5 秒 + 復元）** で再開する。
- `ARENA_CLUSTER=1` のときだけ有効。**未設定なら現行のメモリ動作を一切変えない**（コード経路も別）。

非目標

- 複数アリーナ・シャーディング（アリーナは 1 つのまま）。
- 無損失フェイルオーバー（§6 のとおり、欠損は最大で snapshot 間隔）。
- Redis の冗長化（Redis 1 台。障害時は §10 の縮退）。

## 2. 方式の要約

```
 client ──SSE/POST──> 任意のレプリカ
                        │
          ┌─────────────┴──────────────┐
          │ leader（1 台のみ）          │ follower（残り）
          │  ArenaState を所有          │  状態を持たない（token→pub の小キャッシュのみ）
          │  20Hz tick / flush          │  操作はリーダーへ内部 HTTP プロキシ
          │  patch を Stream+PubSub へ  │  SSE は PubSub を購読して中継
          │  snapshot を Redis へ       │
          └─────────────┬──────────────┘
                      Redis
```

- **リーダーだけ**が `ArenaState`（engine）を持ち、20Hz で tick する。エンジンは単一スレッド前提の同期処理のまま変えない。
- フォロワーは操作を**リーダーへ内部 HTTP でプロキシ**し、レスポンスをそのまま返す。
- 公開 patch は flush ごとに Redis Stream に追記し、同時に Pub/Sub へ publish。各レプリカの SSE は Pub/Sub を購読して自分の接続へ配る。
- リーダーが自分の購読者へ配る経路も、**同じ `WirePatch` を `frameFor` に通す**（リーダー/フォロワーで出力が分岐しないようにする）。

## 3. Redis キー設計

| キー | 型 | 内容 | 備考 |
| --- | --- | --- | --- |
| `arena:leader` | string | リーダーの nodeId | `SET NX PX <ttl>`。更新は Lua（値が自分なら `PEXPIRE`） |
| `arena:leader-url` | string | リーダーの内部 URL（Pod IP:port） | リース取得時に同じ Lua で書く。TTL はリースと同じ |
| `arena:term` | string(int) | fencing 用の世代 | リース取得（奪取）のたびに `INCR`。自分の延長では増えない |
| `arena:snapshot` | hash | `data`（§5 の v8 バイナリ）, `epoch`, `seq`, `term`, `savedAt` | 保存は Lua で fencing（`term` が小さい、同 term で `seq` が戻る場合は拒否） |
| `arena:patches` | stream | 1 entry = 1 `WirePatch`（フィールド `term`, `seq`, `body`=JSON）。**エントリ ID は `<seq>-0`** | `XADD MAXLEN ~ 1000`（近似トリム: 1000 件より多少残る）。Lua で term / seq 連続性を検査。ID を seq にすることで `since` が `XRANGE` の範囲指定になる（seq は 1 始まり） |
| `arena:patches-term` | string(int) | Stream に最後に書いた（または reset した）term | **設計追加**。Stream が空でも旧 term の追記を拒否するため（MemoryBackend の `logTerm` 相当） |
| `arena:patch` | pub/sub channel | `WirePatch`（Stream と同一内容） | 取りこぼしは Stream の `since` で補う |

- keyPrefix: `createRedisBackend({ keyPrefix })` で全キー・チャンネル名の先頭に付けられる（既定は空。テスト分離用）。
- `arena:private:<owner>` は作らない。**1 patch に所有者別の private attr op を同梱**する（`WirePatch.attr: pub -> Op[]`）。Stream / Pub/Sub を読めるのは内部ノードだけで、クライアントへは `frameFor` が viewer 本人の分だけ取り出す（現行 `PatchRecord.attr` と同じ構造）。
- Redis には認証トークン（`Player.token`）が `snapshot` 内に含まれる。Redis はクラスタ内ネットワークのみ公開し、`REDIS_URL` の認証情報は Secret に置く（リポジトリに書かない）。
- **epoch**: 現行の `<epoch>-<seq>`（Last-Event-ID）をそのまま使う。epoch は snapshot に入れ、**リーダー交代では変えず**、状態を巻き戻して復元したとき（§6）だけ新しくする。

## 4. インターフェース（`lib/arena/cluster/`、実装済み）

| ファイル | 役割 |
| --- | --- |
| `types.ts` | `Lease`（acquire / renew / release / onLost / current）、`SnapshotStore`（save / load）、`PatchLog`（append / since / lastSeq）、`PatchBus`（publish / subscribe）、`WirePatch`、`Timers` |
| `memory.ts` | テスト用インメモリ実装（`MemoryBackend`: 1 つを複数ノードで共有）、`ManualClock`（時計注入）、障害再現用 `down` フラグ |
| `leader.ts` | `LeaderElector`: follower⇄leader の状態機械。タイマー注入、`step()` を直接呼べる |
| `redis.ts` | `RedisBackend` / `createRedisBackend`: 上記契約の Redis 実装（ioredis、Lua で原子化）。§13 フェーズ B |
| `snapshot.ts` | `serializeArena` / `restoreArena`（v8、チェックサム、バージョン、不変条件検査） |
| `leaderClient.ts` | `LeaderOps`（join/move/dir/hand/loadout/leave/snapshot/presence）、`LeaderClient`、`ClusterError`（503 相当）、テスト用 `MemoryLeaderClient`。§13 フェーズ C |
| `hub.ts` | `ClusterHub`: elector + 状態所有（リーダーのみ）+ tick/flush + snapshot 保存 + patch 配信・中継 + SSE 購読。§13 フェーズ C |

契約の要点

- `Lease.acquire` は空き/失効なら取得し **term**（fencing トークン）を返す。保持者の再 acquire は同じ term。
- `SnapshotStore.save` / `PatchLog.append` は **term が古い書き込みを拒否**（false）。旧リーダーが生き残っても新しい状態を壊せない。
- `PatchLog.since(afterSeq)`: 最新と同じなら `[]`、連続再生できなければ `null`（→ snapshot）。現行 `PatchRing.since` と同じ意味。
- `PatchLog.reset(term)`（**フェーズ C で契約に昇格**）: 新リーダーが新 epoch 開始時にログを空にし、以後 term 未満の追記を拒否する。term が古ければ false。空になったログへは任意の seq（snapshot の seq + 1）から追記できる。MemoryBackend と Redis（`resetPatches` に委譲）の両方が実装。
- `RedisBackend` 固有: `resetPatches(term)`（上記の実体）、`ping()`、`close()`。
- `LeaderElector.leaseValid`（フェーズ C で追加）: leader かつ「最後の更新成功 + TTL」を過ぎていない。一時停止から復帰した旧リーダーが、降格の step が走る前に tick・操作を受けないための確認。
- `LeaderElector` は、Redis に届かず更新できない間も **「最後の更新成功 + TTL」より前に自分から follower へ降りる**（`unreachable`）。tick の主体は `isLeader` が true の間だけ。

## 5. 状態のシリアライズ

- `v8.serialize`（構造化複製と同じ）で `ArenaState` を保存する。`Map` / `Set` / 共有参照・循環参照（`Piece.owner`, `Slot.owner`, `byPub`, `waiting`）が**同一性ごと**復元される。
- 保存できない `rng` / `newToken`（関数）は除外し、復元時に再注入する。既定は `Math.random` と `crypto.randomUUID`（`createArena` 既定の連番 `t1…` は token が衝突するので使わない）。
- `journal`（未配信の変更）は保存しない。**flush 直後（`hasChanges` が false）にだけ保存**し、未 flush なら `serializeArena` は例外にする（変更が黙って失われるのを防ぐ）。
- フレーム: `"ARNS"` + version(1B) + sha256 先頭 16B + v8 本体。チェックサム不一致・バージョン不一致・不変条件違反は `SnapshotError`（復元側は破棄して次の候補へ、§10）。
- v8 のシリアライズ形式は Node のバージョンに依存し得る。Docker イメージの Node は固定し、ローリング更新中の新旧混在で互換が切れる場合に備えて version を上げる。

実測（38 人・NPC 込み・2000 tick 後）: **約 14KB、シリアライズ 0.06ms、復元 0.13ms**。
このため snapshot は 5 秒ごとに限らず、**flush ごと（最大 10 回/秒 × 14KB ≈ 145KB/s）でも成立する**。頻度は設定値（`ARENA_SNAPSHOT_MS`）とし、
当初は依頼どおり **5 秒ごと + フェーズ変化・参加/退出の flush 後**、フェーズ B の負荷試験で縮められるか判断する。

## 6. フェイルオーバーと復元の精度（重要）

**Stream の patch から engine 状態は再構築できない。** patch は公開表現（クライアント向け op）で、
token・クールダウンの内訳・`lastInputAt`・stats の内部値などエンジン内部状態を含まないため、patch を再生しても `ArenaState` は復元できない。
したがって:

- 復元の主体は **`arena:snapshot` のみ**。欠損は「最後の snapshot 以降の変更」で、最大 snapshot 間隔（5 秒。短縮可）。
- Stream の役割は (1) フォロワー経由の SSE の Last-Event-ID 再生（同一 epoch 内）、(2) 新リーダーが「クライアントがどこまで受け取ったか」を知る（`lastSeq`）ことだけ。
- 復元後の状態は、クライアントが既に適用済みの patch（snapshot より先）と食い違う。よって **新リーダーは新しい epoch で開始**し（Stream は新リーダーが `DEL` してから開始）、
  接続中のクライアントは epoch 不一致で snapshot から取り直す（現行のサーバー再起動と同じ経路。`parseLastEventId` が null を返す）。
- 無損失に近づけたい場合の将来案: エンジンへの入力（操作列）を Stream に記録して決定論的に再生する。`rng` 復元・時刻依存があり、現段階では採用しない（§12）。

手順

1. リース失効（TTL 5 秒）→ 最初に `acquire` した follower が leader になり `term` を得る。
2. `arena:snapshot` を `load` → `restoreArena`（失敗なら空のアリーナで開始し、ログに残す）。
3. 新 epoch を採番、`arena:patches` を空にし、`seq` は snapshot の seq から再開。
4. `arena:leader-url` を更新（リース取得と同時）。tick・flush を開始し、直後に snapshot を保存。
5. クライアントの EventSource が再接続 → snapshot を受信。join 直後で snapshot に載らなかったプレイヤーは `unknown player` になり、クライアントは再 join する。

## 7. リクエスト経路（フォロワー → リーダー）

- 内部 API: `/api/internal/arena/{join,move,dir,hand,loadout,leave}`、加えて `/snapshot`（viewer 別 snapshot）、`/whoami`、`/presence`。
- 認証: 共有トークン `ARENA_INTERNAL_TOKEN`（ヘッダ `x-arena-internal`、定数時間比較）。Secret に置き、外部 Ingress からは `/api/internal/*` を遮断する。
- 転送先は `arena:leader-url`（Pod IP:port。Pod 起動時に `POD_IP` から組み立てる）。リーダー自身が受けた場合は内部 HTTP を介さず直接 `ArenaHub` を呼ぶ。
- リーダー交代中（URL なし / 接続失敗）は 503 + `Retry-After: 1`。クライアントは既存のリトライに任せる。
- **join**: リーダーが `{token, you, ...}` を返す。フォロワーは応答を中継しつつ `token -> pub` をメモリに保持する。
  別レプリカで再接続したときは `/whoami`（token→pub）で引く。
- **online / touch**: SSE の接続・切断はリーダーの `engine.setOnline` に影響する。フォロワーは接続の開始・終了と 5 秒ごとの生存通知を `/presence` で送り、リーダーは接続数を `(node, token)` 単位で管理する。ノードが一定時間沈黙したらその分の接続数を破棄する。
- リーダー側の 1 リクエスト = 同期処理のまま（await の後に状態を触らない現行規約を維持）。

## 8. SSE の中継

接続時（フォロワー）:

1. `Last-Event-ID` の epoch が現在と一致し、`PatchLog.since(afterSeq)` が連続再生できる → 差分だけ送る（リーダー問い合わせ不要。pub は §7 のキャッシュ/`/whoami`）。
2. 不可なら、リーダーから viewer 別 snapshot を取得（`/snapshot?token=`、プロキシ）。
3. **先に Pub/Sub を購読**し、snapshot 到着まで受信 patch をバッファ → `seq` が snapshot より大きいものだけ再生。欠番があれば Stream の `since` で補う。補えなければ手順 2 をやり直す。
4. 以降は patch ごとに `frameFor(rec, epoch, viewerPub)`。heartbeat・`retry: 2000`・バックプレッシャ（`desiredSize` が 0 以下を 3 回で切断 → クライアントが再接続）は現行 `ArenaHub.write` を踏襲し、共通化して使う。

- Pub/Sub 購読はレプリカごとに 1 本（接続ごとではない）。ローカルの購読者へファンアウトする。
- 配信遅延の目安: リーダー flush → Pub/Sub → フォロワー SSE で +1〜3ms（同一クラスタ内）。

## 9. 単一プロセス互換

- `ARENA_CLUSTER` が `1` でない、または `REDIS_URL` が未設定のとき、`getArena()` は現行どおり `ArenaHub` をメモリで動かす。クラスタ層は import すらしない（動的 import）。
- `ARENA_CLUSTER=1` かつ `REDIS_URL` なしは起動エラーにする（黙って単一動作に落とさない）。
- route は `getArena()` の戻りを `ArenaGateway`（`join/move/...` を Promise で返すインターフェース）に抽象化し、単一モードは同期実装を Promise 化するだけの薄いアダプタにする。

## 10. リスクと対策

| リスク | 対策 |
| --- | --- |
| split-brain（2 リーダー） | リース TTL 5 秒、更新は 1/3 周期。Redis に届かないリーダーは **失効前に自分で降りる**（実装済み・テスト済み）。書き込みは term で fencing（snapshot / patch を旧 term は拒否） |
| 重複 tick | tick 実行前に `isLeader` かつ「最後の更新成功 + TTL > now」を確認。降格時は tick タイマーを止め、購読者を維持したまま follower 配信に切替 |
| private attr 漏れ | `WirePatch.attr` は内部専用。SSE へは `frameFor(viewerPub)` の本人分のみ。`shared` に attr を含まないことをテストで固定。Stream/PubSub/Redis は内部ネットワークのみ。ログに patch 全体を出さない |
| snapshot 破損 | チェックサム・version・`checkInvariants` で検証。復元失敗は例外で捨て、空のアリーナで開始（または保存世代を 2 つ持って前世代へフォールバック: フェーズ B で検討） |
| Redis 障害 | リーダーは降格 → 全ノードが follower で操作は 503（`/api/arena/state` も不可）。復帰後に再選出、snapshot から再開。**単一プロセスへの自動縮退はしない**（2 アリーナになるため）。readiness を落としてトラフィックを外す |
| 内部トークン漏洩 | 外部 Ingress で `/api/internal/*` を遮断、トークンはローテーション可能（旧新 2 本許容）にする |
| フォロワーの token→pub キャッシュ | 欠けたら `/whoami`。リーダー交代時は新リーダーの snapshot から引き直す |
| ローリング更新 | `maxUnavailable: 0 / maxSurge: 1` を維持。旧リーダーは SIGTERM で `release` → 新 Pod が即取得。`terminationGracePeriodSeconds` と preStop で最後の snapshot を保存 |
| Node/v8 バージョン差 | イメージで Node 固定、snapshot version を上げる運用 |

## 11. ロールアウトと運用

- k8s（`kigawa-net-k8s` の `el-6/main/`）: `replicas: 2`、`REDIS_URL`（既存 `redis://redis:6379`）、`ARENA_CLUSTER=1`、`ARENA_INTERNAL_TOKEN`（Secret）、`POD_IP`（Downward API）。
- readiness: Redis へ ping できる + リーダーが判明している（リーダー不在が数秒続く間は NotReady にしない。Redis 不通のときだけ NotReady）。liveness は従来どおり。
- RollingUpdate: 旧 Pod が leader の間に新 Pod が follower で起動し、旧 Pod 終了時に引き継ぐ。**現行の「重なる数秒間に空アリーナが 2 つできる」問題がクラスタ有効時は解消**する（切替は snapshot 引き継ぎ）。
- メトリクス（`/api/internal/arena/metrics` か構造化ログ）:
  - `arena_role`（leader=1/follower=0）、`arena_term`、リース更新失敗数・降格回数（reason 別）
  - patch 遅延（リーダー flush 時刻 → フォロワー SSE 送出、`serverNow` 差）
  - SSE 接続数、再接続数、snapshot 再取得数、バックプレッシャ切断数
  - snapshot 保存サイズ・所要時間・失敗数、Stream 長
  - 内部プロキシのレイテンシ / 503 数
- 切り戻し: `ARENA_CLUSTER` を外して `replicas: 1`（`strategy` は元へ）。状態は Redis に残るが無害。

## 12. 採用しなかった選択肢

| 案 | 見送った理由 |
| --- | --- |
| 状態を Redis ハッシュに置き Lua で原子的に適用（arena-design §3.6 の元案） | 20Hz の tick・戦闘判定を Lua に移植するコストが大きく、エンジンの純粋性・既存テスト資産を捨てる。snapshot 14KB で足りる規模 |
| 全レプリカが tick（決定論的に同じ状態を持つ） | 入力順序の合意・rng 共有・時刻差が必要。単一リーダーのほうが単純 |
| Ingress のスティッキーセッション | 1 アリーナを共有できない（レプリカごとに別アリーナになる） |
| K8s Lease API でリーダー選出 | RBAC・クライアント依存が増える。Redis 既設なので `SET NX PX` で足りる |
| Redlock（複数 Redis） | Redis は 1 台前提。fencing term で十分 |
| Stream の patch 再生で engine 状態を復元 | §6 のとおり patch は情報が欠けていて不可能 |
| 操作列（input log）の Stream 再生で無損失化 | 決定論（rng・時刻）の整備が必要。snapshot を flush ごとにすれば欠損は ~100ms まで縮む（§5）ので当面不要 |
| Pub/Sub のみ（Stream なし） | 取りこぼしで SSE が毎回 snapshot 再取得になる。Last-Event-ID 再生に Stream が必要 |
| JSON snapshot | `Map` / 共有参照の再構築コードが要る。v8 なら同一性ごと復元できる（代償: Node バージョン依存） |

## 13. 実装フェーズと受け入れ条件

### フェーズ A: 骨格（今回・完了）

- `lib/arena/cluster/{types,memory,leader,snapshot}.ts` と `tests/cluster.test.ts`。アプリ未接続、Redis 依存なし。
- 受け入れ: `npm test` 全件成功（既存 + 新規 16 件）、`npm run build` 成功、既存ファイル（`lib/arena/*` と `app/**`）無変更。
  新規テスト: リース排他、失効後の引き継ぎ、Redis 不通時の自己降格、PatchLog の since、snapshot 復元の一致・参照同一性、復元後の tick で不変条件維持。

### フェーズ B: Redis 接続

- 実装済み: `ioredis` を追加し、`lib/arena/cluster/redis.ts` に `Lease` / `SnapshotStore` / `PatchLog` / `PatchBus` の Redis 実装（Lua で fencing）と `tests/cluster-redis.test.ts`。
- `ClusterHub` はフェーズ C-1 で実装済み（メモリバックエンドで検証。Redis バックエンドでの起動・`ARENA_CLUSTER=1` の接続は C-2）。
- 受け入れ: メモリ実装と同じ**契約テストを両実装に走らせて**通る。実 Redis を使うテストは `REDIS_URL` 指定時のみ実行（未指定は skip）。
  1 レプリカ + Redis で、プロセス再起動後に snapshot から復元して試合が続く（ClusterHub 実装後）。`ARENA_CLUSTER` 未設定では既存テストとビルドが無変更で通る。

実装メモ（`redis.ts`）

- `createRedisBackend({ url, keyPrefix?, nodeId, leaderUrl, ttlMs?, timers?, maxPatches?, commandTimeoutMs? })`。`lease` はその nodeId / leaderUrl に束縛された `Lease`（MemoryBackend の `lease(nodeId, url)` メソッドとは形が違い、プロパティ）。`ttlMs` は既定値の保持用（`acquire/renew` は呼び出し時の ttl を使う）。
- Lua は `defineCommand`（EVALSHA → NOSCRIPT で自動 EVAL）: `acquire`（`SET NX` 相当 + `INCR term` + leader-url）/ `renew` / `release`（値が自分のときだけ）/ snapshot 保存（term・seq fencing）/ patch 追記（term・seq 連続性 + `XADD MAXLEN ~`）/ `since` / `reset`。戻り値は数値（0/1、acquire は term）か JSON 文字列の配列（`since` は再生不可で nil → `null`）。
- snapshot は `Buffer` をそのまま hash の `data` に保存。load は `hmgetBuffer` で独立した `Uint8Array` に戻す。
- PatchBus は初回 `subscribe` で `duplicate()` した購読専用接続を作り、JSON を decode して購読者へ配る（壊れた payload は捨てる）。購読は 1 接続・1 チャンネル。再接続時は ioredis が自動再購読するが、**切断中の patch は届かない**ので、呼び出し側が `PatchLog.since` で補う。
- 接続: `lazyConnect` + `enableReadyCheck`。**起動時の接続失敗は即例外**（`redis connect failed (ECONNREFUSED)` のように URL を含まない文言に丸める）。確立後の切断は ioredis が自動再接続（`retryStrategy`）するが、`enableOfflineQueue: false` と `commandTimeout`（既定 2 秒）により、切断中・ハング中のコマンドは待たず reject する（リース更新が固まらず `LeaderElector` の自己降格が働く）。コマンド失敗にリトライはしない。
- Stream の `MAXLEN ~` は近似トリムなので件数は 1000 を少し超え得る（MemoryBackend の厳密な上限とは違う）。テストでは件数の厳密性を検証しない。

環境変数（フェーズ B 時点では `REDIS_URL` はテストのみが参照。残りはフェーズ C 以降で参照する予定の予約）

| 変数 | 用途 |
| --- | --- |
| `REDIS_URL` | Redis 接続先（認証情報は Secret。ログに出さない）。テストでは `ARENA_TEST_REDIS_URL` が優先 |
| `ARENA_CLUSTER` | `1` でクラスタ有効（§9）。未設定は現行のメモリ動作 |
| `ARENA_INTERNAL_TOKEN` | 内部 API の共有トークン（§7） |
| `ARENA_SNAPSHOT_MS` | snapshot 保存間隔（§5。既定 5000 の想定） |
| `POD_IP` | `arena:leader-url` を組み立てる Pod IP（§11） |

ローカル検証手順（実 Redis。Redis 7 以降を想定: `XRANGE` / Lua の挙動を確認する）

```
docker run --rm -p 6380:6379 redis:7-alpine
REDIS_URL=redis://127.0.0.1:6380 npm test        # cluster-redis.test.ts が実行される
npm test                                          # REDIS_URL 無し: Redis テストは skip
```

テストはユニークな keyPrefix（`test:<uuid>:`）配下だけを作り、前後で削除する（共有 Redis でも他のキーには触れない）。
リース失効のテストは実時間（TTL 300ms + sleep）を使う。

未検証事項（このフェーズ時点）

- **実 Redis での実行は未実施**（開発環境に Redis / docker が無いため）。型検査・ビルド・Redis なしのテスト（92 件）のみ確認済み。Lua スクリプトの構文・戻り値（特に `since` の nil / 空配列、`acquire` の term、`XRANGE` の `<seq>-0` 範囲）、ioredis の `defineCommand` 経由の Buffer 引数、`hmgetBuffer`、購読接続の再購読は、上のコマンドで `tests/cluster-redis.test.ts` を通して確認すること。
- 切断・復帰（Redis 再起動）時の ioredis の挙動（自動再接続・再購読・`commandTimeout`）は自動テスト無し。手動で Redis を止めて復帰させ、`LeaderElector` が降格→再選出することを確認する（フェーズ C）。
- Redis のバージョン差（6.2 未満の `XRANGE` 等）、`MAXLEN ~` の実際の残件数。

### フェーズ C: 内部プロキシ / SSE 中継

#### 実装済み（C-1: ClusterHub まで。メモリバックエンドで検証）

`lib/arena/cluster/{leaderClient,hub}.ts` と `tests/cluster-hub.test.ts`（13 件）。app / route には**未接続**。`ArenaHub` / `arena.ts` / `engine.ts` / `protocol.ts` は無変更
（`ClusterHub` はエンジン操作・flush・購読者管理を自前で持つ。`ArenaHub` と二重実装になるが、単一プロセス経路を一切変えないことを優先した）。

状態遷移

```
stopped --start--> follower --acquire--> leader(promoting) --復元・新 epoch・reset・空 patch--> leader(ready)
leader --lost / unreachable / stop--> follower      （tick・flush 停止、購読者は維持して PatchBus 中継へ）
promoting 失敗（snapshot が読めない / reset 拒否）--> リースを解放して出直す（読めないだけで空アリーナを始めない）
```

- 就任（`promote`）: `SnapshotStore.load` → `restoreArena`（**破損なら空で開始してログ**、読み込み自体の失敗は出直し）→ `PatchLog.reset(term)` → **新 epoch 採番** → seq = snapshot の seq から再開 →
  tick（既定 20Hz）開始 → **空 patch を 1 つ flush**（新 epoch を follower とその購読者に知らせる。epoch 不一致の購読者は snapshot を取り直す）→ 直後に snapshot 保存。
- tick は `isLeader` かつ `leaseValid` のときだけ。操作（`serve.*`）も同じ条件で、満たさなければ `ClusterError`（503）。
- flush（最大 10Hz）: `buildPatchRecord` → 自前 Ring → `WirePatch` を **PatchLog.append → PatchBus.publish**（直列。append が拒否＝fencing なら publish しない）と、ローカル購読者へ `frameFor`。
  ローカル配信は Redis を待たない。フォロワーの購読者には PatchBus 経由。
- フォロワーは PatchBus を常時購読。`term` が既知の最大より小さい patch は捨てる（旧リーダーの遅延配信）。購読者ごとに `(epoch, seq)` を持ち、**重複は無視、欠番・epoch 不一致は snapshot を取り直す**。
- snapshot 保存: 既定 5 秒ごと + join / leave 後（flush を挟んで journal を空にしてから）。失敗はログのみ（tick は止めない）。graceful `stop()` は最後に flush + 保存してリースを解放する。
- 不変条件検査（`checkInvariants`）は leader が 20 tick ごと。

SSE `subscribe(token, lastEventId, sink)`

- leader: `parseLastEventId` + 自前 Ring で再生、不可なら snapshot（現行 `ArenaHub` と同じ）。
- follower: 先に購読者として登録（patch をバッファ）→ 既知 epoch と一致し `PatchLog.since` で連続再生できれば差分、できなければ leader から snapshot を取得 → バッファのうち snapshot.seq より後を適用（欠番があれば取り直し、3 回で諦めて切断）。
  token→公開 ID は join / snapshot の結果をキャッシュ（無ければ snapshot 経路）。
- 取得失敗（リーダー不在など）は何も書かずに閉じて `ClusterError`（route では 503）。バックプレッシャ（`desiredSize` ≤ 0 が 3 回で切断）は `ArenaHub` と同じ。

操作の転送: `LeaderOps` / `LeaderClient`（`to(leaseInfo)`）。時刻はリーダーの時計で決める（引数に now なし）。転送先は `elector.leader`、無ければ `lease.current()`。`ClusterError` のときだけ 1 回引き直す。
`MemoryLeaderClient` は nodeId → hub の resolver で直接呼び、`unreachable` で転送失敗を再現できる。

presence（暫定）: フォロワーは接続数（token 単位）を `LeaderOps.presence(nodeId, conns)` で変化時と 5 秒ごとに報告。リーダーは自ノード + 各ノードの報告で `setOnline`。15 秒沈黙したノードは破棄。

テスト（`tests/cluster-hub.test.ts`、`ManualClock` + `MemoryBackend`、ノードのタイマー凍結で kill -9 / 一時停止を再現）

- 2 ノード同時 start でリーダー 1 つ・フォロワーは engine なし / フォロワーは tick せず seq が二重に進まない（PatchLog 末尾 = リーダー seq）。
- フォロワー経由の join / dir / move / leave がリーダーへ反映され、フォロワーの snapshot で見える。リーダー不在・転送失敗は `ClusterError`（503）。
- フォロワー購読者が連続 seq の patch を受ける。private attr は本人の駒の分だけ届き、観戦者には届かない。リーダーとフォロワーの同一 patch の内容が一致。
- Last-Event-ID の差分再生（snapshot なし）と、未知 epoch の snapshot フォールバック。presence で online / offline が切り替わる。
- フェイルオーバー: リース失効後に昇格 → term +1、新 epoch、プレイヤー・王・盤・フェーズが復元、tick 再開、購読者は新 epoch の snapshot から連続 patch、旧 epoch の Last-Event-ID は snapshot。
- 旧リーダー復帰: 自分のリース失効を検知して tick せず seq を進めない。新リーダーの PatchLog / snapshot（term 2）は壊れない。
- graceful stop の引き継ぎ、壊れた snapshot で空開始、snapshot 保存失敗でも flush が進む。

結果: `npm test` 105 件成功（既存 92 + 新規 13）、`npm run build` 成功。実 Redis は未使用。

#### 未実装（C-2 以降）

- `/api/internal/arena/{join,move,dir,hand,loadout,leave,snapshot,presence}` と `HttpLeaderClient`（`ARENA_INTERNAL_TOKEN`、`arena:leader-url` への転送、リーダー自身は直接呼ぶ）。
- route の `ArenaGateway` 化と `getArena()` のクラスタ分岐（`ARENA_CLUSTER=1`、動的 import、`ARENA_SNAPSHOT_MS` / `POD_IP` の配線）、Redis バックエンドでの `ClusterHub` 起動。
- `/whoami`（別レプリカでの token→pub 引き。現在は snapshot 経路で代替）、presence の本番経路・リーダー就任直後の `online` 再計算（snapshot の古い online が残る）。
- readiness、メトリクス（§11）、k8s。実 Redis での 2 プロセス統合試験・`npm run loadtest`。
- 既知の制約: PatchBus に購読失敗後の再試行は無い（`start()` は Redis に届かなければ reject）。Redis 切断中に落とした patch は購読者が欠番検知して snapshot 取り直しで補う。

受け入れ（フェーズ C 全体）: 以下は C-2 以降で実施する。

- 受け入れ: ローカルで 2 プロセス + Redis を起動し、(1) どちらに接続しても join / move / SSE が動き、全クライアントの盤面が一致、
  (2) リーダーを `kill -9` して 10 秒以内に再開（クライアントは再接続後に snapshot で復帰）、(3) viewer 別 attr が他者に漏れない（テストで固定）、
  (4) `npm run loadtest` で単一プロセスと同等の patch 遅延（p95）を確認。


### フェーズ D: 本番 2 レプリカ

- `kigawa-net-k8s` で `replicas: 2`、環境変数・Secret・readiness・Ingress の内部 API 遮断。
- 受け入れ: ステージング相当で RollingUpdate 中にダウンタイム・空アリーナの二重化が出ない。リーダー Pod 削除で 10 秒以内に復旧。
  メトリクスと再接続数のダッシュボード/アラート。切り戻し手順を実演して確認。
