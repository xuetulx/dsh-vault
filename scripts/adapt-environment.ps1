[CmdletBinding()]
param(
  [string]$RequestFile,
  [string]$ResultFile,
  [string]$RollbackFile,
  [string]$RestoreFrom,
  [string]$StateDir,
  [switch]$WhatIf,
  [switch]$Confirm
)

$ErrorActionPreference = 'Stop'

$sensitiveName = '(?i)(SECRET|TOKEN|PASSWORD|PASSWD|PASS|APIKEY|API_KEY|ACCESSKEY|ACCESS_KEY|PRIVATEKEY|PRIVATE_KEY|CREDENTIAL|CONNECTIONSTRING|COOKIE|SESSION|AUTH)'
$sensitiveValue = '(?i)(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@)'
$packageKeys = @{
  npm = @('registry', 'proxy', 'https-proxy', 'cache', 'prefix')
  pnpm = @('registry', 'store-dir', 'cache-dir')
  git = @('core.autocrlf', 'core.eol', 'init.defaultBranch')
}

function Test-SafeName([string]$Name) {
  return ($Name -match '^[A-Za-z_][A-Za-z0-9_]*$') -and ($Name -notmatch $sensitiveName)
}

function Test-SafeValue([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $true }
  if ($Value -match $sensitiveValue) { return $false }
  if ($Value -match '(?i)([?&](token|access_token|key|api_key|secret|password|sig|signature|credential)=)') { return $false }
  if ($Value -match '(?i)\bBearer\s+[A-Za-z0-9._~+/-]+=*') { return $false }
  return $true
}

function Get-StatePath([string]$Name) {
  if ([string]::IsNullOrWhiteSpace($StateDir)) { return $null }
  return (Join-Path $StateDir $Name)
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

function Read-StateMap([string]$Name) {
  $file = Get-StatePath $Name
  if (-not $file -or -not (Test-Path -LiteralPath $file)) { return @{} }
  $value = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($null -eq $value) { return @{} }
  return $value
}

function Write-StateMap([string]$Name, $Map) {
  $file = Get-StatePath $Name
  if (-not $file) { throw 'StateDir is required for state mode' }
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
  $json = $Map | ConvertTo-Json -Depth 8 -Compress
  [IO.File]::WriteAllText($file, $json, (New-Object Text.UTF8Encoding($false)))
}

function Get-EnvironmentValue([string]$Name) {
  if ($StateDir) {
    $map = Read-StateMap 'environment.json'
    if ($map.PSObject.Properties.Name -contains $Name) {
      return [string]$map.$Name
    }
    return $null
  }
  return [Environment]::GetEnvironmentVariable($Name, 'User')
}

function Set-EnvironmentValue([string]$Name, [string]$Value) {
  if ($StateDir) {
    $map = Read-StateMap 'environment.json'
    $map | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force
    Write-StateMap 'environment.json' $map
    return
  }
  [Environment]::SetEnvironmentVariable($Name, $Value, 'User')
}

function Get-CommandPath([string]$Name) {
  $command = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $command) { return $null }
  return $command.Source
}

function Get-PackageValue([string]$Manager, [string]$Key) {
  if ($StateDir) {
    $map = Read-StateMap 'config.json'
    $id = "$Manager`:$Key"
    if ($map.PSObject.Properties.Name -contains $id) { return [string]$map.$id }
    return $null
  }
  if ($Manager -eq 'git') {
    $git = Get-CommandPath 'git.exe'
    if (-not $git) { $git = Get-CommandPath 'git' }
    if (-not $git) { return $null }
    $output = & $git @('config', '--global', '--get', $Key) 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    return (($output | Out-String).Trim())
  }
  $commandName = if ($Manager -eq 'npm') { 'npm.cmd' } else { 'pnpm.cmd' }
  $command = Get-CommandPath $commandName
  if (-not $command) { $command = Get-CommandPath $Manager }
  if (-not $command) { return $null }
  $output = & $command @('config', 'get', $Key) 2>$null
  if ($LASTEXITCODE -ne 0) { return $null }
  $value = (($output | Out-String).Trim())
  if ($value -eq 'null' -or $value -eq 'undefined') { return $null }
  return $value
}

function Set-PackageValue([string]$Manager, [string]$Key, [string]$Value) {
  if ($StateDir) {
    $map = Read-StateMap 'config.json'
    $id = "$Manager`:$Key"
    $map | Add-Member -NotePropertyName $id -NotePropertyValue $Value -Force
    Write-StateMap 'config.json' $map
    return
  }
  if ($Manager -eq 'git') {
    $git = Get-CommandPath 'git.exe'
    if (-not $git) { $git = Get-CommandPath 'git' }
    if (-not $git) { throw 'git executable not found' }
    & $git @('config', '--global', $Key, $Value)
    if ($LASTEXITCODE -ne 0) { throw "git config failed for $Key" }
    return
  }
  $commandName = if ($Manager -eq 'npm') { 'npm.cmd' } else { 'pnpm.cmd' }
  $command = Get-CommandPath $commandName
  if (-not $command) { $command = Get-CommandPath $Manager }
  if (-not $command) { throw "$Manager executable not found" }
  & $command @('config', 'set', $Key, $Value, '--location=user')
  if ($LASTEXITCODE -ne 0) { throw "$Manager config failed for $Key" }
}

function Test-AllowedPath([string]$Path, [string[]]$Roots) {
  $full = [IO.Path]::GetFullPath($Path)
  foreach ($root in $Roots) {
    if ([string]::IsNullOrWhiteSpace($root)) { continue }
    $rootFull = [IO.Path]::GetFullPath($root).TrimEnd('\', '/')
    if ($full.Equals($rootFull, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    if ($full.StartsWith($rootFull + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

function Write-JsonAtomic([string]$Path, $Value) {
  $directory = Split-Path -Parent $Path
  if (-not [string]::IsNullOrWhiteSpace($directory)) {
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
  }
  $temp = "$Path.tmp-$PID"
  $json = $Value | ConvertTo-Json -Depth 12 -Compress
  [IO.File]::WriteAllText($temp, $json, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temp -Destination $Path -Force
}

function Add-RollbackItem($Item) {
  $script:rollbackItems += $Item
}

function Get-RollbackItem($Action) {
  switch ($Action.kind) {
    'environment-variable' {
      $value = Get-EnvironmentValue $Action.key
      return [ordered]@{
        kind = 'environment-variable'
        key = $Action.key
        existed = ($null -ne $value)
        originalValue = $value
      }
    }
    'path' {
      $value = Get-EnvironmentValue 'Path'
      return [ordered]@{
        kind = 'path'
        key = 'Path'
        existed = ($null -ne $value)
        originalValue = $value
      }
    }
    'package-config' {
      $value = Get-PackageValue $Action.manager $Action.key
      return [ordered]@{
        kind = 'package-config'
        manager = $Action.manager
        key = $Action.key
        existed = ($null -ne $value)
        originalValue = $value
      }
    }
    'path-rewrite' {
      if (-not (Test-Path -LiteralPath $Action.targetFile)) { throw "Path rewrite target not found: $($Action.targetFile)" }
      $backupDir = Split-Path -Parent $RollbackFile
      $id = Get-Sha256File $Action.targetFile
      $backup = Join-Path $backupDir "$id.bak"
      Copy-Item -LiteralPath $Action.targetFile -Destination $backup -Force
      return [ordered]@{
        kind = 'path-rewrite'
        targetFile = $Action.targetFile
        backupFile = $backup
      }
    }
    default { throw "Unsupported action kind: $($Action.kind)" }
  }
}

function Invoke-SelectedAction($Action) {
  switch ($Action.kind) {
    'environment-variable' {
      Set-EnvironmentValue $Action.key $Action.value
    }
    'path' {
      $current = [string](Get-EnvironmentValue 'Path')
      $entries = @()
      if (-not [string]::IsNullOrWhiteSpace($current)) {
        $entries = @($current -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
      }
      $seen = @{}
      foreach ($entry in $entries) { $seen[$entry.ToLowerInvariant()] = $true }
      foreach ($entry in @($Action.entriesToAdd)) {
        if ([string]::IsNullOrWhiteSpace($entry)) { continue }
        if (-not $seen.ContainsKey($entry.ToLowerInvariant())) {
          $entries += $entry
          $seen[$entry.ToLowerInvariant()] = $true
        }
      }
      Set-EnvironmentValue 'Path' ($entries -join ';')
    }
    'package-config' {
      Set-PackageValue $Action.manager $Action.key $Action.value
    }
    'path-rewrite' {
      $text = [IO.File]::ReadAllText($Action.targetFile, [Text.Encoding]::UTF8)
      $slashSource = $Action.sourcePath.Replace('\', '/')
      $updated = $text.Replace($Action.sourcePath, $Action.targetPath)
      if ($slashSource -ne $Action.sourcePath) {
        $updated = $updated.Replace($slashSource, $Action.targetPath.Replace('\', '/'))
      }
      $temp = "$($Action.targetFile).tmp-$PID"
      [IO.File]::WriteAllText($temp, $updated, (New-Object Text.UTF8Encoding($false)))
      Move-Item -LiteralPath $temp -Destination $Action.targetFile -Force
    }
    default { throw "Unsupported action kind: $($Action.kind)" }
  }
}

function Restore-RollbackItem($Item) {
  switch ($Item.kind) {
    'environment-variable' {
      if ($Item.existed) { Set-EnvironmentValue $Item.key ([string]$Item.originalValue) }
      elseif ($StateDir) {
        $map = Read-StateMap 'environment.json'
        if ($map.PSObject.Properties.Name -contains $Item.key) {
          $map.PSObject.Properties.Remove($Item.key)
          Write-StateMap 'environment.json' $map
        }
      } else {
        [Environment]::SetEnvironmentVariable($Item.key, $null, 'User')
      }
    }
    'path' {
      if ($Item.existed) { Set-EnvironmentValue 'Path' ([string]$Item.originalValue) }
      elseif ($StateDir) {
        $map = Read-StateMap 'environment.json'
        if ($map.PSObject.Properties.Name -contains 'Path') {
          $map.PSObject.Properties.Remove('Path')
          Write-StateMap 'environment.json' $map
        }
      } else {
        [Environment]::SetEnvironmentVariable('Path', $null, 'User')
      }
    }
    'package-config' {
      if ($Item.existed) { Set-PackageValue $Item.manager $Item.key ([string]$Item.originalValue) }
      elseif ($StateDir) {
        $map = Read-StateMap 'config.json'
        $id = "$($Item.manager)`:$($Item.key)"
        if ($map.PSObject.Properties.Name -contains $id) {
          $map.PSObject.Properties.Remove($id)
          Write-StateMap 'config.json' $map
        }
      }
    }
    'path-rewrite' {
      Copy-Item -LiteralPath $Item.backupFile -Destination $Item.targetFile -Force
    }
    default { throw "Unsupported rollback kind: $($Item.kind)" }
  }
}

$script:rollbackItems = New-Object System.Collections.ArrayList

try {
  if ($RestoreFrom) {
    if (-not $Confirm) { throw 'Rollback requires -Confirm' }
    $rollback = Get-Content -LiteralPath $RestoreFrom -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($item in @($rollback.items)) { Restore-RollbackItem $item }
    $result = [ordered]@{
      schema = 'dsh-vault-environment-result/1'
      ok = $true
      restored = @($rollback.items).Count
      rollbackFile = $RestoreFrom
    }
    if ($ResultFile) { Write-JsonAtomic $ResultFile $result }
    $result | ConvertTo-Json -Depth 8 -Compress
    exit 0
  }

  if (-not $RequestFile) { throw 'RequestFile is required' }
  if (-not $Confirm -and -not $WhatIf) { throw 'Apply requires -Confirm' }
  $request = Get-Content -LiteralPath $RequestFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($request.schema -ne 'dsh-vault-environment-apply/1') { throw "Unsupported request schema: $($request.schema)" }
  if ($null -eq $request.actions) { throw 'Request actions are required' }

  $actions = @($request.actions)
  foreach ($action in $actions) {
    switch ($action.kind) {
      'environment-variable' {
        if (-not (Test-SafeName $action.key)) { throw "Unsafe environment name: $($action.key)" }
        if (-not (Test-SafeValue $action.value)) { throw "Sensitive environment value: $($action.key)" }
      }
      'path' {
        foreach ($entry in @($action.entriesToAdd)) {
          if (-not (Test-SafeValue $entry)) { throw 'Sensitive PATH entry' }
        }
      }
      'package-config' {
        if ($action.manager -notin @('npm', 'pnpm', 'git')) { throw "Unsupported package manager: $($action.manager)" }
        if ($packageKeys[$action.manager] -notcontains $action.key) { throw "Unsupported config key: $($action.key)" }
        if (-not (Test-SafeValue $action.value)) { throw "Sensitive config value: $($action.key)" }
      }
      'path-rewrite' {
        if (-not (Test-AllowedPath $action.targetFile @($request.allowedRoots))) { throw "Path rewrite outside allowed roots: $($action.targetFile)" }
        if (-not (Test-SafeValue $action.sourcePath) -or -not (Test-SafeValue $action.targetPath)) { throw 'Sensitive path rewrite value' }
      }
      default { throw "Unsupported action kind: $($action.kind)" }
    }
  }

  if ($WhatIf) {
    $result = [ordered]@{
      schema = 'dsh-vault-environment-result/1'
      ok = $true
      whatIf = $true
      wouldApply = @($actions | ForEach-Object { $_.id })
    }
    $result | ConvertTo-Json -Depth 8 -Compress
    exit 0
  }

  foreach ($action in $actions) {
    $item = Get-RollbackItem $action
    Add-RollbackItem $item
  }

  $rollback = [ordered]@{
    schema = 'dsh-vault-environment-rollback/1'
    createdAt = (Get-Date).ToUniversalTime().ToString('o')
    stateDir = $StateDir
    items = @($rollbackItems)
  }
  Write-JsonAtomic $RollbackFile $rollback

  $applied = New-Object System.Collections.ArrayList
  try {
    foreach ($action in $actions) {
      Invoke-SelectedAction $action
      $applied.Add($action.id) | Out-Null
    }
    $result = [ordered]@{
      schema = 'dsh-vault-environment-result/1'
      ok = $true
      applied = @($applied)
      rolledBack = $false
      rollbackFile = $RollbackFile
    }
    if ($ResultFile) { Write-JsonAtomic $ResultFile $result }
    $result | ConvertTo-Json -Depth 8 -Compress
    exit 0
  } catch {
    $result = [ordered]@{
      schema = 'dsh-vault-environment-result/1'
      ok = $false
      applied = @($applied)
      error = $_.Exception.Message
      rolledBack = $false
      rollbackFile = $RollbackFile
    }
    if ($ResultFile) { Write-JsonAtomic $ResultFile $result }
    $result | ConvertTo-Json -Depth 8 -Compress
    exit 1
  }
} catch {
  $result = [ordered]@{
    schema = 'dsh-vault-environment-result/1'
    ok = $false
    error = $_.Exception.Message
  }
  if ($ResultFile -and -not $WhatIf) { Write-JsonAtomic $ResultFile $result }
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
