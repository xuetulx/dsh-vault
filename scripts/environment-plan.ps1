#Requires -Version 5.1
<#
.SYNOPSIS
  Build a standalone environment apply request from a packed manifest.
.DESCRIPTION
  PowerShell counterpart of lib/environment-plan.js for install.ps1, which
  must work on a fresh machine without Node or the plugin installed.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$ManifestPath,
  [Parameter(Mandatory=$true)][string]$CurrentPath,
  [Parameter(Mandatory=$true)][string]$RequestPath,
  [Parameter(Mandatory=$true)][string]$SelectedAction,
  [string[]]$AllowedRoots = @()
)

$ErrorActionPreference = 'Stop'
$sensitiveValue = '(?i)(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@)'
$rewriteExtensions = @('.yml', '.yaml', '.json', '.ps1', '.cmd', '.bat', '.ini', '.conf')
$maxRewriteBytes = 2MB
$maxRewriteFiles = 20000

function Test-SafeValue([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $true }
  if ($Value -match $sensitiveValue) { return $false }
  if ($Value -match '(?i)([?&](token|access_token|key|api_key|secret|password|sig|signature|credential)=)') { return $false }
  if ($Value -match '(?i)\bBearer\s+[A-Za-z0-9._~+/-]+=*') { return $false }
  return $true
}

function Get-Prop($Object, [string]$Name, $Default = $null) {
  if ($null -eq $Object) { return $Default }
  $property = $Object.PSObject.Properties[$Name]
  if ($null -eq $property) { return $Default }
  return $property.Value
}

function Compare-Value([string]$SourceValue, [string]$TargetValue) {
  if (-not (Test-SafeValue $SourceValue) -or -not (Test-SafeValue $TargetValue)) {
    return @{ action = 'skip-sensitive'; selectable = $false }
  }
  if ([string]::IsNullOrWhiteSpace($TargetValue)) {
    return @{ action = 'add'; selectable = $true }
  }
  if ($SourceValue.ToLowerInvariant() -eq $TargetValue.ToLowerInvariant()) {
    return @{ action = 'unchanged'; selectable = $false }
  }
  return @{ action = 'conflict'; selectable = $true }
}

function Get-Sha256Text([string]$Text) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
    return [System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

function Get-Sha256File([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      return [System.BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
    } finally {
      $sha.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
}

function Get-RewriteCandidates([string]$SourcePath, [string[]]$Roots) {
  $candidates = New-Object System.Collections.ArrayList
  if ([string]::IsNullOrWhiteSpace($SourcePath)) { return $candidates.ToArray() }
  $visited = 0
  $stack = New-Object System.Collections.Stack
  foreach ($root in @($Roots | Where-Object { $_ } | Sort-Object -Unique)) {
    if (Test-Path -LiteralPath $root -PathType Container) { $stack.Push((Resolve-Path -LiteralPath $root).Path) }
  }
  while ($stack.Count -gt 0 -and $visited -lt $maxRewriteFiles) {
    $dir = [string]$stack.Pop()
    try { $entries = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction Stop) } catch { continue }
    foreach ($entry in $entries) {
      if ($visited -ge $maxRewriteFiles) { break }
      if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
      if ($entry.PSIsContainer) {
        $lower = $entry.Name.ToLowerInvariant()
        if ($lower -in @('node_modules', '.git', 'temp', 'tmp', '.dsh-memory', 'backups')) { continue }
        $stack.Push($entry.FullName)
        continue
      }
      $visited++
      if ($rewriteExtensions -notcontains $entry.Extension.ToLowerInvariant()) { continue }
      if ($entry.Length -gt $maxRewriteBytes) { continue }
      try {
        $text = [System.IO.File]::ReadAllText($entry.FullName, [System.Text.Encoding]::UTF8)
        if ($text.Contains([char]0)) { continue }
        $slashSource = $SourcePath.Replace('\\', '/')
        $count = [regex]::Matches($text, [regex]::Escape($SourcePath)).Count
        if ($slashSource -ne $SourcePath) { $count += [regex]::Matches($text, [regex]::Escape($slashSource)).Count }
        if ($count -le 0) { continue }
        $sha = Get-Sha256File $entry.FullName
        [void]$candidates.Add([pscustomobject]@{
          targetFile = $entry.FullName
          sourcePath = $SourcePath
          occurrences = $count
          sha256 = $sha
        })
      } catch {
        continue
      }
    }
  }
  return @($candidates.ToArray() | Sort-Object targetFile)
}

$manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$current = Get-Content -LiteralPath $CurrentPath -Raw -Encoding UTF8 | ConvertFrom-Json
$targetHomes = @{}
if ($AllowedRoots.Count -gt 0) { $targetHomes['process'] = [string]$AllowedRoots[0] }
if ($AllowedRoots.Count -gt 1) { $targetHomes['user'] = [string]$AllowedRoots[1] }
$targetDshHome = if ($targetHomes['process']) { $targetHomes['process'] } elseif ($targetHomes['user']) { $targetHomes['user'] } else { '' }

$actions = New-Object System.Collections.ArrayList
$currentEnv = @{}
foreach ($item in @(Get-Prop $current 'userEnvironment' @())) {
  $name = [string](Get-Prop $item 'name' '')
  if ($name) { $currentEnv[$name.ToUpperInvariant()] = [string](Get-Prop $item 'value' '') }
}

foreach ($item in @(Get-Prop $manifest 'userEnvironment' @() | Sort-Object { [string](Get-Prop $_ 'name' '') })) {
  $name = ([string](Get-Prop $item 'name' '')).ToUpperInvariant()
  $sourceValue = [string](Get-Prop $item 'value' '')
  $targetValue = if ($currentEnv.ContainsKey($name)) { $currentEnv[$name] } else { $null }
  $comparison = Compare-Value $sourceValue $targetValue
  [void]$actions.Add([pscustomobject]@{
    id = "env:$name"; kind = 'environment-variable'; key = $name
    action = $comparison.action; sourceValue = $sourceValue; targetValue = $targetValue
    selectable = $comparison.selectable
  })
}

$sourcePaths = @(Get-Prop $manifest 'pathEntries' @() | ForEach-Object { [string](Get-Prop $_ 'expanded' '') } | Where-Object { $_ })
$currentPaths = @(Get-Prop $current 'pathEntries' @() | ForEach-Object { [string]$_ } | Where-Object { $_ })
$currentPathSet = @{}
foreach ($entry in $currentPaths) { $currentPathSet[$entry.ToLowerInvariant()] = $true }
$additions = New-Object System.Collections.ArrayList
$missingPaths = New-Object System.Collections.ArrayList
foreach ($entry in $sourcePaths) {
  if ($currentPathSet.ContainsKey($entry.ToLowerInvariant())) { continue }
  if (Test-Path -LiteralPath $entry) { [void]$additions.Add($entry) } else { [void]$missingPaths.Add($entry) }
}
if ($additions.Count -gt 0 -or $missingPaths.Count -gt 0) {
  [void]$actions.Add([pscustomobject]@{
    id = 'path:user'; kind = 'path'; action = $(if ($additions.Count -gt 0) { 'add' } else { 'missing-path' })
    sourceValue = $sourcePaths; targetValue = $currentPaths; entriesToAdd = $additions.ToArray()
    missingPaths = $missingPaths.ToArray(); selectable = ($additions.Count -gt 0)
  })
}

$packageMap = @{
  npm = @{ registry = 'registry'; proxy = 'proxy'; httpsProxy = 'https-proxy'; cacheDir = 'cache'; prefix = 'prefix' }
  pnpm = @{ registry = 'registry'; storeDir = 'store-dir'; cacheDir = 'cache-dir' }
  git = @{ 'core.autocrlf' = 'core.autocrlf'; 'core.eol' = 'core.eol'; 'init.defaultBranch' = 'init.defaultBranch' }
}
$sourcePackage = Get-Prop $manifest 'packageManagers' $null
$currentPackage = Get-Prop $current 'packageManagers' $null
foreach ($manager in @('npm', 'pnpm', 'git')) {
  $sourceManager = Get-Prop $sourcePackage $manager $null
  $currentManager = Get-Prop $currentPackage $manager $null
  foreach ($key in $packageMap[$manager].Keys) {
    $sourceValue = [string](Get-Prop $sourceManager $key '')
    if ([string]::IsNullOrWhiteSpace($sourceValue)) { continue }
    $targetValue = [string](Get-Prop $currentManager $key '')
    $comparison = Compare-Value $sourceValue $targetValue
    [void]$actions.Add([pscustomobject]@{
      id = "config:${manager}:$key"; kind = $(if ($manager -eq 'git') { 'git-config' } else { 'package-config' })
      manager = $manager; key = $key; adapterKey = $packageMap[$manager][$key]
      action = $comparison.action; sourceValue = $sourceValue; targetValue = $targetValue
      selectable = $comparison.selectable
    })
  }
}

$mapping = @(Get-Prop $manifest 'pathMappings' @()) | Where-Object { (Get-Prop $_ 'id' '') -eq 'dsh-home' } | Select-Object -First 1
$sourceDshHome = [string](Get-Prop $mapping 'source' '')
if ($sourceDshHome -and $targetDshHome -and $sourceDshHome.ToLowerInvariant() -ne $targetDshHome.ToLowerInvariant()) {
  foreach ($candidate in @(Get-RewriteCandidates $sourceDshHome $AllowedRoots)) {
    $idHash = Get-Sha256Text ($candidate.targetFile + "`n" + $candidate.sourcePath + "`n" + $targetDshHome)
    [void]$actions.Add([pscustomobject]@{
      id = 'rewrite:' + $idHash.Substring(0, 16); kind = 'path-rewrite'; action = 'update'
      sourceValue = $candidate.sourcePath; targetValue = $targetDshHome; targetFile = $candidate.targetFile
      occurrences = $candidate.occurrences; selectable = $true
    })
  }
}

$selected = New-Object System.Collections.ArrayList
$selectedIds = @($SelectedAction -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Sort-Object -Unique)
foreach ($id in $selectedIds) {
  $action = $actions | Where-Object { $_.id -eq $id } | Select-Object -First 1
  if ($null -eq $action) { throw "Unknown environment action: $id" }
  if (-not $action.selectable) { throw "Environment action is not selectable: $id" }
  if ($action.action -notin @('add', 'update', 'conflict')) { throw "Environment action is not applicable: $id" }
  [void]$selected.Add($action)
}

$adapterActions = foreach ($action in $selected) {
  switch ($action.kind) {
    'environment-variable' { [ordered]@{ id = $action.id; kind = 'environment-variable'; key = $action.key; value = $action.sourceValue } }
    'path' { [ordered]@{ id = $action.id; kind = 'path'; entriesToAdd = @($action.entriesToAdd) } }
    'package-config' { [ordered]@{ id = $action.id; kind = 'package-config'; manager = $action.manager; key = $action.adapterKey; value = $action.sourceValue } }
    'git-config' { [ordered]@{ id = $action.id; kind = 'package-config'; manager = 'git'; key = $action.adapterKey; value = $action.sourceValue } }
    'path-rewrite' { [ordered]@{ id = $action.id; kind = 'path-rewrite'; targetFile = $action.targetFile; sourcePath = $action.sourceValue; targetPath = $action.targetValue } }
  }
}

$request = [ordered]@{
  schema = 'dsh-vault-environment-apply/1'
  planHash = $(Get-Sha256Text ($CurrentPath + "`n" + ($AllowedRoots -join "`n")))
  allowedRoots = @($AllowedRoots)
  actions = @($adapterActions)
}
$requestDir = Split-Path -Parent $RequestPath
if (-not (Test-Path -LiteralPath $requestDir)) { New-Item -ItemType Directory -Path $requestDir -Force | Out-Null }
[System.IO.File]::WriteAllText($RequestPath, ($request | ConvertTo-Json -Depth 10), [System.Text.UTF8Encoding]::new($false))
[ordered]@{ ok = $true; selected = @($selected | ForEach-Object { $_.id }); requestPath = $RequestPath } | ConvertTo-Json -Depth 5 -Compress
