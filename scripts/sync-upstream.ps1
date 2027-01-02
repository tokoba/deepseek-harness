param(
  [string]$Target = 'upstream/master',
  [string]$RepoPath = 'c:\Drive\ts\deepseek-harness',
  [string]$WorktreePath = 'c:\Drive\ts\deepseek-harness\.worktrees\deepseek-harness-rebuild',
  [string]$OpsPath = 'c:\Drive\ts\dsh-ops',
  [string]$BranchName = '',
  [switch]$SkipInstall,
  [switch]$SkipVerify
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($BranchName)) {
  $BranchName = "sync/rebuild-$(Get-Date -Format 'yyyyMMdd-HHmm')"
}

Write-Host "==> Fetching upstream tags and branches..."
git -C $RepoPath fetch upstream --tags
if ($LASTEXITCODE -ne 0) { throw 'git fetch upstream failed' }

if (-not (Test-Path -LiteralPath $WorktreePath)) {
  $worktreeParent = Split-Path -Parent $WorktreePath
  if (-not (Test-Path -LiteralPath $worktreeParent)) {
    New-Item -ItemType Directory -Path $worktreeParent -Force | Out-Null
  }
  Write-Host "==> Creating rebuild worktree '$WorktreePath' on branch '$BranchName' from '$Target'..."
  git -C $RepoPath worktree add -B $BranchName $WorktreePath $Target
  if ($LASTEXITCODE -ne 0) { throw "git worktree add -B $BranchName $WorktreePath $Target failed" }
}

Push-Location $WorktreePath
try {
  Write-Host "==> Checking out rebuild branch '$BranchName' from '$Target'..."
  git checkout -B $BranchName $Target
  if ($LASTEXITCODE -ne 0) { throw "git checkout -B $BranchName $Target failed" }

  Write-Host "==> Applying fail-closed hardening codemod (--strict)..."
  node "$OpsPath\hardening\apply-hardening.ts" --root . --strict
  if ($LASTEXITCODE -ne 0) { throw 'apply-hardening.ts --strict failed (upstream drift?)' }

  git add -A
  git commit -m 'chore(hardening): apply fail-closed hardening codemod'
  if ($LASTEXITCODE -ne 0) { throw 'hardening commit failed' }

  $topics = @(
    'topic/sidebar-terminal-env',
    'topic/sidebar-font-size',
    'topic/llm-pi-ai-cache',
    'topic/fork-ops-skill'
  )

  foreach ($topic in $topics) {
    Write-Host "==> Cherry-picking $topic..."
    git cherry-pick "$Target..$topic"
    if ($LASTEXITCODE -ne 0) { throw "git cherry-pick $topic failed; resolve conflicts and continue" }
  }

  Write-Host "==> Restoring upstream pnpm-lock.yaml..."
  git checkout $Target -- pnpm-lock.yaml
  if ($LASTEXITCODE -ne 0) { throw 'restoring pnpm-lock.yaml failed' }

  if (-not $SkipInstall) {
    Write-Host "==> Running pnpm install..."
    pnpm install
    if ($LASTEXITCODE -ne 0) { throw 'pnpm install failed' }
  }

  git add pnpm-lock.yaml
  git diff --cached --quiet -- pnpm-lock.yaml
  if ($LASTEXITCODE -ne 0) {
    git commit -m 'chore(deps): regenerate pnpm-lock.yaml'
    if ($LASTEXITCODE -ne 0) { throw 'lockfile commit failed' }
  }

  if (-not $SkipVerify) {
    Write-Host "==> Verifying --dump-config..."
    pnpm dsh --profile web --dump-config | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'dsh --dump-config failed' }

    Write-Host "==> Running build:artifacts and build:check..."
    pnpm run build:artifacts
    if ($LASTEXITCODE -ne 0) { throw 'build:artifacts failed' }
    pnpm run build:check
    if ($LASTEXITCODE -ne 0) { throw 'build:check failed' }
  }

  Write-Host "==> Rebuild completed on branch '$BranchName'."
} finally {
  Pop-Location
}
