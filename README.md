# じゃんけんチェス（オンライン対戦）

リアルタイム三すくみチェス。王にグー・チョキ・パーを 1 回ずつ当てたら勝ち。
ルールの原典は [janken-chess.md](./janken-chess.md)。

## 起動

```bash
npm install
npm run dev
```

http://localhost:3000 を開く。

## 遊び方

1. 「部屋を作る」を押す。
2. 表示された 4 文字の部屋コードを相手に共有する。
3. 相手はトップでコードを入力して「参加」。
4. 2 人目が入った瞬間に試合開始。手番はなく、両者が同時に動かせる。

同じブラウザで試すなら、シークレットウィンドウでもう 1 つ開くと 2 人対戦できます。

### CPU と対戦

トップの「CPU と対戦」で難易度（弱い／普通／強い）を選ぶと、1 人で遊べます。
CPU はサーバー側で動き、相手の属性は戦闘で公開されたものだけを見て判断します。

## アリーナ（設計中）

10〜30 人が 1 つの盤面に **1 人 1 駒**で参加し、2 チームで戦う常設モードを設計中。
王はチームに 1 つを共有し、敵駒の進入（犠牲）で被弾が溜まる。
仕様は [arena-design.md](./arena-design.md)。実装は未着手。

## 実装

| パス | 役割 |
| --- | --- |
| `lib/types.ts` | クライアントとサーバーで共有する型 |
| `lib/game.ts` | 盤・移動・じゃんけん・王被弾・復活・時間切れ・NPC のエンジン |
| `app/api/game/route.ts` | 部屋の作成 |
| `app/api/game/[id]/route.ts` | 参加 / 手の適用 / 状態取得 / SSE 配信 |
| `app/room/[id]/page.tsx` | 盤面 UI（SSE で 250ms ごとに状態更新） |
| `app/page.tsx` | ロビー |
| `app/icon.svg` / `app/favicon.ico` / `app/apple-icon.png` | ファビコン（グー・チョキ・パーと三すくみの循環） |

- 状態はサーバーのメモリ（`globalThis`）に保持。**単一の Node プロセス前提**。
- 相手の駒の属性はクライアントに送らない。戦闘・王被弾のときだけログで公開する。
- 移動・クールダウン・復活はすべてサーバー時刻で判定する。

## デプロイ上の注意

メモリ保持のため、Vercel のサーバーレス関数や複数インスタンスでは対戦が成立しない。
`next start` を 1 プロセスで動かす環境（VPS、Docker、単一 Node サーバー）で使う。
複数インスタンスに広げる場合は、状態を Redis などに移し、SSE を Pub/Sub に置き換える。

## デプロイ（本番）

- URL: https://el-6.kigawa.net
- 経路: GitHub Actions → Harbor (`harbor.kigawa.net/private/el-6`) → `kigawa-net-k8s` のマニフェスト更新 → ArgoCD
- アプリのリポジトリ: `kigawa01/el-6`（main への push で自動デプロイ）
- マニフェスト: `kigawa-net/kigawa-net-k8s` の `el-6/main/` と `apps/el-6-main.yml`
- 状態をメモリに持つため **replicas: 1 / strategy: Recreate**。Pod が再起動すると対戦中の部屋は消える。
- Markdown だけの変更ではデプロイを走らせない（`.github/workflows/deploy.yml` の `paths-ignore`）。

## 未実装

- アリーナモード（設計は [arena-design.md](./arena-design.md)）
- 切断・投了・再接続の明示的な処理
- 観戦者の属性非表示は実装済みだが、観戦専用 UI は最小限
