# dsh-ops (`ops/dsh-ops` orphan branch)

`tokoba/deepseek-harness` のフォーク運用資産（Cordis パッチ、Fail-closed ハードニング Codemod、上流同期スクリプト、調査ドキュメント）を管理する独立 orphan ブランチ。

## ディレクトリ構成

- `patches/cordis.patch.yml`: `$DSH_HOME/cordis.patch.yml` の正本（上流バンドル YAML を改変せずにテレメトリ・外部送信行を無効化）
- `hardening/apply-hardening.ts`: 上流チェックアウトに対して Fail-closed ハードニングを冪等適用・ドリフト検知する Codemod（P1〜P5, P7〜P11。P6 バンドル書き換えは `--patch-bundles` 指定時のみ）
- `hardening/hardened-fetch.ts`: DeepSeek API 向けヘッダ/本文サニタイズ済み fetch ラッパー
- `hardening/egress-guard.ts`, `hardening/dsh-hardened-kit/`: ランタイム egress 遮断・自己検証キット
- `hardening/tests/`: ハードニング専用テストファイル（上流既存テストは改変しない）
- `scripts/sync-upstream.ps1`: 上流 `upstream/master` またはタグを起点とした再構築・定期同期スクリプト
- `docs/`: フォーク設計資料・調査レポート・設定リファレンス

## ホームパッチの適用

```powershell
Copy-Item c:\Drive\ts\dsh-ops\patches\cordis.patch.yml "$env:USERPROFILE\.dsh\cordis.patch.yml" -Force
```

## 上流同期（再構築）の実行

```powershell
powershell -ExecutionPolicy Bypass -File c:\Drive\ts\dsh-ops\scripts\sync-upstream.ps1 -Target upstream/master
```
