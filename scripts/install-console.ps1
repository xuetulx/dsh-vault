#Requires -Version 5.1
<#
.SYNOPSIS
  dsh-config-vault external console installer.
.DESCRIPTION
  Launched by the plugin after the user confirms an install. The window stays
  open, waits for (or closes) the running DSH desktop app, runs scripts/install.ps1
  while DSH is stopped, then restarts DSH.

  Keeping this work outside the DSH process tree is what removes the locked-file
  problem: DSH and its Electron/Chromium children no longer hold the target files
  while install.ps1 copies them.
.PARAMETER Config
  Absolute path to the JSON launch file written by the plugin.
#>
param(
  [Parameter(Mandatory=$true)][string]$Config
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
try { $Host.UI.RawUI.WindowTitle = 'DSH Config Vault Installer' } catch { }

if (-not (Test-Path -LiteralPath $Config -PathType Leaf)) {
  Write-Host "找不到安装配置: $Config" -ForegroundColor Red
  Read-Host '按 Enter 关闭'
  exit 1
}
$cfg = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json

$logPath = [string]$cfg.logPath
if ([string]::IsNullOrWhiteSpace($logPath)) {
  $logDir = [string]$cfg.backupDir
  if ([string]::IsNullOrWhiteSpace($logDir)) { $logDir = [System.IO.Path]::GetTempPath() }
  if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
  $logPath = Join-Path $logDir ('install-console-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
}
$logDir = Split-Path -Parent $logPath
if ($logDir -and -not (Test-Path -LiteralPath $logDir)) {
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

$transcript = $false
try {
  Start-Transcript -Path $logPath -Force | Out-Null
  $transcript = $true
} catch {
  Write-Host "无法写入安装日志（继续）: $($_.Exception.Message)" -ForegroundColor Yellow
}

$exitCode = 1
try {
  Write-Host ''
  Write-Host '==============================================' -ForegroundColor Cyan
  Write-Host ' DSH 配置保险库 - 外部安装' -ForegroundColor Cyan
  Write-Host '==============================================' -ForegroundColor Cyan
  Write-Host ("vault:             {0}" -f $cfg.zipPath)
  Write-Host ("目标 process-home: {0}" -f $cfg.targetProcessHome)
  Write-Host ("目标 user-home:    {0}" -f $cfg.targetUserHome)
  Write-Host ("日志:              {0}" -f $logPath)
  Write-Host ''

  $closeDelay = 5
  if ($null -ne $cfg.closeDelaySeconds) { $closeDelay = [int]$cfg.closeDelaySeconds }

  $controlDsh = $cfg.controlDsh -ne $false
  $processName = [string]$cfg.dshProcessName
  if ($controlDsh -and -not [string]::IsNullOrWhiteSpace($processName)) {
    Write-Host ("DSH 将在 {0} 秒后关闭，请勿关闭本窗口..." -f $closeDelay) -ForegroundColor Yellow
    Start-Sleep -Seconds $closeDelay

    Write-Host ("正在关闭 DSH ({0})..." -f $processName)
    for ($round = 0; $round -lt 3; $round++) {
      $procs = @(Get-Process -Name $processName -ErrorAction SilentlyContinue)
      if ($procs.Count -eq 0) { break }

      if ($round -eq 0) {
        foreach ($proc in $procs) {
          try { [void]$proc.CloseMainWindow() } catch { }
        }
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $deadline -and @(Get-Process -Name $processName -ErrorAction SilentlyContinue).Count -gt 0) {
          Start-Sleep -Milliseconds 500
        }
      }

      $remaining = @(Get-Process -Name $processName -ErrorAction SilentlyContinue)
      if ($remaining.Count -gt 0) {
        Write-Host ("强制结束 {0} 个 DSH 进程..." -f $remaining.Count) -ForegroundColor Yellow
        foreach ($proc in $remaining) {
          try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
        }
        Start-Sleep -Seconds 3
      }
    }

    if (@(Get-Process -Name $processName -ErrorAction SilentlyContinue).Count -gt 0) {
      throw "无法关闭 DSH 进程 ($processName)，安装未开始。"
    }
    Start-Sleep -Seconds 2
    Write-Host 'DSH 已退出。' -ForegroundColor Green
  } else {
    Write-Host '未配置自动关闭 DSH（controlDsh=false），直接安装。' -ForegroundColor Yellow
  }

  $installScript = [string]$cfg.installScript
  $nodeExe = [string]$cfg.nodeExe
  $nodeScript = [string]$cfg.nodeScript
  $resultPath = [string]$cfg.resultPath
  if ([string]::IsNullOrWhiteSpace($resultPath)) {
    $resultPath = Join-Path ([string]$cfg.backupDir) ('install-result-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
  }

  Write-Host ''
  Write-Host '开始安装（DSH 已停止）...' -ForegroundColor Cyan
  $startedAt = Get-Date
  $resultVerified = $false

  if (-not [string]::IsNullOrWhiteSpace($nodeExe) -and (Test-Path -LiteralPath $nodeExe -PathType Leaf) -and (Test-Path -LiteralPath $nodeScript -PathType Leaf)) {
    # Node core supports the long paths in DSH's profiles/node_modules; the
    # PowerShell installer's ZipFile extraction does not (MAX_PATH 260).
    Write-Host '使用 Node 安装核心（支持长路径）...' -ForegroundColor Cyan
    $nodeOut = Join-Path ([string]$cfg.backupDir) ('install-node-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
    $nodeErr = Join-Path ([string]$cfg.backupDir) ('install-node-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.err.log')
    $keepValue = if ($cfg.keepExtras -eq $false) { 'false' } else { 'true' }
    $onDiffValue = [string]$cfg.onDiff
    if ([string]::IsNullOrWhiteSpace($onDiffValue)) { $onDiffValue = 'overwrite' }
    $argString = @(
      ('"{0}"' -f $nodeScript),
      '--zip', ('"{0}"' -f [string]$cfg.zipPath),
      '--targetProcessHome', ('"{0}"' -f [string]$cfg.targetProcessHome),
      '--targetUserHome', ('"{0}"' -f [string]$cfg.targetUserHome),
      '--backupRoot', ('"{0}"' -f [string]$cfg.backupDir),
      '--resultFile', ('"{0}"' -f $resultPath),
      '--keepExtras', $keepValue,
      '--onDiff', $onDiffValue
    ) -join ' '
    foreach ($environmentAction in @($cfg.environmentActions)) {
      if (-not [string]::IsNullOrWhiteSpace([string]$environmentAction)) {
        $argString += ' --environmentAction ' + ('"{0}"' -f ([string]$environmentAction).Replace('"', '\"'))
      }
    }

    $oldElectron = $env:ELECTRON_RUN_AS_NODE
    $env:ELECTRON_RUN_AS_NODE = '1'
    try {
      # ProcessStartInfo waits reliably for a GUI-subsystem executable (the
      # DSH Electron exe) and gives a real ExitCode; Start-Process -PassThru
      # leaves ExitCode empty for this target.
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = $nodeExe
      $psi.Arguments = $argString
      $psi.UseShellExecute = $false
      $psi.CreateNoWindow = $true
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
      $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
      $psi.WorkingDirectory = Split-Path -Parent $nodeExe
      $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
      foreach ($envName in @('dshHome', 'dshProfile', 'dshProfileDir', 'dshInstallDir')) {
        $envValue = [string]$cfg.$envName
        if (-not [string]::IsNullOrWhiteSpace($envValue)) {
          $targetName = 'DSH_' + ($envName.Substring(3) -creplace '([a-z])([A-Z])', '$1_$2').ToUpperInvariant()
          $psi.EnvironmentVariables[$targetName] = $envValue
        }
      }
      $proc = [System.Diagnostics.Process]::Start($psi)
      if ($null -eq $proc) { throw '无法启动 Node 安装核心' }
      $stderrTask = $proc.StandardError.ReadToEndAsync()
      $stdout = $proc.StandardOutput.ReadToEnd()
      $proc.WaitForExit()
      $stderr = $stderrTask.Result
      $code = $proc.ExitCode
    } finally {
      if ($null -eq $oldElectron) {
        Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
      } else {
        $env:ELECTRON_RUN_AS_NODE = $oldElectron
      }
    }

    if ($stdout) { Set-Content -LiteralPath $nodeOut -Value $stdout -Encoding UTF8 }
    if ($stderr) { Set-Content -LiteralPath $nodeErr -Value $stderr -Encoding UTF8 }

    if (Test-Path -LiteralPath $resultPath -PathType Leaf) {
      try {
        $result = Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json
        Write-Host ("applied={0} errors={1} backupSkipped={2} skippedLocked={3}" -f `
          $result.applied, @($result.errors).Count, @($result.backupSkipped).Count, @($result.skippedLocked).Count)
        if ($result.reportPath) { Write-Host ("安装报告: {0}" -f $result.reportPath) }
        if ($result.ok -eq $true) {
          $resultVerified = $true
        } else {
          if ($result.error) { Write-Warning $result.error }
          Write-Warning '安装核心未返回成功结果，DSH 不会自动重启。'
          $code = 1
        }
      } catch {
        Write-Warning ("无法读取安装结果: {0}" -f $_.Exception.Message)
        $code = 1
      }
    } elseif ($code -eq 0) {
      Write-Warning '安装核心未生成结果文件，无法确认成功；DSH 不会自动重启。'
      $code = 1
    }
    if ($code -ne 0 -and (Test-Path -LiteralPath $nodeErr -PathType Leaf)) {
      $tail = Get-Content -LiteralPath $nodeErr -Tail 30 -Encoding UTF8
      if ($tail) { Write-Warning 'Node 安装器错误输出：'; $tail | ForEach-Object { Write-Host $_ } }
    }
    Write-Host ("Node 日志: {0}" -f $nodeOut)
  } else {
    Write-Host '未找到 Node 安装核心，回退 PowerShell 安装器（长路径可能失败）...' -ForegroundColor Yellow
    if (-not (Test-Path -LiteralPath $installScript -PathType Leaf)) {
      throw "找不到安装脚本: $installScript"
    }
    $installArgs = @(
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', $installScript,
      '-Zip', [string]$cfg.zipPath,
      '-TargetProcessHome', [string]$cfg.targetProcessHome,
      '-TargetUserHome', [string]$cfg.targetUserHome,
      '-Confirm',
      '-BackupDir', [string]$cfg.backupDir
    )
    if ($cfg.keepExtras -eq $false) { $installArgs += '-DeleteExtras' } else { $installArgs += '-KeepExtras' }
    foreach ($action in @($cfg.environmentActions)) { $installArgs += @('-EnvironmentAction', [string]$action) }
    & powershell.exe @installArgs
    $code = $LASTEXITCODE
    if ($code -eq 0) { $resultVerified = $true }
  }
  Write-Host ''

  $installSucceeded = ($code -eq 0 -and $resultVerified)
  if (-not $installSucceeded) {
    Write-Warning ("安装器返回 {0}；请查看上方输出和报告。" -f $code)
  } else {
    Write-Host '安装完成。' -ForegroundColor Green
  }

  $reports = @(
    Get-ChildItem -LiteralPath ([string]$cfg.backupDir) -Filter 'restore-report-*.json' -ErrorAction SilentlyContinue |
      Where-Object { $_.LastWriteTime -ge $startedAt.AddSeconds(-5) }
  )
  if ($reports.Count -gt 0) {
    $latest = $reports | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    Write-Host ("安装报告: {0}" -f $latest.FullName)
  }
  if (-not $installSucceeded) {
    throw '安装失败或结果未确认；DSH 不会自动重启。'
  }
  if ($reports.Count -eq 0) {
    throw '安装器报告成功但未生成 restore-report；DSH 不会自动重启。'
  }

  if ($cfg.restart -ne $false -and -not [string]::IsNullOrWhiteSpace([string]$cfg.dshExe)) {
    $dshExe = [string]$cfg.dshExe
    if (Test-Path -LiteralPath $dshExe -PathType Leaf) {
      # The adapter writes user-scope registry values. Refresh this launcher's
      # environment so the restarted DSH process inherits the new values.
      foreach ($name in [Environment]::GetEnvironmentVariables('User').Keys) {
        try { [Environment]::SetEnvironmentVariable([string]$name, [Environment]::GetEnvironmentVariable([string]$name, 'User'), 'Process') } catch { }
      }
      $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
      if (-not [string]::IsNullOrWhiteSpace($userPath)) {
        $env:Path = if ([string]::IsNullOrWhiteSpace($machinePath)) { $userPath } else { $machinePath + ';' + $userPath }
      }
      if (-not [string]::IsNullOrWhiteSpace([string]$cfg.dshHome)) { $env:DSH_HOME = [string]$cfg.dshHome }
      if (-not [string]::IsNullOrWhiteSpace([string]$cfg.dshProfile)) { $env:DSH_PROFILE = [string]$cfg.dshProfile }
      Write-Host '正在重新启动 DSH...' -ForegroundColor Cyan
      Start-Process -FilePath $dshExe -WorkingDirectory (Split-Path -Parent $dshExe)
      Start-Sleep -Seconds 3
      Write-Host 'DSH 已重新启动。' -ForegroundColor Green
    } else {
      Write-Warning "找不到 DSH 可执行文件，请手动启动: $dshExe"
    }
  } else {
    Write-Host '未配置自动重启；请手动启动 DSH。' -ForegroundColor Yellow
  }

  $exitCode = if ($code -eq 0) { 0 } else { 1 }
  Write-Host ''
  Write-Host ("完成。日志: {0}" -f $logPath) -ForegroundColor Green

  $endDelay = 5
  if ($null -ne $cfg.exitDelaySeconds) { $endDelay = [int]$cfg.exitDelaySeconds }
  Start-Sleep -Seconds $endDelay
} catch {
  Write-Host ''
  Write-Host ("安装失败: {0}" -f $_.Exception.Message) -ForegroundColor Red
  Write-Host ("日志: {0}" -f $logPath) -ForegroundColor Yellow
  $exitCode = 1
  if ($cfg.pauseOnError -ne $false) {
    Write-Host ''
    Read-Host '按 Enter 关闭窗口（DSH 未自动重启，可手动启动）'
  }
} finally {
  if ($transcript) { try { Stop-Transcript | Out-Null } catch { } }
}

exit $exitCode
