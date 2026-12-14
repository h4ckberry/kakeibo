# ADR: Store Run History in Object Storage

## Status
Accepted

## Context
- ミニアプリで「最終実行」「最近の取り込み」「ファイルごとの内訳」を表示したいが、実行結果はログにしか残っていなかった。
- 将来はデータレイク（オブジェクトストレージ + BigQuery）に移行する方針がある。

## Decision
- ジョブの最後に、user config ごとの実行結果を JSON として GCS に保存する。
- パスは Hive 形式 `runs/user=<id>/date=<JST日付>/<時刻>_<実行名>.json` にする。inbox が空の実行も保存する。
- スキーマには `schemaVersion` を持たせ、変更するときは上げる。
- 実行用のサービスアカウントには、このバケットの作成と閲覧の権限だけを与える（削除はできない）。

## Consequences
- Sheets に実行の履歴が混ざらず、BigQuery の外部テーブルからそのまま参照できる。
- 1件1KB未満なので、保存費用は実質0円。
- 保存の失敗はジョブの失敗として扱うため、GCS の障害時もジョブの失敗として検知できる。
- 詳細: [LLD: LINE 連携 §4](../lld/line-integration.md#4-処理履歴run-history)
