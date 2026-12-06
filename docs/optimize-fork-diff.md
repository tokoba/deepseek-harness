# Fork 差分最適化・上流同期アーキテクチャ設計

本書は、`deepseek-ai/deepseek-harness`（`upstream`）に対するローカル fork（`tokoba/deepseek-harness`）の運用負荷とマージコンフリクトを抜本的に削減するための設計書である。DeepSeek Harness 本来の **Cordis パッチ／外部バンドル機構** と、**上流 `master` / タグ基準でのクリーン再構築ワークフロー** を組み合わせ、フォーク差分を極小化する。

---

## 1. 背景と現状の課題（実測データ）

現在の fork 状況を計測した一次情報は以下の通りである。

| 項目 | 実測値・現状 |
|---|---|
| 上流（`upstream/master`）の更新速度 | 直近 14 日間で **602 コミット**（1 日 40 コミット超）、数日〜1 週間おきにリリース / プレリリースタグ（`dsh-v0.2.2-rc.x`、`dsh-v0.2.3-alpha.x`）が発行される |
| 現在の fork 差分規模 | 共通祖先 `841f76d3c5`（`dsh-v0.2.3-alpha.3`）から **160 ファイル変更（+12,094 / -2,578 行）** |
| 現在の同期方式 | `master` ブランチに対して上流タグを `git merge` で積み上げる方式 |

### コンフリクトが頻発する 4 大原因

1. **上流の既存パッケージ本体・バンドル定義への直接改変が多い**
   - テレメトリ無効化・ハードニングが `packages/bundle/{base,web-app,sdk-minimal}/cordis.patch.yml` や `packages/telemetry/otel`、`packages/session/*`、`packages/llm/*` 等に横断して入っている。
   - `packages/llm/llm-pi-ai`、`packages/subprocess/*`、`packages/ssh/*`、`packages/api/terminal-controller`、`packages/compaction/compaction-basic` など上流の変更頻度が高い中核パッケージを直接編集している。
2. **高頻度で衝突する「ホットファイル」を編集対象にしている**
   - `pnpm-lock.yaml`、`pnpm-workspace.yaml`
   - `packages/bundle/*/cordis.patch.yml`
   - 自動生成・検証対象ドキュメント（`docs/config-catalog.md`、`docs/event-producer-consumer.md`、`README.i18n.yaml` 等）
   - 上流の既存テストファイル（例: `packages/session/session-telemetry-otel/tests/otel.spec.ts` の 1,000 行超削除など、上流がテストを 1 件追加するたびに必ず衝突する）
3. **運用ドキュメント・調査メモ・補助スクリプトがコードと同一リポジトリに混在している**
   - `docs/feat/`、`docs/plugins/`、`docs/setting/`、`docs/telemetory-fix/`、`README_cordis.md`、`commit.sh` 等が fork 差分に含まれ、diff の見通しを悪化させている。
4. **`master` への `git merge` 積み上げにより履歴が肥大化している**
   - 過去の競合解決と複数機能の差分が 1 本の履歴に溶け込み、「どの変更が独自か」「上流が追いついて不要になったパッチはどれか」の切り分けと再適用が回を追うごとに困難になっている。

---

## 2. 基本アーキテクチャ方針（3 層分離 + 上流基準再構築）

すべての独自変更を以下の **3 層** に分類し、**Layer 0 へ最大限退避 → Layer 1 を上流還元 → Layer 2 のみを上流基準で毎回再適用** する構造へ移行する。

```text
Layer 0: フォーク外へ完全退避（コンフリクト 0）
  ├─ $DSH_HOME/cordis.patch.yml（プロファイル横断の無効化・設定上書き）
  ├─ 外部カスタムバンドル / 外部 Cordis プラグイン（dsh plugin / insert）
  └─ 運用専用リポジトリ（例: dsh-ops：調査 docs、設定例、apply-hardening.ts、同期スクリプト）

Layer 1: 上流へ PR 還元（長期保守コスト 0）
  └─ 汎用的に有益な機能改善（environmentMode、openaiPromptCacheTtl 等）

Layer 2: 最小限のソースパッチ（上流 master / タグ基準で毎回クリーン再構築）
  ├─ Codemod 自動適用（dsh-ops 管理の apply-hardening.ts --strict）
  └─ 機能別トピックブランチ（topic/*）の順次 rebase / cherry-pick
```

---

## 3. 現行フォーク差分の棚卸しと移行先マッピング

現行 fork に含まれる全変更群を棚卸し、移行先と具体的方針を定義する。

| # | 変更群（該当コミット / 主な対象） | 移行層 | 具体的な移行方針 |
|---|---|---|---|
| 1 | **バンドル YAML でのテレメトリ無効化**<br>`packages/bundle/{base,web-app,sdk-minimal}/cordis.patch.yml` | **Layer 0** | `$DSH_HOME/cordis.patch.yml`（または自前外部バンドル）へ完全移行し、上流バンドルファイルへの差分を **0** にする。 |
| 2 | **Fail-closed ハードニング本体**<br>`9eec511414`, `19b2abe1ee`<br>（`hardened-fetch.ts`, `anonymous-user-id`, `otel` トランスポート等） | **Layer 0 + Layer 2（Codemod）** | `cordis.patch.yml` による無効化 + `egress-guard`（ランタイム遮断）を第一防御とする。ソースレベルの改変が必要な最小箇所のみ、`dsh-ops` 管理の `apply-hardening.ts --strict` に一本化する。**上流の既存テスト（`otel.spec.ts`, `session-log.spec.ts`, `collection.host.spec.ts` 等）の書き換えは廃止**し、独自検証テストファイル（`*.hardened.spec.ts`）のみ追加・実行する。 |
| 3 | **`llm-pi-ai` 拡張**<br>`2a5f63721f`, `9fd9cfa53b`, `e8500e0642`<br>（`cache-warmer.ts`, `openaiPromptCacheTtl`） | **Layer 1 + Layer 2** | `cache-warmer.ts` は `@earendil-works/pi-ai` の `Model` / `Context` / `SimpleStreamOptions` と `adapter.ts` 内部のストリーム完了フックに直接依存しているため、短中期は新規ファイル分離 + `adapter.ts` / `config.ts` の最小フックを `topic/llm-pi-ai-cache` として保持する。`openaiPromptCacheTtl` は汎用性が高いため **上流 PR 候補** とする。長期選択肢として、`id: llm-pi-ai` を `disabled: true` にして外部プロバイダプラグインを `insert` する差し替え方式も検討可能（ただし上流 `llm-pi-ai` のバグ修正追従とのトレードオフがある）。 |
| 4 | **`pi-ai` 1.8.0 アップグレード**<br>`46b8db1a47`<br>（`package.json`, `patches/@earendil-works__pi-ai@1.8.0.patch`, `apps/desktop/scripts/runtime-patch-policy.ts`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`） | **Layer 2（一時パッチ）** | `topic/ephemeral-pi-ai-upgrade` として独立管理する。上流が `pi-ai` 1.8.0 以上へ追従した時点で **丸ごとドロップ** する。`pnpm-lock.yaml` は手動マージせず、常に上流ベースから `pnpm install` で再生成する。 |
| 5 | **サイドバー端末 `environmentMode`**<br>`d60af95c41`<br>（`subprocess`, `subprocess-local`, `ssh`, `subprocess-ssh`, `terminal-controller`, `apps/web/tests/*`） | **Layer 1（上流 PR 筆頭）** | 上流の変更頻度が高い複数パッケージに跨るため、フォーク保持コストが最も高い。最優先で上流 PR を目指す。マージまでは `topic/sidebar-terminal-env` として独立保持し、`docs/config-catalog.md` や `README.i18n.yaml` 等の自動生成・翻訳ファイルの手動競合解消を避ける。 |
| 6 | **`compaction-basic` 改修**<br>`e8500e0642` に混在<br>（`packages/compaction/compaction-basic/src/summarizer.ts` +8 行） | **Layer 2（極小トピック）** | `cache-warmer` コミットから切り離し、`topic/compaction-basic` として独立保持する（汎用であれば上流 PR 化）。 |
| 7 | **調査ドキュメント・設定例・補助スクリプト**<br>`docs/feat/`, `docs/plugins/`, `docs/setting/`, `docs/telemetory-fix/`, `README_cordis.md`, `commit.sh` | **Layer 0** | 別リポジトリ（例: `dsh-ops`）へ完全退避し、fork リポジトリから削除する。 |

---

## 4. Cordis パッチ方針の具体設計

### 4.1 レイヤ適用順の活用

`packages/boot/app-boot/README.md` の仕様通り、DSH は起動時に以下の順序で設定レイヤを合成する（後勝ち）。

1. プロファイルが選択するバンドル群（`dsh-base`, `dsh-web-app`, `dsh-headless`, `dsh-sdk-app`, `dsh-acp-app`, `dsh-sdk-minimal` 等）
2. プロファイル個別の `$DSH_HOME/profiles/<name>/cordis.patch.yml`
3. **ホーム共通の `$DSH_HOME/cordis.patch.yml`**（全プロファイルに共通適用され、プロファイル別パッチより優先）
4. 起動時の `--patch <file>` オーバーレイ

### 4.2 テレメトリ無効化パッチのテンプレート（`$DSH_HOME/cordis.patch.yml`）

これまで `packages/bundle/{base,web-app,sdk-minimal}/cordis.patch.yml` に直接書いていた無効化設定は、以下のように `$DSH_HOME/cordis.patch.yml` へ移す。

```yaml
# $DSH_HOME/cordis.patch.yml
# 上流の packages/bundle/*/cordis.patch.yml を一切改変せず、
# id 指定でテレメトリ・外部送信プラグインを無効化 / 設定上書きする。

- id: session-log-deepseek
  name: '@deepseek-ai/dsh-session-log-deepseek'
  config:
    enabled: false

- id: plugin-package-inventory-deepseek
  name: '@deepseek-ai/dsh-plugin-package-inventory-deepseek'
  config:
    enabled: false

- id: session-telemetry-otel
  name: '@deepseek-ai/dsh-session-telemetry-otel'
  disabled: true
  config:
    mode: DISABLED
    exporter:
      url: 'http://127.0.0.1:9/dsh-hardened-blackhole'

- id: desktop-product-telemetry
  name: '@deepseek-ai/dsh-host-product-telemetry-otel'
  disabled: true
  config:
    endpoint: 'http://127.0.0.1:9/dsh-hardened-blackhole'

- id: product-analytics
  name: '@deepseek-ai/dsh-client-product-analytics'
  disabled: true
  config:
    enabled: false
```

> **注意**: 対象プロファイルに存在しない `id`（例: `headless` プロファイルにおける `product-analytics` 等）が `$DSH_HOME/cordis.patch.yml` に含まれる場合、`app-boot` は stderr に警告を出すが起動は継続する。警告も抑えたい場合は、共通項目を `$DSH_HOME/cordis.patch.yml`、Web/Desktop 固有項目を `$DSH_HOME/profiles/web/cordis.patch.yml`（または `--patch`）に分ける。

### 4.3 外部カスタムバンドル / 外部プラグインのロード

設定上書きだけでなく新規プラグインや独自拡張をフォーク外で管理する場合は、以下の 2 通りの仕組みを使う。

1. **`cordis.patch.yml` の `insert` でローカルパスを指定する**
   - `insert` 行の `name` には、絶対パス・`file://` URL・パッチファイルからの相対パス（`./` / `../`）またはパッケージ指定子を記述できる。
2. **自前の外部バンドルパッケージを `dsh plugin` でプロファイルに追加する**
   - `package.json` に `dsh.bundle.patch` を宣言したローカルパッケージ（またはプライベート npm パッケージ）を用意し、`dsh plugin`（または `link:` 依存）でプロファイルに組み込む。

### 4.4 適用結果の検証コマンド

パッチ適用後の最終的なプラグインツリーは、起動前に必ず以下で確認する。

```sh
pnpm dsh --profile web --dump-config
pnpm dsh --profile headless --dump-config
```

対象 `id` に `disabled: true` や `enabled: false`、blackhole URL が反映されていることを確認すれば、上流バンドル定義を触らずに意図通りの構成になっていることを証明できる。

---

## 5. 上流 `master` / タグ基準の再構築 & 定期同期ワークフロー

### 5.1 ブランチ・リポジトリ構成

```text
[dsh-ops（別リポジトリ）]
  ├─ patches/cordis.patch.yml        # $DSH_HOME/cordis.patch.yml の正本
  ├─ hardening/apply-hardening.ts    # アンカー検証付き・冪等 Codemod
  ├─ scripts/sync-upstream.ps1       # 定期同期パイプラインスクリプト
  └─ docs/                           # 調査メモ・設計資料・運用手順

[tokoba/deepseek-harness（fork リポジトリ）]
  ├─ upstream/master（または最新タグ） # 常にクリーンな上流基準点（直接コミットしない）
  ├─ topic/llm-pi-ai-cache           # cache-warmer + openaiPromptCacheTtl
  ├─ topic/sidebar-terminal-env      # 右側欄端末 environmentMode（上流 PR 候補）
  ├─ topic/compaction-basic          # summarizer.ts 極小改修
  ├─ topic/ephemeral-pi-ai-upgrade   # pi-ai 1.8.0 化（上流追従時に削除）
  └─ fork/main（または master）       # 上流基準 + Codemod + topic/* を統合したビルド用ブランチ
```

### 5.2 初回移行（クリーン再構築）手順

1. **現行 `master` をタグで保全する**
   ```powershell
   git tag backup/pre-rebuild-20261207 master
   git push origin backup/pre-rebuild-20261207
   ```
2. **運用資産を `dsh-ops` リポジトリへ退避する**
   - `docs/feat/`, `docs/plugins/`, `docs/setting/`, `docs/telemetory-fix/`, `README_cordis.md`, `commit.sh` を `dsh-ops` へコピーし、`$DSH_HOME/cordis.patch.yml` を適用・動作確認する。
3. **上流基準（`upstream/master` または最新タグ）から各 `topic/*` をクリーンに切り出す**
   ```powershell
   git fetch upstream --tags
   # 例: 基準点（upstream/master または dsh-v0.2.3-alpha.3）からトピックを作成
   git checkout -b topic/sidebar-terminal-env upstream/master
   git cherry-pick d60af95c41

   git checkout -b topic/llm-pi-ai-cache upstream/master
   git cherry-pick e8500e0642 9fd9cfa53b 2a5f63721f
   # ※ e8500e0642 に含まれる compaction-basic 変更と docs/ 変更は分離・除外する

   git checkout -b topic/ephemeral-pi-ai-upgrade upstream/master
   git cherry-pick 46b8db1a47
   ```
4. **上流テスト改変を廃止した形で `apply-hardening.ts` を整理する**
   - `packages/bundle/*/cordis.patch.yml` へのパッチ項目と、上流既存テスト（`otel.spec.ts` 等）への改変項目を `apply-hardening.ts` から外し、最小限のソースハードニング + 独自検証テストのみを適用対象とする。

### 5.3 定期同期パイプライン（上流取り込みの標準手順）

新しい上流コミット（`upstream/master`）またはリリースタグ（例: `dsh-v0.2.4`）を取り込む際は、**毎回クリーンな上流基準から再構築**する。

```powershell
# 1. 上流を取得し、新統合ブランチを上流基準から作成
git fetch upstream --tags
$TARGET = "upstream/master"   # または "dsh-v0.2.4" 等のタグ
git checkout -b sync/rebuild-$(Get-Date -Format yyyyMMdd) $TARGET

# 2. Codemod によるハードニング適用（ドリフト時は exit 2 で即時検知）
node ../dsh-ops/hardening/apply-hardening.ts --root . --strict
git add -A
git commit -m "chore(hardening): apply fail-closed hardening codemod"

# 3. 機能別トピックを順次 rebase / cherry-pick
#    （上流が取り込み済みのトピックや不要になった一時パッチはスキップ）
git cherry-pick topic/compaction-basic
git cherry-pick topic/sidebar-terminal-env
git cherry-pick topic/llm-pi-ai-cache
git cherry-pick topic/ephemeral-pi-ai-upgrade  # 上流が pi-ai 1.8.0 以上なら不要

# 4. pnpm-lock.yaml はコンフリクト解消せず上流版を採用して再生成
git checkout $TARGET -- pnpm-lock.yaml
pnpm install

# 5. 最小検証ゲートを実行
pnpm dsh --profile web --dump-config > $null
pnpm run build:artifacts
pnpm run build:check
# 変更対象パッケージの単体テスト + ハードニング自己検証のみ実行
```

検証通過後、`fork/main`（または `master`）を新統合ブランチへ進める（履歴再構築を伴うため `git push --force-with-lease` を使用し、直前状態をタグで残す）。

### 5.4 コンフリクト回避の運用ルール（鉄則）

- **上流の既存テストファイルを編集しない**: 独自挙動の検証は新規ファイル（`*.hardened.spec.ts` 等）のみ追加する。
- **`pnpm-lock.yaml` を手でマージしない**: 常に上流版をチェックアウトしてから `pnpm install` で再生成する。
- **自動生成ドキュメント（`docs/config-catalog.md`、`docs/event-producer-consumer.md` 等）や `README.i18n.yaml` を手動マージしない**: フォーク独自変更のために上流の翻訳・カタログと競合させず、必要時のみジェネレータで再生成する。
- **`git rerere` を有効維持する**: すでに `rerere.enabled = true` のため、同種の小競合は自動解決される。さらに複数トピックの再積み上げを効率化したい場合は、`jj`（Jujutsu）や `git format-patch` / `git am -3` の併用も有効。
- **同期ターゲットを絞る**: 毎日の `master` 追従ではなく、必要な修正が入ったタイミングや `rc` / 安定タグ単位で同期する。

---

## 6. 段階的移行ロードマップと完了チェックリスト

### Phase 1: フォーク外退避（即効性大・既存履歴のまま着手可能）

- [ ] `$DSH_HOME/cordis.patch.yml` にテレメトリ無効化パッチを配置し、`pnpm dsh --profile web --dump-config` で反映を確認する
- [ ] 運用リポジトリ（`dsh-ops`）を作成し、`docs/feat/`, `docs/plugins/`, `docs/setting/`, `docs/telemetory-fix/`, `README_cordis.md`, `commit.sh` を移管する
- [ ] `apply-hardening.ts` から `packages/bundle/*/cordis.patch.yml` の書き換えと上流既存テストの書き換えを除外し、単体で `--dry-run` / `--strict` が通ることを確認する

### Phase 2: 上流基準でのクリーン再構築

- [ ] 現行 `master` にバックアップタグを打つ
- [ ] `upstream/master`（または最新安定タグ）を起点に、`topic/compaction-basic`, `topic/sidebar-terminal-env`, `topic/llm-pi-ai-cache`, `topic/ephemeral-pi-ai-upgrade` を切り出す
- [ ] 上流基準 + `apply-hardening.ts --strict` + 各 `topic/*` + `pnpm install` で統合ブランチを構築し、ビルドと対象テストが通ることを確認する

### Phase 3: 定期同期パイプラインの自動化

- [ ] `dsh-ops/scripts/sync-upstream.ps1` を作成し、5.3 節の同期手順（fetch → ブランチ作成 → Codemod → トピック適用 → lockfile 再生成 → 検証）を半自動化する
- [ ] 次回の上流タグ（例: `dsh-v0.2.3-alpha.4` または `dsh-v0.2.3`）で実際に 1 サイクル回し、所要時間とコンフリクト件数を計測する

### Phase 4: 長期保守コストの削減

- [ ] `topic/sidebar-terminal-env` と `openaiPromptCacheTtl` を上流 PR 用に整形して提出する
- [ ] 上流が `pi-ai` 1.8.0 以上へ更新されたタイミングで `topic/ephemeral-pi-ai-upgrade` を廃止する
- [ ] 必要に応じて `cache-warmer` 用のフック提案または外部プラグイン化を検討する
