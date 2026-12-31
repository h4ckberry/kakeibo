# kakeibo

自作の家計簿管理ツールです。レシート画像を入力として受け取り、AIモデルによる解析結果を取引データとして構造化し、家計簿として扱える形に保存します。

設計文書の構成を参照してください。

- [HLD: 高レベル設計](docs/hld/architecture.md)
- [LLD: GCPインフラストラクチャ設計](docs/lld/gcp-infrastructure.md)
- [LLD: LINE 連携・処理履歴・ミニアプリ](docs/lld/line-integration.md)
- [LLD: GCV 連携・内部 API・将来の解析プロバイダ差し替え](docs/lld/gcv-integration.md)
- [LLD: 収支（PL）拡張・定期自動計上](docs/lld/recurring-and-pl.md)
- [ADR: アーキテクチャ決定記録](docs/adr/README.md)
