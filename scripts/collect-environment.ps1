[CmdletBinding()]
param(
  [string]$AdditionalNamesJson = '[]',
  [string]$DshExecutablePath = ''
)

$ErrorActionPreference = 'Stop'

$sensitiveName = '(?i)(SECRET|TOKEN|PASSWORD|PASSWD|PASS|APIKEY|API_KEY|ACCESSKEY|ACCESS_KEY|PRIVATEKEY|PRIVATE_KEY|CREDENTIAL|CONNECTIONSTRING|COOKIE|SESSION|AUTH)'
$sensitiveValue = '(?i)(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@)'
$allowedNames = @(
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'npm_config_registry', 'npm_config_cache', 'npm_config_prefix',
  'PNPM_HOME', 'PNPM_STORE_DIR', 'COREPACK_HOME',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'
)

function Test-SafeName([string]$Name) {
  return ($Name -match '^[A-Za-z_][A-Za-z0-9_]*$') -and ($Name -notmatch $sensitiveName)
}

function Test-SafeValue([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $true }
  if ($Value -match $sensitiveValue) { return $false }
  if ($Value -match '(?i)([?&](token|access_token|key|api_key|secret|password|sig|signature|credential)=)') { return $false }
  return $true
}

function Get-CommandPath([string]$Name) {
  $command = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $command) { return $null }
  return $command.Source
}

function Get-CommandVersion([string]$Path, [string]$Name) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
  try {
    if ($Name -eq 'powershell') {
      return $PSVersionTable.PSVersion.ToString()
    }
    $output = & $Path --version 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    return (($output | Select-Object -First 1) | Out-String).Trim()
  } catch {
    return $null
  }
}

function Get-ConfigValue([string]$CommandPath, [string[]]$Arguments) {
  if ([string]::IsNullOrWhiteSpace($CommandPath)) { return '' }
  try {
    $output = & $CommandPath @Arguments 2>$null
    if ($LASTEXITCODE -ne 0) { return '' }
    $value = (($output | Out-String).Trim())
    if ($value -eq 'null' -or $value -eq 'undefined') { return '' }
    return $value
  } catch {
    return ''
  }
}

try {
  $additional = @()
  if (-not [string]::IsNullOrWhiteSpace($AdditionalNamesJson)) {
    $parsed = ConvertFrom-Json -InputObject $AdditionalNamesJson
    foreach ($item in @($parsed)) {
      $name = [string]$item
      if (-not (Test-SafeName $name)) { continue }
      $additional += $name.ToUpperInvariant()
    }
  }
  $allowed = @($allowedNames + $additional | Sort-Object -Unique)

  $userEnvironment = @()
  $userMap = [Environment]::GetEnvironmentVariables('User')
  foreach ($name in ($userMap.Keys | Sort-Object)) {
    $textName = [string]$name
    $textValue = [string]$userMap[$name]
    if ($allowed -notcontains $textName.ToUpperInvariant()) { continue }
    if (-not (Test-SafeName $textName)) { continue }
    if (-not (Test-SafeValue $textValue)) { continue }
    $userEnvironment += [ordered]@{ name = $textName; value = $textValue }
  }

  $userPath = [string][Environment]::GetEnvironmentVariable('Path', 'User')
  $pathEntries = @()
  if (-not [string]::IsNullOrWhiteSpace($userPath)) {
    $pathEntries = @($userPath -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  }

  $npm = Get-CommandPath 'npm.cmd'
  if (-not $npm) { $npm = Get-CommandPath 'npm' }
  $pnpm = Get-CommandPath 'pnpm.cmd'
  if (-not $pnpm) { $pnpm = Get-CommandPath 'pnpm' }
  $git = Get-CommandPath 'git.exe'
  if (-not $git) { $git = Get-CommandPath 'git' }

  $npmRegistry = Get-ConfigValue $npm @('config', 'get', 'registry')
  $npmProxy = Get-ConfigValue $npm @('config', 'get', 'proxy')
  $npmHttpsProxy = Get-ConfigValue $npm @('config', 'get', 'https-proxy')
  $npmCache = Get-ConfigValue $npm @('config', 'get', 'cache')
  $npmPrefix = Get-ConfigValue $npm @('config', 'get', 'prefix')

  $pnpmRegistry = Get-ConfigValue $pnpm @('config', 'get', 'registry')
  $pnpmStore = Get-ConfigValue $pnpm @('config', 'get', 'store-dir')
  $pnpmCache = Get-ConfigValue $pnpm @('config', 'get', 'cache-dir')

  $gitAutocrlf = Get-ConfigValue $git @('config', '--global', '--get', 'core.autocrlf')
  $gitEol = Get-ConfigValue $git @('config', '--global', '--get', 'core.eol')
  $gitBranch = Get-ConfigValue $git @('config', '--global', '--get', 'init.defaultBranch')
  $credentialHelper = Get-ConfigValue $git @('config', '--global', '--get-all', 'credential.helper')

  $packageManagers = [ordered]@{
    npm = [ordered]@{
      registry = $(if (Test-SafeValue $npmRegistry) { $npmRegistry } else { '' })
      proxy = $(if (Test-SafeValue $npmProxy) { $npmProxy } else { '' })
      httpsProxy = $(if (Test-SafeValue $npmHttpsProxy) { $npmHttpsProxy } else { '' })
      cacheDir = $(if (Test-SafeValue $npmCache) { $npmCache } else { '' })
      prefix = $(if (Test-SafeValue $npmPrefix) { $npmPrefix } else { '' })
    }
    pnpm = [ordered]@{
      registry = $(if (Test-SafeValue $pnpmRegistry) { $pnpmRegistry } else { '' })
      storeDir = $(if (Test-SafeValue $pnpmStore) { $pnpmStore } else { '' })
      cacheDir = $(if (Test-SafeValue $pnpmCache) { $pnpmCache } else { '' })
    }
    git = [ordered]@{
      'core.autocrlf' = $(if (Test-SafeValue $gitAutocrlf) { $gitAutocrlf } else { '' })
      'core.eol' = $(if (Test-SafeValue $gitEol) { $gitEol } else { '' })
      'init.defaultBranch' = $(if (Test-SafeValue $gitBranch) { $gitBranch } else { '' })
      credentialHelperPresent = (-not [string]::IsNullOrWhiteSpace($credentialHelper))
    }
  }

  $runtimeSpecs = @(
    @{ name = 'node'; command = 'node.exe'; required = $true },
    @{ name = 'dsh'; command = 'dsh.cmd'; required = $true },
    @{ name = 'powershell'; command = 'powershell.exe'; required = $true },
    @{ name = 'git'; command = 'git.exe'; required = $false },
    @{ name = 'npm'; command = 'npm.cmd'; required = $false },
    @{ name = 'pnpm'; command = 'pnpm.cmd'; required = $false }
  )
  $runtimes = @()
  foreach ($spec in $runtimeSpecs) {
    $commandPath = Get-CommandPath $spec.command
    if (-not $commandPath -and $spec.name -eq 'node') { $commandPath = Get-CommandPath 'node' }
    if (-not $commandPath -and $spec.name -eq 'dsh') {
      $commandPath = Get-CommandPath 'dsh'
      if (-not $commandPath -and -not [string]::IsNullOrWhiteSpace($DshExecutablePath)) {
        $commandPath = $DshExecutablePath
      }
    }
    if (-not $commandPath -and $spec.name -eq 'powershell') { $commandPath = (Get-Process -Id $PID).Path }
    if (-not $commandPath -and $spec.name -eq 'npm') { $commandPath = Get-CommandPath 'npm' }
    if (-not $commandPath -and $spec.name -eq 'pnpm') { $commandPath = Get-CommandPath 'pnpm' }
    $runtimes += [ordered]@{
      name = $spec.name
      version = (Get-CommandVersion $commandPath $spec.name)
      path = $commandPath
      required = [bool]$spec.required
    }
  }

  $dshHome = [string]$env:DSH_HOME
  if ([string]::IsNullOrWhiteSpace($dshHome)) { $dshHome = '' }

  $result = [ordered]@{
    schema = 'dsh-vault-environment-raw/1'
    platform = 'win32'
    arch = [string]$env:PROCESSOR_ARCHITECTURE
    computerName = [string]$env:COMPUTERNAME
    userName = [string]$env:USERNAME
    dshHome = $dshHome
    powershellVersion = $PSVersionTable.PSVersion.ToString()
    pathEntries = $pathEntries
    userEnvironment = $userEnvironment
    packageManagers = $packageManagers
    runtimes = $runtimes
  }

  $result | ConvertTo-Json -Depth 8 -Compress
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
