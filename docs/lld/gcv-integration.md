# GCV 連携設計（LLD）

homelab 側の GCV（`po-orchestrator` 等）から `kakeibo` の家計簿サマリ・処理状況・要確認情報を安全に取得し、将来的な運用連携や解析プロバイダ差し替えへ拡張するための仕様をまとめる。

- 実環境の URL、トークン、ユーザー ID などの実値は本書に書かず、`<PLACEHOLDER>` で表す。トークンなどの秘密情報は Secret Manager（および GCV 側のシークレット管理）にのみ保存する。

関連: [HLD](../hld/architecture.md) / [GCP インフラ LLD](./gcp-infrastructure.md) / [LINE 連携 LLD](./line-integration.md)

---

## 1. Phase 1: 読取専用内部 API（`GET /api/internal/summary`）

### 1.1 目的
- 既存の `/api/dashboard` は LINE ミニアプリ（LIFF）発行の ID トークン検証を前提としているため、サーバー間クライアント（GCV / `po-orchestrator`）から直接呼び出せない。
- 既存の集計ロジック（`buildDashboard()`）とキャッシュ（`dashboardCache`）をそのまま流用した、最小構成の読取専用エンドポイントを追加する。

### 1.2 エンドポイント仕様

実装: `src/web/server.ts`、`src/web/env.ts`

| 項目 | 内容 |
|---|---|
| メソッド・パス | `GET /api/internal/summary` |
| クエリパラメータ | `user=<userId>`（任意。未指定時は `userConfigs` の先頭ユーザーを対象とする） |
| 認証 | `Authorization: Bearer <INTERNAL_API_TOKEN>`（`crypto.timingSafeEqual` による定数時間比較） |
| レスポンス形式 | `application/json`（`src/web/dashboard.ts` の `Dashboard` 型と同一） |
| セキュリティヘッダー | `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` |
| キャッシュ | `userConfigs` は 5 分、`Dashboard` は `userId` ごとに 60 秒（`/api/dashboard` と共有） |

### 1.3 ステータスコード

| ステータス | 条件 | 応答ボディ |
|---|---|---|
| `200` | 認証成功かつ対象ユーザーが存在 | `Dashboard` JSON（`userId`, `generatedAt`, `currentMonth`, `inboxWaiting`, `lastRunAt`, `runs`, `reviewCount`, `reviews`, `months`, `categories`） |
| `401` | `Authorization: Bearer` 欠如、またはトークン不一致 | `{"error":"unauthorized"}` |
| `404` | `INTERNAL_API_TOKEN` 未設定（機能無効）、または対象ユーザー不在 | `{"error":"not found"}` |
| `405` | `GET` 以外の HTTP メソッド | `Method Not Allowed` |
| `500` | Parameter Manager / Sheets / Drive / GCS 読み取り失敗等 | `{"error":"internal"}` |

- 既存の `/api/me` および `/api/dashboard` の認証・認可・挙動には一切変更を加えない。

---

## 2. 環境変数・シークレット設定手順（Phase 1）

### 2.1 環境変数

| 変数 | Job | Service (`kakeibo-web`) | 内容 |
|---|:-:|:-:|-|
| `INTERNAL_API_TOKEN` | – | 任意（Secret 推奨） | `/api/internal/summary` 用の共有 Bearer トークン。未設定時はエンドポイント自体が 404 を返す |

- バリデーションは `src/web/env.ts` で `z.string().min(1).optional()` として行う（空文字は起動時エラー）。

### 2.2 Cloud Run Service への設定（Secret Manager 経由）

`kakeibo-web` は `--allow-unauthenticated` で公開されているため、推測不可能な十分な強度（例: 32 バイト以上のランダム文字列）を Secret Manager に格納して参照する。

1. トークンを生成し Secret Manager に登録する。
   ```sh
   openssl rand -hex 32 | gcloud secrets create <INTERNAL_API_TOKEN_SECRET> \
     --project <GCP_PROJECT_ID> \
     --replication-policy=automatic \
     --data-file=-
   ```
2. 実行用サービスアカウント `<RUNTIME_SA>` に参照権限を付与する。
   ```sh
   gcloud secrets add-iam-policy-binding <INTERNAL_API_TOKEN_SECRET> \
     --project <GCP_PROJECT_ID> \
     --member="serviceAccount:<RUNTIME_SA>" \
     --role="roles/secretmanager.secretAccessor"
   ```
3. `kakeibo-web` にシークレットをマウントする（CI は環境変数・シークレットを変更しないため手動で適用）。
   ```sh
   gcloud run services update kakeibo-web \
     --region <CLOUD_RUN_REGION> \
     --project <GCP_PROJECT_ID> \
     --update-secrets=INTERNAL_API_TOKEN=<INTERNAL_API_TOKEN_SECRET>:latest
   ```
4. GCV（`po-orchestrator`）側にも同一の `<INTERNAL_API_TOKEN>` をシークレットとして設定する。

### 2.3 動作確認

```sh
# 正常系（先頭ユーザー）
curl -fsS -H "Authorization: Bearer <INTERNAL_API_TOKEN>" \
  "https://<WEB_SERVICE_HOST>/api/internal/summary"

# 正常系（ユーザー指定）
curl -fsS -H "Authorization: Bearer <INTERNAL_API_TOKEN>" \
  "https://<WEB_SERVICE_HOST>/api/internal/summary?user=<USER_ID>"
```

---

## 3. 将来の構想

### 3.1 レシート解析プロバイダの差し替え設計（GCV サブスク枠の活用）

現状のレシート画像解析は、`src/services/analyze-page.ts` から `src/services/receipt.ts` の `analyzeReceipt()` を呼び出し、内部の `createFoundryProvider()` 経由で Azure OpenAI へ `generateObject()` リクエストを送る 1 箇所に集約されている。

今後、従量課金 API（Azure OpenAI）への依存・コストを抑えるため、**`src/services/receipt.ts` のプロバイダ境界（`createFoundryProvider` / モデル呼び出し部）を差し替え可能な構造に保ち、GCV 側のサブスク枠（`agy` / `claude` CLI 等）へ切り替えられる設計方針**とする。

- **差し替え境界**:
  - プロンプト組み立て（`prompts/system.md`, `prompts/analyze-receipt.md`、カテゴリ・Few-Shot 注入）と、外税推定（`inferAddOnTax` / `toAddOnTaxRows`）、照合・再読取（`src/services/review.ts`, `src/services/analyze-page.ts` の `MAX_ANALYSIS_ATTEMPTS = 2`）は**プロバイダ非依存のドメインロジック**として維持する。
  - 差し替え対象は「画像バッファ＋システムプロンプト＋ユーザープロンプトを受け取り、`ReceiptAnalysisSchema`（Zod）に準拠した JSON を返す」層のみに限定する。
- **想定する接続方式（いずれか）**:
  1. **OpenAI 互換エンドポイント方式**: GCV 側で `agy` / `claude` CLI 等をラップした OpenAI 互換の軽量 HTTP プロキシを立て、既存の `createOpenAI({ baseURL, apiKey })` 設定先を切り替える。`receipt.ts` 側の変更を最小限にできる。
  2. **専用プロバイダアダプタ方式**: `ReceiptAnalyzer` インターフェースを定義し、環境変数（例: `RECEIPT_PROVIDER=azure | gcv`）で Azure OpenAI 実装と GCV 呼び出し実装（HTTP / CLI アダプタ）を DI で切り替える。
- **満たすべき契約・留意点**:
  - 出力は必ず `ReceiptAnalysisSchema`（`items`, `receiptTotal`, `addOnTaxes`, `legible`, `legibilityNote`）で検証し、スキーマ違反や読取不能時は既存の `ReceiptAnalysisError` / `UnreadableReceiptError` に正規化する。
  - 日本語レシートの品目・値引き・外税読み取り精度は `reviewReceipt()` による合計照合・日付照合・判読性チェックで品質担保し、基準を満たさないページは従来どおり `要確認` シートへ退避する。

### 3.2 今後の連携拡張候補（Phase 2 以降）

- **完了通知の GCV (Matrix) Webhook 並列送信**: `src/runtime/run-cloud-run-job.ts` から LINE push と並行して実行結果・要確認詳細を GCV へ送信する（`KakeiboBatchResult` への `reviewEntries` 付与を含む）。
- **要確認の解決管理・双方向連携**: `要確認` シートへの状態列追加、Matrix リアクションによる解決済みマーク、Matrix からのレシート投入 → Drive inbox → 排他制御付き即時実行。
