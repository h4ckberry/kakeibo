# ADR: Use OIDC for CI Deployment

## Status
Accepted

## Context
- CI/CD の実行主体とクラウドリソースの認証を安全に行う必要がある。
- Workload Identity Federation のような仕組みを用いて、CI からリソースへ安全にアクセスできる環境を提供する。

## Decision
- CI のデプロイには OIDC ベースのアイデンティティ連携を採用する。
- GitHub Actions などのワークフローは、クラウドリソースの権限を最小権限で取得する形にする。

## Consequences
- 認証情報の秘密管理が強化され、長期運用におけるリスクを低減できる。
- IAMレベルの監査やロールの管理を適切に行う必要がある。
