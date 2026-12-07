---
name: fork-upstream-sync-installer
description: Use in the tokoba/deepseek-harness fork when asked to pull upstream deepseek-ai/deepseek-harness changes (上流から差分を取り込む), rebuild the fork master from upstream with the dsh-ops hardening codemod and topic branches, and create a uniquely named unsigned Windows x64 Desktop installer (インストーラー作成) in apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts. Fork-local; not for upstream PRs.
---

# Fork upstream sync and unsigned installer

`tokoba/deepseek-harness` のフォーク運用手順。上流 `deepseek-ai/deepseek-harness` の変更を取り込み、ビルドが通ったら一意な名前の署名なし Windows x64 インストーラーを作成する。設計の背景は dsh-ops worktree の `docs/optimize-fork-diff.md`、インストーラーの入れ替えと Windows 固有の対策は `docs/telemetory-fix/update-installer.md` にある。

## 前提

| 項目 | 値 |
| --- | --- |
| メイン worktree | `C:\Drive\ts\deepseek-harness`（`master`、インストーラー出力先もここ） |
| 運用 worktree | `C:\Drive\ts\dsh-ops`（orphan ブランチ `ops/dsh-ops`。codemod、同期スクリプト、ホームパッチ、調査資料） |
| 再構築 worktree | `C:\Drive\ts\deepseek-harness\.worktrees\deepseek-harness-rebuild`（無ければ作成） |
| remote | `origin` = `tokoba/deepseek-harness`、`upstream` = `deepseek-ai/deepseek-harness` |
| 署名なしビルド設定 | Git 管理外の `apps/desktop/.env.windows`（メイン worktree） |

`master` は上流基準で毎回作り直す統合ブランチで、次の順に積む。

1. 上流ターゲット（既定 `upstream/master`。指示があればタグ `dsh-v*`）
2. `chore(hardening): apply fail-closed hardening codemod`（`dsh-ops\hardening\apply-hardening.ts --strict`）
3. トピック: `topic/compaction-basic`、`topic/sidebar-terminal-env`、`topic/llm-pi-ai-cache`、`topic/fork-ops-skill`（このスキル自身）
4. `chore(deps): regenerate pnpm-lock.yaml`

トピック一覧の正本は `dsh-ops\scripts\sync-upstream.ps1` の `$topics`。トピックを足したり外したりしたら、そのスクリプトも更新して `ops/dsh-ops` にコミットする。`master` に直接コミットした変更は次の再構築で消えるため、フォーク独自の変更は必ずトピックブランチに置く。

`apps/desktop/.env.windows` が無ければ次の内容で作る。到達しないオリジンを使い、公式更新サーバーへ接続させない。

```dotenv
DSH_DESKTOP_APP_ID=com.deepseek.dsh
DSH_DESKTOP_AUTO_UPDATE_ENV=test
DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN=https://dsh-updates.invalid
DSH_DESKTOP_MANDATORY_UPDATE_CONFIG='{"allowedAuthOrigins":["https://dsh-updates.invalid"]}'
DSH_DESKTOP_WINDOWS_COMPRESSION_LEVEL=3
```

## 1. 状態確認と上流取得

```powershell
cd C:\Drive\ts\deepseek-harness
git status -sb                      # master、未コミット変更なし（未追跡 .log/ は可）
git worktree list
git config rerere.enabled           # true であること
git fetch upstream --tags
git fetch origin
$base = git merge-base master upstream/master
git rev-list --count "$base..upstream/master"     # 上流の新規コミット数
git log --oneline "$base..master"                 # フォーク独自コミット（上記 4 層）
```

- 新規コミット数が 0 で、各トピックが `master` に反映済みなら再構築は不要。手順 5 のインストーラー作成へ進み、報告に「上流差分なし」と書く。
- 上流ターゲットをタグにする指示がある場合は、以降の `upstream/master` をそのタグに置き換える。

## 2. バックアップ

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
git tag "backup/pre-sync-$stamp" master
git push origin "backup/pre-sync-$stamp"
```

## 3. トピックの上流追従と再構築

再構築 worktree でトピックを上流ターゲットへ rebase してから統合する。

```powershell
$wt = 'C:\Drive\ts\deepseek-harness\.worktrees\deepseek-harness-rebuild'
$topics = 'topic/compaction-basic','topic/sidebar-terminal-env','topic/llm-pi-ai-cache','topic/fork-ops-skill'
if (-not (Test-Path $wt)) { git worktree add --detach $wt upstream/master }
foreach ($t in $topics) {
  git -C $wt checkout $t
  git -C $wt rebase upstream/master
}
git -C $wt checkout --detach upstream/master
```

- rebase の競合は再構築 worktree で解決して `git rebase --continue`。`rerere` が過去の解決を再利用する。
- コミットが空になったトピックは上流に取り込まれたもの。`$topics` から外し、ブランチ削除はユーザーに確認する。
- 生成物（`docs/config-catalog.md`、`docs/event-producer-consumer.md`、`README.i18n.yaml` など）と上流の既存テストは手でマージしない。ジェネレータで再生成するか上流版を採用する。

統合ブランチを作り、ビルドを検証する。

```powershell
powershell -ExecutionPolicy Bypass -File C:\Drive\ts\dsh-ops\scripts\sync-upstream.ps1 -Target upstream/master
```

スクリプトは次を順に行う: ブランチ `sync/rebuild-<yyyyMMdd-HHmm>` 作成、codemod 適用とコミット、各トピックの `<Target>..<topic>` 範囲の cherry-pick（そのため事前の rebase が必要）、上流 `pnpm-lock.yaml` の復元と `pnpm install`、lockfile 再生成のコミット、`pnpm dsh --profile web --dump-config`、`pnpm run build:artifacts`、`pnpm run build:check`。

失敗時の対応:

- codemod `--strict` の失敗（exit 2）は上流のドリフト。`dsh-ops\hardening\apply-hardening.ts` のアンカーを直し、`--dry-run` で確認して `ops/dsh-ops` にコミットしてから再実行する。
- cherry-pick の競合はトピックの rebase 漏れ。手順 3 の rebase をやり直す。
- ビルド・型エラーは原因のトピックで直し、トピックをコミットし直してから再実行する。競合解決でコードを変えたパッケージは、その spec を `pnpm vitest run <path>` で確認する。

## 4. master への反映と push

```powershell
$sync = git -C $wt branch --show-current
cd C:\Drive\ts\deepseek-harness
git checkout master
git reset --hard $sync
git push --force-with-lease origin master
foreach ($t in $topics) { git push --force-with-lease origin $t }
```

`--force-with-lease` がリモートの移動で拒否されたら中断してユーザーに報告する。raw `--force` は使わない。

## 5. インストーラー作成

メイン worktree で実行する。パッケージングは `build --profile local`、ネイティブビルド、ローカル tarball 作成、ランタイム準備、electron-builder、同梱ランタイムのスモークテストまで行うため数十分かかる。ログを `.log\` に保存し、非同期で待つ。

```powershell
cd C:\Drive\ts\deepseek-harness
pnpm install --frozen-lockfile
$product = (Get-Content apps\desktop\package.json -Raw | ConvertFrom-Json).version
$date = Get-Date -Format 'yyyyMMdd'
$sha = git rev-parse --short=8 HEAD
$branch = git branch --show-current
$out = 'apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts'
$n = 1
while (Get-ChildItem $out -Filter "deepseek-harness-$product.$date.$n*" -ErrorAction SilentlyContinue) { $n++ }
$bv = "$product.$date.$n-fork-$branch-$sha"
pnpm run package:desktop:win:x64:unsigned --check --build-version $bv
pnpm run package:desktop:win:x64:unsigned --build-version $bv *>&1 | Tee-Object ".log\package-$bv.log"
```

命名規則: `deepseek-harness-<製品版>.<yyyyMMdd>.<連番>-fork-<ブランチ>-<短縮SHA>-win-x64-unsigned.exe`。連番は同じ日付の既存成果物を避けて決めるため、既存ファイルを上書きしない。`--build-version` は製品版の prerelease を延長する semver でなければならない（`apps/desktop/scripts/desktop-build-version.mjs`）。

## 6. 成果物の確認

```powershell
$exe = Join-Path $out "deepseek-harness-$bv-win-x64-unsigned.exe"
Get-Item $exe | Select-Object Name, Length, LastWriteTime
(Get-AuthenticodeSignature $exe).Status        # NotSigned
Get-FileHash $exe -Algorithm SHA256
```

ログ末尾で `smoke-packaged-runtime` まで成功し、コマンドが exit 0 で終わったことを確認する。

## Windows 固有の対策

- `--check` が `vswhere: ProgramFiles(x86) is not set` で失敗したら、エージェントのシェルが環境変数名を大文字（`PROGRAMFILES(X86)`）で継承している。preflight は大文字小文字を区別するコピーを読むため、同じシェルで名前を作り直してから実行する。

  ```powershell
  Remove-Item 'env:PROGRAMFILES(X86)'
  [Environment]::SetEnvironmentVariable('ProgramFiles(x86)', 'C:\Program Files (x86)', 'Process')
  ```

- Git Bash の GNU `tar` が `C:\...` をリモート指定と解釈して `Cannot connect to C: resolve failed` で失敗したら、ビルドするシェルだけ `C:\Windows\System32` を PATH の先頭に置き、Windows 標準の `tar.exe` を使う。
- Inspector DevTools 生成の `rename` が `EPERM` で失敗したら、dsh-ops の `docs/telemetory-fix/update-installer.md`「Windows 固有のビルド対策」の Node プリロードを、そのビルドプロセスの `NODE_OPTIONS` にだけ渡す。
- `cannot clear ...cua-windows...` は `dsh-cua-windows.exe` が実行中。DeepSeek Harness をトレイの Quit で終了してから再実行する。プロセスは名前指定で強制終了しない。

## インストール時の注意（ユーザーへの案内）

同じ App ID の上書きインストールは `MoveFileExW` のアクセス拒否で失敗した実績がある。`%USERPROFILE%\.dsh` をバックアップし、既存版をアンインストールしてから新規インストールし、「Manage dsh Command…」で `dsh` コマンドを Repair する。詳細は dsh-ops の `docs/telemetory-fix/update-installer.md`。

## 報告内容

- 取り込んだ上流範囲（旧 merge-base → 新ターゲット、コミット数）と、空になった・競合したトピック
- 新しい `master` の SHA、push したブランチとバックアップタグ
- 実行した検証コマンドと結果
- インストーラーのパス、サイズ、SHA256、署名状態
