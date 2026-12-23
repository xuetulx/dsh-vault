#Requires -Version 5.1
<#
.SYNOPSIS
  dsh-config-vault one-click installer (standalone, no plugin install needed).
.DESCRIPTION
  Extracts a vault zip and loads it into the RUNNING DSH config folder.

  Targets are resolved from this machine's environment (DSH_HOME, then
  DSH_PROCESS_HOME, then ~/.dsh); the absolute source paths recorded inside the
  vault are provenance only and are never used. When the current machine has a
  single config root, both process-home and user-home content merge into it,
  with process-home winning on the same relative path.

  Each target home is fully backed up first. The default is an overlay: differing
  files replaced, missing files created, identical files skipped, and extra
  files in the current folder preserved. Use -DeleteExtras for an exact sync
  that deletes extras. Credentials on the target are NEVER touched.
  Without -Confirm (or with -WhatIf) it only prints the plan (zero writes).
.PARAMETER KeepExtras
  Accepted for compatibility; keeping extras is now the default.
.PARAMETER DeleteExtras
  Exact sync: delete files in the current DSH folder that are absent from the
  vault (credential files and excluded directories are still preserved).
.PARAMETER EnvironmentAction
  Repeatable environment action ID from the install preview, for example
  env:HTTP_PROXY or path:user. Requires a vault with environment/manifest.json.
#>
param(
  [Parameter(Mandatory=$true)][string]$Zip,
  [string]$TargetProcessHome,
  [string]$TargetUserHome,
  [switch]$Confirm,
  [switch]$KeepExtras,
  [switch]$DeleteExtras,
  [switch]$WhatIf,
  [string]$BackupDir,
  [string[]]$EnvironmentAction
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
# Keep Chinese diagnostics readable when output is redirected/captured.
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }

# ---- MIRROR of lib/exclude.js — keep in sync ----
$EXACT_NAMES   = @('.credentials.yaml', '.credentials.yml', '.env')
# Source files are code, never secrets — mirror of lib/exclude.js
# SOURCE_EXTENSIONS. A .js/.ts/... file is never excluded even if its name
# starts with `token`/`credentials` (that bug broke token-count.js etc.).
$SOURCE_EXTS   = @('.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.py', '.pyc', '.go', '.rs', '.java', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php', '.swift', '.kt', '.scala', '.sh', '.ps1', '.bat', '.cmd', '.css', '.scss', '.less', '.vue', '.svelte')
$PREFIX_NAMES  = @('credentials.', 'token', 'id_rsa', '.env.')
$SUFFIX_NAMES  = @('.pem', '.key', '.cert', '.pfx', '.p12', '.keystore', '.apikey')
$EXCLUDED_DIRS = @('.dsh-memory', 'backups')
$EXCLUDED_ROOT_STATE_DIRS = @('sessions')
$EXCLUDED_STATE_DIRS = @('.ssh', '.gnupg', '.aws', '.azure', '.kube', 'network', 'local storage', 'session storage')
$EXCLUDED_STATE_FILES = @('cookies', 'cookies-journal', 'login data', 'web data')

function Test-Credential([string]$name) {
  $n = $name.ToLowerInvariant()
  foreach ($x in $EXACT_NAMES)  { if ($n -ceq $x) { return $true } }
  foreach ($e in $SOURCE_EXTS)  { if ($n.EndsWith($e)) { return $false } }
  foreach ($p in $PREFIX_NAMES) { if ($n.StartsWith($p)) { return $true } }
  foreach ($s in $SUFFIX_NAMES) { if ($n.EndsWith($s)) { return $true } }
  return $false
}
function Test-ExcludedRel([string]$rel) {
  $parts = $rel -split '/' | Where-Object { $_ }
  foreach ($p in $parts) { if ($EXCLUDED_DIRS -contains $p.ToLowerInvariant()) { return $true } }
  if ($parts.Count -eq 0) { return $false }
  if ($EXCLUDED_ROOT_STATE_DIRS -contains $parts[0].ToLowerInvariant()) { return $true }
  foreach ($p in $parts) { if ($EXCLUDED_STATE_DIRS -contains $p.ToLowerInvariant()) { return $true } }
  if ($EXCLUDED_STATE_FILES -contains $parts[-1].ToLowerInvariant()) { return $true }
  return $false
}

# ---- 1. Resolve the RUNNING DSH config root ----
function Resolve-LiveDshHome {
  $candidates = @($env:DSH_HOME, $env:DSH_PROCESS_HOME)
  if ($env:USERPROFILE) { $candidates += (Join-Path $env:USERPROFILE '.dsh') }
  foreach ($candidate in $candidates) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
    try { $full = [System.IO.Path]::GetFullPath($candidate) } catch { continue }
    if (Test-Path -LiteralPath $full -PathType Container) { return $full }
  }
  throw '无法定位当前运行的 DSH 配置目录（DSH_HOME / DSH_PROCESS_HOME / ~/.dsh 均不存在）'
}

function Resolve-TargetHome([string]$explicit, [string]$envValue, [string]$live, [string]$label) {
  if ($explicit) {
    $full = (Resolve-Path -LiteralPath $explicit).Path
    if (-not (Test-Path -LiteralPath $full -PathType Container)) { throw "$label 不是目录: $full" }
    return $full
  }
  if ($envValue -and (Test-Path -LiteralPath $envValue -PathType Container)) {
    return (Resolve-Path -LiteralPath $envValue).Path
  }
  return $live
}

function Test-InsideHome([string]$homeDir, [string]$target) {
  $homeFull = [System.IO.Path]::GetFullPath($homeDir)
  if (-not $homeFull.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
    $homeFull += [System.IO.Path]::DirectorySeparatorChar
  }
  return $target.StartsWith($homeFull, [System.StringComparison]::OrdinalIgnoreCase)
}

if (-not (Test-Path -LiteralPath $Zip -PathType Leaf)) { throw "找不到 zip: $Zip" }
$Zip = (Resolve-Path -LiteralPath $Zip).Path

$live = Resolve-LiveDshHome
$targets = @{}
$targets['process'] = Resolve-TargetHome $TargetProcessHome $env:DSH_PROCESS_HOME $live 'process-home'
$targets['user']    = Resolve-TargetHome $TargetUserHome    $env:DSH_USER_HOME    $live 'user-home'
$targetList = @($targets.Keys | ForEach-Object { "$_=$($targets[$_])" }) -join '; '
Write-Host "TARGETS(live DSH): $targetList"

# ---- 2. Extract to a temp dir ----
$work = Join-Path ([System.IO.Path]::GetTempPath()) ('dsh-vault-install-' + [guid]::NewGuid().ToString('N'))
[System.IO.Directory]::CreateDirectory($work) | Out-Null
try {
  [System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $work, $true)
} catch {
  # .NET Framework 4.5 lacks the overload with force; clear dir and retry.
  Get-ChildItem -LiteralPath $work -Force | Remove-Item -Recurse -Force
  [System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $work)
}

$manifestPath = Join-Path $work 'manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw 'vault 缺少 manifest.json' }
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.format -ne 'dsh-config-vault/1') { throw "不支持的 vault 格式: $($manifest.format)" }
if ($manifest.PSObject.Properties.Name -contains 'plugins' -and $null -ne $manifest.plugins) {
  throw '此 vault 含插件目录，必须由 DSH 插件安装器或 Node 版安装器同步；PowerShell 回退不直接复制插件文件。'
}

function Get-FileSha256([string]$path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $fs = [System.IO.File]::OpenRead($path)
    try { return [System.BitConverter]::ToString($sha.ComputeHash($fs)).Replace('-','').ToLowerInvariant() }
    finally { $fs.Dispose() }
  } finally { $sha.Dispose() }
}

# ---- 3. Build plan (process-home first; the same target path wins once) ----
$actions = New-Object System.Collections.ArrayList
$planned = @{}
$skippedCredential = 0
$skippedConflict = 0
$ordered = @($manifest.files | Sort-Object @{ Expression = { if ($_.targetRole -eq 'process') { 0 } else { 1 } } })
foreach ($f in $ordered) {
  $role = [string]$f.targetRole
  if ($role -notin @('process','user')) { throw "manifest 含未知 role: $role" }
  if (-not $targets.ContainsKey($role)) { throw "vault 含 $role 条目，但目标目录未配置" }

  $rel = ([string]$f.rel) -replace '\\', '/'
  if ([System.IO.Path]::IsPathRooted($rel)) { throw "manifest 含不安全路径: $rel" }
  $relParts = $rel -split '/'
  if (($relParts -contains '..') -or ($relParts -contains '.') -or ($relParts -contains '')) {
    throw "manifest 含不安全路径: $rel"
  }
  if ($relParts[0] -match '^[A-Za-z]:') { throw "manifest 含绝对路径: $rel" }

  $entry = ([string]$f.entry) -replace '\\', '/'
  $prefix = if ($role -eq 'process') { 'homes/process-home/' } else { 'homes/user-home/' }
  if (-not $entry.StartsWith($prefix)) { throw "manifest 条目与角色不匹配: $entry" }

  $name = Split-Path -Leaf $rel
  if (Test-Credential $name) { $skippedCredential++; continue }

  $homeDir = $targets[$role]
  $target = [System.IO.Path]::GetFullPath((Join-Path $homeDir ($relParts -join [System.IO.Path]::DirectorySeparatorChar)))
  if (-not (Test-InsideHome $homeDir $target)) { throw "目标路径越出目标目录: $rel" }
  $key = $target.ToLowerInvariant()
  if ($planned.ContainsKey($key)) {
    # Same relative path exists in both source homes and both roles now target
    # one live root; process-home already supplied the winning file.
    $skippedConflict++
    continue
  }

  $src = Join-Path $work ($entry -replace '/', [System.IO.Path]::DirectorySeparatorChar)
  if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw "vault 缺少条目文件: $entry" }

  $action = 'create'
  if (Test-Path -LiteralPath $target -PathType Leaf) {
    try {
      $before = Get-FileSha256 $target
      $after  = Get-FileSha256 $src
      if ($before -ceq $after) { $action = 'unchanged' } else { $action = 'overwrite' }
    } catch {
      # A live target may be held open by another process. Keep it as an
      # overwrite; the pre-backup will report it unreadable and apply skips it.
      $action = 'overwrite'
    }
  }
  [void]$actions.Add([pscustomobject]@{ action=$action; role=$role; rel=$rel; target=$target; source=$src })
  $planned[$key] = $true
}

$deleteExtras = $DeleteExtras -and (-not $KeepExtras)
if ($deleteExtras) {
  $seenHomes = @{}
  foreach ($role in @($targets.Keys)) {
    $homeDir = $targets[$role]
    $homeKey = ([System.IO.Path]::GetFullPath($homeDir)).ToLowerInvariant()
    if ($seenHomes.ContainsKey($homeKey)) { continue }
    $seenHomes[$homeKey] = $true
    if (-not (Test-Path -LiteralPath $homeDir)) { continue }
    foreach ($file in @(Get-ChildItem -LiteralPath $homeDir -Recurse -File -Force)) {
      $rel = ($file.FullName.Substring($homeDir.Length)).TrimStart([System.IO.Path]::DirectorySeparatorChar) -replace '\\', '/'
      if (Test-ExcludedRel $rel) { continue }
      if (Test-Credential $file.Name) { $skippedCredential++; continue }
      if (-not $planned.ContainsKey($file.FullName.ToLowerInvariant())) {
        [void]$actions.Add([pscustomobject]@{ action='delete'; role=$role; rel=$rel; target=$file.FullName; source=$null })
      }
    }
  }
}

$summary = @{ create=0; overwrite=0; unchanged=0; delete=0; skippedCredential=$skippedCredential; skippedConflict=$skippedConflict }
foreach ($a in $actions) { $summary[$a.action]++ }
$mode = if ($deleteExtras) { 'exact-sync (delete extras)' } else { 'overlay (keep extras)' }
Write-Host ("PLAN[{0}]: create={1} overwrite={2} unchanged={3} delete={4} skippedCredential={5} skippedConflict={6}" -f $mode, $summary.create, $summary.overwrite, $summary.unchanged, $summary.delete, $summary.skippedCredential, $summary.skippedConflict)

$environmentRequestPath = $null
$environmentRollbackPath = $null
$environmentResultPath = $null
$environmentSelected = @()
if (@($EnvironmentAction).Count -gt 0) {
  $environmentDir = Join-Path $work 'environment'
  $environmentManifestPath = Join-Path $environmentDir 'manifest.json'
  $collectorPath = Join-Path $environmentDir 'collect-environment.ps1'
  $plannerPath = Join-Path $environmentDir 'environment-plan.ps1'
  $adapterPath = Join-Path $environmentDir 'adapt-environment.ps1'
  foreach ($required in @($environmentManifestPath, $collectorPath, $plannerPath, $adapterPath)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "vault 缺少环境同步组件: $required" }
  }
  $environmentManifest = Get-Content -LiteralPath $environmentManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($environmentManifest.schema -ne 'dsh-vault-environment/1') { throw '环境清单 schema 不支持' }
  if (-not $manifest.environment -or $environmentManifest.manifestHash -ne $manifest.environment.manifestHash) {
    throw '环境清单哈希与 vault 清单不匹配'
  }
  $currentEnvironmentText = (& $collectorPath 2>$null | Out-String)
  if ($LASTEXITCODE -ne 0) { throw '无法采集当前机器环境状态' }
  $currentEnvironmentPath = Join-Path $work 'environment-current.json'
  Set-Content -LiteralPath $currentEnvironmentPath -Value $currentEnvironmentText -Encoding UTF8
  $environmentRequestPath = Join-Path $work 'environment-request.json'
  $allowedRoots = @($targets['process'])
  if ($targets['user'] -ne $targets['process']) { $allowedRoots += $targets['user'] }
  $plannerOutput = & $plannerPath -ManifestPath $environmentManifestPath -CurrentPath $currentEnvironmentPath `
    -RequestPath $environmentRequestPath -SelectedAction ($EnvironmentAction -join ',') -AllowedRoots $allowedRoots
  if ($LASTEXITCODE -ne 0) { throw '无法生成环境同步计划' }
  $environmentPlan = ($plannerOutput | Out-String) | ConvertFrom-Json
  $environmentSelected = @($environmentPlan.selected)
  Write-Host ("ENV PLAN: {0}" -f ($environmentSelected -join ', '))
}

$doWrite = $Confirm -and (-not $WhatIf)
if (-not $doWrite) {
  Write-Host '[DryRun] 未写入任何文件。加 -Confirm 才会真正安装。'
  $actions | ForEach-Object { '{0,-10} {1}' -f $_.action, $_.rel }
  if ($environmentSelected.Count -gt 0) { Write-Host '[DryRun] 环境同步未执行。' }
  return
}

# ---- 4. Pre-backup each distinct touched home (FULL snapshot, credentials included) ----
if (-not $BackupDir) { $BackupDir = Join-Path ([System.IO.Path]::GetTempPath()) 'dsh-vault-backups' }
if (-not (Test-Path -LiteralPath $BackupDir)) { New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null }
$BackupDir = (Resolve-Path -LiteralPath $BackupDir).Path
$stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH-mm-ssZ')
$backups = @()
$backupSkipped = @()
$skippedTargets = @{}
$touched = @{}
foreach ($a in $actions) {
  if ($a.action -eq 'unchanged') { continue }
  $homeDir = $targets[$a.role]
  if (-not $homeDir) { continue }
  $key = ([System.IO.Path]::GetFullPath($homeDir)).ToLowerInvariant()
  if (-not $touched.ContainsKey($key)) { $touched[$key] = $homeDir }
}
foreach ($key in @($touched.Keys)) {
  $homeDir = $touched[$key]
  $roles = @($targets.Keys | Where-Object { ([System.IO.Path]::GetFullPath($targets[$_])).ToLowerInvariant() -eq $key })
  $label = if ($roles.Count -gt 1) { 'dsh-home' } elseif ($roles.Count -eq 1) { if ($roles[0] -eq 'process') { 'process-home' } else { 'user-home' } } else { 'dsh-home' }
  $bfile = Join-Path $BackupDir ("pre-install-$stamp-$label.zip")

  # A live home contains files another process holds open (Chromium's
  # Network/Cookies is the usual one). Probe each file and skip a locked one
  # instead of aborting the whole install; a skipped target is never modified
  # later, so its live content stays intact.
  $zipArchive = [System.IO.Compression.ZipFile]::Open($bfile, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($file in @(Get-ChildItem -LiteralPath $homeDir -Recurse -File -Force)) {
      $rel = ($file.FullName.Substring($homeDir.Length)).TrimStart([System.IO.Path]::DirectorySeparatorChar) -replace '\\', '/'
      $fs = $null
      try {
        $fs = [System.IO.File]::Open($file.FullName, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
      } catch {
        $backupSkipped += [pscustomobject]@{ home=$homeDir; rel=$rel; code='EBUSY' }
        $skippedTargets[$file.FullName.ToLowerInvariant()] = $true
        continue
      }
      try {
        $entry = $zipArchive.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Fastest)
        $entryStream = $entry.Open()
        try { $fs.CopyTo($entryStream) } finally { $entryStream.Dispose() }
      } finally {
        $fs.Dispose()
      }
    }
  } catch {
    $zipArchive.Dispose()
    if (Test-Path -LiteralPath $bfile) { Remove-Item -LiteralPath $bfile -Force }
    throw
  }
  $zipArchive.Dispose()
  $backups += $bfile
  if ($backupSkipped.Count -gt 0) {
    Write-Warning ("BACKUP [$label] skipped {0} locked file(s); their overwrite/delete actions will be skipped" -f $backupSkipped.Count)
  }
  Write-Host "BACKUP [$label] -> $bfile"
}

# ---- 5. Apply ----
$errors = New-Object System.Collections.ArrayList
$skippedLocked = @()
$applied = 0
foreach ($a in $actions) {
  if ($a.action -eq 'unchanged') { continue }
  $targetKey = ([System.IO.Path]::GetFullPath($a.target)).ToLowerInvariant()
  if ($skippedTargets.ContainsKey($targetKey)) {
    $skippedLocked += [pscustomobject]@{ rel=$a.rel; action=$a.action; code='EBUSY' }
    continue
  }
  try {
    if ($a.action -eq 'delete') {
      if (Test-Path -LiteralPath $a.target) { Remove-Item -LiteralPath $a.target -Force }
    } else {
      $dir = Split-Path -Parent $a.target
      if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
      Copy-Item -LiteralPath $a.source -Destination $a.target -Force
    }
    $applied++
  } catch {
    [void]$errors.Add([pscustomobject]@{ rel=$a.rel; action=$a.action; error=$_.Exception.Message })
  }
}

if ($environmentSelected.Count -gt 0) {
  if ($errors.Count -gt 0) {
    [void]$errors.Add([pscustomobject]@{ rel='environment'; action='apply'; error='Skipped because file install reported errors' })
  } else {
    $environmentBackupDir = Join-Path $BackupDir ("environment-" + $stamp)
    New-Item -ItemType Directory -Path $environmentBackupDir -Force | Out-Null
    $environmentRequestPath = Join-Path $environmentBackupDir 'environment-request.json'
    Copy-Item -LiteralPath (Join-Path $work 'environment-request.json') -Destination $environmentRequestPath -Force
    $environmentRollbackPath = Join-Path $environmentBackupDir 'environment-rollback.json'
    $environmentResultPath = Join-Path $environmentBackupDir 'environment-result.json'
    $adapterPath = Join-Path $work 'environment/adapt-environment.ps1'
    $environmentOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $adapterPath `
      -RequestFile $environmentRequestPath -ResultFile $environmentResultPath `
      -RollbackFile $environmentRollbackPath -Confirm 2>&1
    $environmentCode = $LASTEXITCODE
    if ($environmentCode -ne 0) {
      [void]$errors.Add([pscustomobject]@{
        rel='environment'; action='apply'
        error=("Environment adapter exited {0}: {1}" -f $environmentCode, (($environmentOutput | Out-String).Trim()))
      })
    }
  }
}

$sourceHomes = @($manifest.homes | ForEach-Object {
  [pscustomobject]@{ role=$_.role; label=$_.label; source=$_.source }
})
$report = [pscustomobject]@{
  appliedAt     = (Get-Date).ToUniversalTime().ToString('o')
  targets       = $targets
  sourceHomes   = $sourceHomes
  backups       = $backups
  backupSkipped = $backupSkipped
  skippedLocked = $skippedLocked
  summary       = $summary
  applied       = $applied
  errors        = $errors.ToArray()
  environment   = [pscustomobject]@{
    selected = $environmentSelected
    requestFile = $environmentRequestPath
    rollbackFile = $environmentRollbackPath
    resultFile = $environmentResultPath
  }
}
$reportPath = Join-Path $BackupDir "restore-report-$stamp.json"
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $reportPath -Encoding UTF8
Write-Host ("DONE applied={0} errors={1} skippedLocked={2} backupSkipped={3} report={4}" -f $applied, $errors.Count, $skippedLocked.Count, $backupSkipped.Count, $reportPath)
if ($errors.Count -gt 0) { exit 1 }
