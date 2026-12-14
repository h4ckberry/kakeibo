# LINE 連携・処理履歴・ミニアプリ 設計（LLD）

レシート取り込みジョブの結果を LINE に通知し、LINE ミニアプリで家計簿の状況を確認できるようにする仕組みの仕様をまとめる。改修や障害対応のときの参照用。

- 実環境の値（チャネル ID、LIFF ID、URL、バケット名、LINE ユーザー ID など）は本書には書かず、`<PLACEHOLDER>` で表す。実際の値は `line-integration.local.md`（Git 管理外）を参照する。
- トークンなどの秘密情報は、どの文書にも書かない。Secret Manager にのみ保存する。

関連: [HLD](../hld/architecture.md) / [GCP インフラ LLD](./gcp-infrastructure.md) / [ADR 0004](../adr/0004-use-line-for-notifications-and-viewing.md) / [ADR 0005](../adr/0005-store-run-history-in-object-storage.md)

---

## 1. 全体像

```
[Cloud Scheduler 毎日 01:00 JST]
        │
        ▼
Cloud Run Job (kakeibo-job)            src/index.ts → runtime/run-cloud-run-job.ts
   for each user config (Parameter Manager):
     ├─ 取り込み: Drive inbox → Azure OpenAI → 照合 → Sheets（FYxx / 要確認）→ processed へ移動
     ├─ 処理履歴: GCS <RUN_HISTORY_BUCKET>/runs/user=<id>/date=<JST日付>/<時刻>_<実行名>.json
     └─ 通知:     LINE Messaging API push → config.lineUserIds の各宛先
                                   │
LINE 公式アカウント「<ACCOUNT_NAME>」  ◀┘   トーク画面下部にリッチメニュー（4ボタン）
        │ ボタン → https://miniapp.line.me/<LIFF_ID_PROD>?tab=<tab>
        ▼
LINE ミニアプリ（LIFF / Web ページ）    src/web/public/*
        │ Authorization: Bearer <LIFF ID トークン>
        ▼
Cloud Run Service (kakeibo-web)        src/web/server.ts
   ├─ ID トークンを LINE の verify API で検証 → LINE ユーザー ID
   ├─ lineUserIds にその ID を含む user config だけを返す
   └─ 読み取り: Sheets（FY・要確認）/ Drive（inbox 件数）/ GCS（処理履歴）
```

- ジョブとサービスは**同じコンテナイメージ**を使う。サービスは起動コマンドだけ `bun run src/web/server.ts` に上書きしている。
- 実行用のサービスアカウントも、ジョブとサービスで共通（`<RUNTIME_SA>`）。Sheets と Drive は、このサービスアカウントに共有されている前提。

---

## 2. LINE 側のリソース

| リソース | 内容 | 備考 |
|---|---|---|
| プロバイダー | `<PROVIDER_NAME>` | **通知用とミニアプリ用のチャネルは、必ず同じプロバイダーに置く**。LINE ユーザー ID はプロバイダーごとに異なるため、別のプロバイダーにすると認可の照合ができなくなる |
| LINE 公式アカウント | `<ACCOUNT_NAME>`（未認証アカウント・コミュニケーションプラン） | 応答メッセージはオフ、Webhook は未使用 |
| Messaging API チャネル | 公式アカウントから有効化したもの | 長期のチャネルアクセストークンを Secret Manager の `line-channel-access-token` に保存 |
| LINE ミニアプリチャネル | 開発用 / 審査用 / 本番用の3つが自動で作られる | 未認証ミニアプリとして**本番用を公開済み**。開発用は管理者とテスターしか開けない |

### ミニアプリチャネルの設定（本番用）
- エンドポイント URL: `<WEB_SERVICE_URL>`（Cloud Run Service の URL）
- Scope: `openid`（必須。ID トークンの発行に使う）
- LIFF URL: `https://miniapp.line.me/<LIFF_ID_PROD>`

### 制約（未認証ミニアプリ・無料プラン）
- 「LINEで探す」やホームタブには表示されない。友だち追加とリッチメニュー、または URL から開く。
- 画面サイズは Full のみ。1チャネルにつき1アプリ。
- push メッセージは無料プランで**月200通まで**（宛先1人につき1通と数える）。

---

## 3. LINE 通知（push）

実装: `src/services/notify.ts`、呼び出し元: `src/runtime/run-cloud-run-job.ts`

### 送信条件
- user config ごとに、次のどちらかに当てはまるときだけ送る（`shouldNotify`）。
  - その実行で inbox にファイルがあった（`found > 0`）
  - エラーがあった、またはバッチ全体が例外で止まった
- inbox が空で何も起きなかった日は送らない。
- 宛先は `config.lineUserIds` の全員。未設定、または空の設定には送らない。
- 環境変数 `LINE_CHANNEL_ACCESS_TOKEN` が未設定なら、WARN ログを出して送信をスキップする。

### メッセージ書式（テキスト1通）
```
📒 取り込み結果 [<userId>] 12/13 01:00
✅ 1ファイル → 38行（FY26 38）
🟡 要確認 3件（要確認シート）
・22:36:08.pdf p2: 品目の合計 ¥3,200 がレシートの合計 ¥2,934 と一致しない（差 +266）
⚪ レシート以外 1件
・…
❌ エラー 1件
・…
📥 inbox に残したファイル 1件（次回再処理）
```
- ファイル名の先頭の「スキャン YYYY/MM/DD 」は省略して表示する。
- 各一覧は最大10件まで表示し、それ以上は「ほか N 件」とまとめる。全体は4,500文字で切る（LINE の上限は5,000文字）。
- 例外で止まった場合は「❌ 処理が途中で失敗しました」と、エラーの内容を送る。

### API 呼び出し
- `POST https://api.line.me/v2/bot/message/push`。`X-Line-Retry-Key` に UUID を付けて、再送しても重複しないようにしている。
- 送信に失敗したら ERROR ログ（`Failed to send LINE report`）を出し、ジョブの終了コードを 1 にする。

---

## 4. 処理履歴（Run history）

実装: `src/services/run-history.ts`、ファイルごとの集計: `summarizeFile()`（`src/services/batch.ts`）

### 保存場所
```
gs://<RUN_HISTORY_BUCKET>/runs/user=<userId>/date=<YYYY-MM-DD JST>/<HHmmss JST>_<CLOUD_RUN_EXECUTION>.json
```
- Hive 形式（`key=value`）のパスにしてあるので、将来 BigQuery の外部テーブルからそのまま `user` と `date` でパーティションできる。
- **inbox が空の実行も保存する**。ミニアプリの「最終実行」の表示に使う。
- Cloud Run の外で実行したときは、実行名が `local` になる。

### スキーマ（schemaVersion 1）
```jsonc
{
  "schemaVersion": 1,
  "executionName": "kakeibo-job-xxxxx",
  "userId": "family",
  "startedAt": "ISO8601 (UTC)",
  "finishedAt": "ISO8601 (UTC)",
  "outcome": "success" | "failed",   // failed = exitCode 1 または例外
  "result": {                         // バッチが最後まで動いたときだけ
    "found": 1, "analyzed": 1, "appended": 38, "appendedByFy": {"FY26": 38},
    "reviewed": 3, "moved": 1, "exitCode": 0,
    "files": [{
      "fileId": "...", "fileName": "...", "pageCount": 13,
      "appendedRows": 38, "amount": 12345,
      "reviewPages": [2, 3, 13], "skippedPages": [],
      "status": "moved" | "left_in_inbox"
    }],
    "errors": [{ "fileId": "...", "fileName": "...", "page": 2, "stage": "review", "message": "...", "unreadable": false }]
  },
  "failure": "例外のメッセージ"         // 例外で止まったときだけ
}
```
- スキーマを変えるときは `RUN_RECORD_SCHEMA_VERSION` を上げ、読み取り側（`src/web/aggregate.ts` の `toRunSummary`）で古いバージョンも読めるようにする。
- 保存に失敗したら ERROR ログ（`Failed to save run history`）を出し、終了コードを 1 にする。

### ジョブの終了コード（参考）
- 1 になるのは、ダウンロード、API、Sheets、Drive、履歴の保存、LINE 送信の失敗といった**システムの問題**のときだけ。
- 要確認になったページや、レシート以外のページ（`unreadable`）では 1 にしない（`exitCodeFor`）。

---

## 5. LINE ミニアプリ

### 5.1 画面
実装: `src/web/public/index.html` / `app.js` / `style.css`（フレームワークなし。表示する値はすべて `textContent` で入れ、HTML として解釈させない）

| タブ (`?tab=`) | 表示内容 |
|---|---|
| `home` | 今月の支出（取り込み済みの分）と先月との差。未処理・要確認・今月のレシート枚数。最終実行の日時。最近の取り込み（レシートがあった実行または失敗した実行を最大5件。ファイルごとの内訳付き） |
| `review` | 要確認シートの内容（新しい順に最大30件）。店舗名、日付、理由、元ファイルへのリンク（`https://drive.google.com/file/d/<fileId>/view`） |
| `ingest` | 直近12か月の月ごとのレシート枚数と行数、inbox の未処理件数 |
| `spend` | 直近12か月の月別支出、今月と先月の大項目別の支出 |

- 見られる家計簿が複数ある人には、ヘッダーに切り替えの選択欄を表示する。
- 未登録の人には「まだ家計簿が登録されていません」と、**その人の LINE ユーザー ID** を表示する（登録の受付用）。

### 5.2 起動の流れ
1. `liff.init({ liffId, withLoginOnExternalBrowser: true })`。LIFF ID は、サーバーが `index.html` の `{{LIFF_ID}}` を環境変数の値で置き換えて渡す。
2. ログインしていなければ `liff.login()`。
3. `GET /api/me` で、見られる家計簿の一覧を取得する。
4. URL の `?tab=` で最初に開くタブを決める（不正な値は無視して home を開く）。
5. `GET /api/dashboard?user=<id>` で表示する内容を取得する。
6. API が 401 を返したら（ID トークンの期限切れ）、`liff.logout()` → `liff.login()` でログインし直す。

### 5.3 API
実装: `src/web/server.ts`（`Bun.serve`）

| パス | 認証 | 応答 |
|---|---|---|
| `GET /` | 不要 | `index.html`（LIFF ID を埋め込んだもの） |
| `GET /app.js`, `/style.css` | 不要 | 静的ファイル |
| `GET /healthz` | 不要 | `ok` |
| `GET /api/me` | 必要 | `{ lineUserId, users: string[] }` |
| `GET /api/dashboard?user=<id>` | 必要 | `Dashboard`（`src/web/dashboard.ts`）。見る権限のない id には 403 |
| その他 | – | 404 |

- 認証エラーは 401 `{error:"unauthorized"}`、それ以外の失敗は 500 `{error:"internal"}`。詳細はログにだけ出す。
- 全応答に `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` を付ける。
- インスタンス内のキャッシュ: user config は5分、ダッシュボードは user ごとに60秒。

### 5.4 集計の定義（`src/web/aggregate.ts`）
- **月**: 行の**レシートの日付**で数える（取り込んだ日ではない）。
- **読み込む範囲**: 直近12か月にかかる FY シート（`FYxx`）の `A2:G`。日付は、Sheets のシリアル値と `YYYY-MM-DD` / `YYYY/M/D` の文字列の両方に対応する。金額は `¥`・`,`・`円` を取り除いて数値にする。
- **レシート枚数**: （日付, 店舗名）の組の数で数える（近似値）。
- **大項目**: C列の値。空のときは「未分類」として数える。
- **支出**: 値引き行（マイナス）や外税の行も含めた合計なので、実際に支払った金額に近くなる。
- **要確認**: 要確認シートの全行。解決済みかどうかは管理していない（§10 参照）。
- **未処理**: inbox にある PDF・画像の数。取得に失敗したときは `null`（画面では「-」）。

---

## 6. 認証・認可

実装: `src/web/auth.ts`

1. クライアントは `liff.getIDToken()` で取得した ID トークンを `Authorization: Bearer` で送る。
2. サーバーはトークンの `aud`（チャネル ID）を読み、`LINE_LOGIN_CHANNEL_IDS` に含まれていなければ、LINE に問い合わせずに 401 を返す。
3. `POST https://api.line.me/oauth2/v2.1/verify`（`id_token`, `client_id=aud`）で検証する。署名、有効期限、発行先は LINE が確認する。検証が通ったときに返る `sub` を、LINE ユーザー ID として扱う（トークン本文の `sub` は信用しない）。
4. **認可**: user config のうち、`lineUserIds` にその `sub` を含むものだけを見られる。**通知の宛先と閲覧権限は同じ設定**で管理している。
5. スプレッドシートやフォルダの ID はクライアントに返さない。返すのは集計結果と、要確認の元ファイルへのリンク（Drive のファイル ID）だけ。

注意: サービスは `--allow-unauthenticated`（公開）で動かしている。LIFF のエンドポイントはインターネットから届く必要があるためで、データは上記の検証を通った人にしか返さない。

---

## 7. リッチメニュー

実装: `src/scripts/rich-menu.ts`（定義）、`src/scripts/setup-rich-menu.ts`（登録）、画像: `assets/rich-menu.svg`（元データ）と `assets/rich-menu.png`

- サイズ 2500×843（コンパクト）。横に4つのボタン（各625px）を並べる: ホーム / 要確認 / 取り込み / 支出。
- 各ボタンの動作は `uri`: `https://miniapp.line.me/<LIFF_ID_PROD>?tab=<home|review|ingest|spend>`。
- `chatBarText`「家計簿メニュー」、`selected: true`（最初から開いた状態）。
- **友だち全員に表示される既定のメニュー**として登録する。登録スクリプトは、新しいメニューを作って既定に設定したあと、古いメニューをすべて削除する（何度実行しても同じ状態になる）。

---

## 8. 設定値

### 8.1 Parameter Manager（`user_configs`、YAML 配列）
```yaml
- id: "family"                       # 表示名にも使う
  spreadsheetId: "<SPREADSHEET_ID>"
  driveInboxFolderId: "<FOLDER_ID>"
  driveProcessedFolderId: "<FOLDER_ID>"
  lineUserIds:                       # 任意。通知の宛先 兼 ミニアプリで見られる人
    - "U<32桁の16進数>"
```
- スキーマ: `UserConfigSchema`（`src/types.ts`、`.strict()`）。**知らないキーがあると読み込みに失敗する**ので、キーを追加するときは先にコードをデプロイする。
- バージョンは変更せず、新しいバージョン（v5, v6…）を作る。ジョブとサービスの `USER_CONFIGS_VERSION` を両方更新すること。

### 8.2 環境変数

| 変数 | Job | Service | 内容 |
|---|:-:|:-:|---|
| `USER_CONFIGS_PARAMETER` | ✅ | ✅ | Parameter Manager のパラメータ名 |
| `USER_CONFIGS_VERSION` | ✅ | ✅ | 使うバージョン（**両方そろえる**） |
| `LINE_CHANNEL_ACCESS_TOKEN` | ✅（Secret） | – | `line-channel-access-token:latest` |
| `RUN_HISTORY_BUCKET` | ✅ | ✅ | 処理履歴のバケット |
| `CLOUD_RUN_EXECUTION` | 自動 | – | Cloud Run Jobs が自動で設定する |
| `LIFF_ID` | – | ✅ | ページに埋め込む LIFF ID（本番用） |
| `LINE_LOGIN_CHANNEL_IDS` | – | ✅ | 受け付ける ID トークンのチャネル ID（カンマ区切り。開発用と本番用） |
| `PORT` | – | 自動 | Cloud Run が設定する（既定は 8080） |

環境変数の検証: Job は `src/env.ts`、Service は `src/web/env.ts`（Azure の設定は不要）。

### 8.3 Secret Manager
| シークレット | 用途 | 読めるもの |
|---|---|---|
| `line-channel-access-token` | Messaging API の長期トークン | `<RUNTIME_SA>`（このシークレットだけ secretAccessor） |

---

## 9. GCP リソースと IAM

| リソース | 設定 |
|---|---|
| Cloud Run Job `kakeibo-job` | 取り込み・履歴の保存・通知。タイムアウト 3600 秒、リトライ 0 |
| Cloud Run Service `kakeibo-web` | `--command bun --args run,src/web/server.ts`、公開、最小0台・最大2台、512Mi、1 vCPU |
| GCS `<RUN_HISTORY_BUCKET>` | asia-northeast1、均一なアクセス制御、公開アクセスの防止を強制 |

| 主体 | ロール | 対象 |
|---|---|---|
| `<RUNTIME_SA>` | `storage.objectCreator`, `storage.objectViewer` | 履歴のバケット |
| `<RUNTIME_SA>` | `secretmanager.secretAccessor` | `line-channel-access-token` |
| `<RUNTIME_SA>` | `parametermanager.parameterAccessor` | プロジェクト |
| CI 用の SA | `run.admin` | プロジェクト（ジョブとサービスの更新） |

---

## 10. デプロイ

- main に push すると、GitHub Actions（`.github/workflows/deploy-cloud-run-job.yml`）が次を順に実行する。
  1. ビルドして Artifact Registry に push
  2. Job のイメージを更新
  3. **Service のイメージを更新**（`kakeibo-web` がなければスキップ）
  4. **Job を1回実行**（inbox に何かあれば本番で処理される）
- 環境変数やシークレットの変更は CI では行わない。`gcloud run jobs update` / `gcloud run services update` で個別に変更する。
- Service を作り直す場合の初回作成:
  ```sh
  gcloud run deploy kakeibo-web --region asia-northeast1 --image <IMAGE_URI> \
    --command bun --args run,src/web/server.ts \
    --service-account <RUNTIME_SA> --allow-unauthenticated \
    --min-instances 0 --max-instances 2 --memory 512Mi --cpu 1 \
    --set-env-vars "^|^USER_CONFIGS_PARAMETER=<...>|USER_CONFIGS_VERSION=<vN>|RUN_HISTORY_BUCKET=<...>|LIFF_ID=<LIFF_ID_PROD>|LINE_LOGIN_CHANNEL_IDS=<DEV_ID>,<PROD_ID>"
  ```
  URL が変わったら、ミニアプリチャネルのエンドポイント URL も更新する。

---

## 11. 運用手順

### 家族（閲覧・通知の受け手）を追加する
1. 公式アカウントを友だち追加してもらう（QR コード: Official Account Manager →「友だちを増やす」）。
2. リッチメニューの「ホーム」を押してもらい、表示された `U…` を送ってもらう。
3. 現在のバージョンを元に、`lineUserIds` に ID を追加した新しいバージョンを作る。
   ```sh
   export CLOUDSDK_API_ENDPOINT_OVERRIDES_PARAMETERMANAGER=https://parametermanager.asia-northeast1.rep.googleapis.com/
   gcloud parametermanager parameters versions render <vN> --parameter user_configs \
     --location asia-northeast1 --format="value(renderedPayload)" | base64 -d > /tmp/uc.yaml
   # /tmp/uc.yaml を編集
   gcloud parametermanager parameters versions create <vN+1> --parameter user_configs \
     --location asia-northeast1 --payload-data-from-file=/tmp/uc.yaml
   rm /tmp/uc.yaml
   ```
4. Job と Service の両方の `USER_CONFIGS_VERSION` を更新する。
   ```sh
   gcloud run jobs update kakeibo-job --region asia-northeast1 --update-env-vars USER_CONFIGS_VERSION=<vN+1>
   gcloud run services update kakeibo-web --region asia-northeast1 --update-env-vars USER_CONFIGS_VERSION=<vN+1>
   ```
5. 本人にミニアプリを開き直してもらい、家計簿が表示されることを確認する。サービスは最大5分間、古い設定をキャッシュしている。

### テスト通知を送る（トークンを手元に出さない）
```sh
gcloud run jobs execute kakeibo-job --region asia-northeast1 --wait \
  --args="^|^bun|-e|import { pushLineMessage } from './src/services/notify'; await pushLineMessage(process.env.LINE_CHANNEL_ACCESS_TOKEN ?? '', '<LINE_USER_ID>', 'テスト通知です');"
```

### リッチメニューを変更する
1. `assets/rich-menu.svg` を編集して PNG に変換する（`rsvg-convert -w 2500 -h 843 assets/rich-menu.svg -o assets/rich-menu.png`。1MB 以下にする）。
2. ボタンの数や配置を変えるときは、`src/scripts/rich-menu.ts` も修正する（テスト: `src/tests/web.test.ts`）。
3. コミットして push し、デプロイが終わってから次を実行する。
   ```sh
   gcloud run jobs execute kakeibo-job --region asia-northeast1 --wait \
     --args="bun,run,src/scripts/setup-rich-menu.ts,<LIFF_ID_PROD>"
   ```

### チャネルアクセストークンを再発行した
1. Secret Manager の `line-channel-access-token` に新しいバージョンを追加する（コンソールから。チャットやコマンドの履歴に値を残さない）。
2. ジョブは `latest` を参照しているので、次の実行から新しいトークンが使われる。古いバージョンは無効にする。

### ミニアプリの LIFF ID やチャネルを変える
- `LIFF_ID` と `LINE_LOGIN_CHANNEL_IDS` を `gcloud run services update` で変更する。
- リッチメニューの URL にも LIFF ID が入っているので、リッチメニューも登録し直す。

### ログの見方（Cloud Logging）
| 調べたいこと | フィルタ |
|---|---|
| ジョブの実行ごとのログ | `resource.type="cloud_run_job" labels."run.googleapis.com/execution_name"="<実行名>"` |
| 通知の失敗 | `jsonPayload.message="Failed to send LINE report"` |
| 履歴の保存の失敗 | `jsonPayload.message="Failed to save run history"` |
| ミニアプリの API のエラー | `resource.type="cloud_run_revision" resource.labels.service_name="kakeibo-web" severity>=ERROR` |

---

## 12. トラブルシューティング

| 症状 | 考えられる原因 | 対処 |
|---|---|---|
| 通知が届かない | 友だち追加していない／ブロックしている／`lineUserIds` に入っていない／月200通の上限に達した／トークンが無効 | ログの `Failed to send LINE report` で LINE API の応答を確認する |
| 通知がまったく来ない（エラーもない） | inbox が空（正常）／`LINE_CHANNEL_ACCESS_TOKEN` が未設定（WARN が出る） | ジョブの環境変数を確認する |
| ミニアプリで「まだ家計簿が登録されていません」 | その ID が `lineUserIds` に入っていない／別のプロバイダーのチャネルで開いている | §11 の手順で追加する。プロバイダーを確認する |
| ミニアプリで「読み込みに失敗しました」 | Sheets・Drive・GCS の読み取りに失敗した | Service の ERROR ログを確認する。SA の共有設定や IAM を確認する |
| 開くたびにログインし直しになる | `LINE_LOGIN_CHANNEL_IDS` にそのチャネルが入っていない／Scope に `openid` がない | チャネル ID と Scope を確認する |
| 「LIFF ID が不正」などのエラー | 開いた LIFF URL と `LIFF_ID` が一致しない（開発用の URL で開いた など） | 本番用の URL で開く |
| ジョブが「設定の読み込みに失敗」する | YAML に知らないキーがある（`.strict()`） | コードを先にデプロイする。YAML を確認する |

---

## 13. ソースコード対応表

| ファイル | 役割 |
|---|---|
| `src/services/notify.ts` | 通知の条件、メッセージ組み立て、push 送信 |
| `src/services/run-history.ts` | 履歴の作成、オブジェクト名、GCS への保存 |
| `src/services/batch.ts` | `summarizeFile`（ファイルごとの集計）、`exitCodeFor` |
| `src/runtime/run-cloud-run-job.ts` | ユーザーごとの実行 → 履歴の保存 → 通知 |
| `src/web/server.ts` | ルーティング、認証の適用、キャッシュ |
| `src/web/auth.ts` | ID トークンの検証、閲覧できる設定の絞り込み |
| `src/web/dashboard.ts` | Sheets・Drive・GCS からの読み取り |
| `src/web/aggregate.ts` | 集計（純粋関数） |
| `src/web/env.ts` | Service の環境変数の検証 |
| `src/web/public/*` | ミニアプリの画面 |
| `src/scripts/rich-menu.ts`, `setup-rich-menu.ts` | リッチメニューの定義と登録 |
| `assets/rich-menu.*` | リッチメニューの画像 |
| テスト | `src/tests/notify.test.ts`, `run-history.test.ts`, `web.test.ts` |

---

## 14. 既知の制約と今後の課題

- **要確認の解決管理がない**: シートの行は増える一方。案: シートに「対応済み」列を追加し、ミニアプリでは未対応の行だけを表示する。
- **重複取り込みの検知がない**: 同じレシートを2回スキャンすると、二重に書き込まれる可能性がある。
- **レシート枚数は近似値**: （日付, 店舗）の組で数えているため、同じ日に同じ店で2回買い物をすると1枚と数える。
- **月次レポートと予算（段階4）は未実装**: 予算を user config に追加し、`spend` タブに進捗を表示する。月初に前月のまとめを通知する。
- **BigQuery への移行**: `dashboard.ts` の読み取り部分を差し替える。処理履歴はすでに Hive 形式のパスなので、外部テーブルにできる。
- **グループへの通知**: グループ ID を取得するには Webhook が必要。現在は個人宛てのみ。
- **ミニアプリの開発用チャネル**: Service は本番用の LIFF ID を埋め込んでいるため、開発用の URL では開けない。検証用の環境が必要になったら、Service をもう1つ立てる。
