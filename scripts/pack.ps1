#Requires -Version 5.1
<#
.SYNOPSIS
  dsh-config-vault packer: packs all local DSH config homes into one zip.
.DESCRIPTION
  Standalone wrapper around pack-cli.mjs. Requires node on PATH.
  Defaults to the two known local homes; override with parameters.
#>
param(
  [string]$ProcessHome = $env:DSH_PROCESS_HOME,
  [string]$UserHome = $env:DSH_HOME,
  [Parameter(Mandatory=$true)][string]$OutputDir,
   [ValidateRange(0,9)][int]$Level = 1,
   [switch]$IncludeEnvironment = $true,
   [string[]]$AdditionalEnvironmentNames = @(),
   [string]$NodeBin = 'node'
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$cli = Join-Path (Split-Path -Parent $scriptDir) 'scripts\pack-cli.mjs'

if (-not (Test-Path -LiteralPath $cli)) { throw "找不到 pack-cli.mjs: $cli" }
if (-not (Test-Path -LiteralPath $OutputDir)) { New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null }
$OutputDir = (Resolve-Path -LiteralPath $OutputDir).Path

$env:DSH_VAULT_OUTPUT_DIR = $OutputDir
$env:DSH_VAULT_LEVEL = "$Level"
$env:DSH_VAULT_INCLUDE_ENVIRONMENT = if ($IncludeEnvironment) { '1' } else { '0' }
$env:DSH_VAULT_ADDITIONAL_ENV_NAMES = ($AdditionalEnvironmentNames -join ',')
if ($ProcessHome -and (Test-Path -LiteralPath $ProcessHome)) { $env:DSH_VAULT_PROCESS_HOME = (Resolve-Path -LiteralPath $ProcessHome).Path }
if ($UserHome -and (Test-Path -LiteralPath $UserHome)) { $env:DSH_VAULT_USER_HOME = (Resolve-Path -LiteralPath $UserHome).Path }

Write-Host "Packing DSH config vault into: $OutputDir"
& $NodeBin $cli
if ($LASTEXITCODE -ne 0) { throw "打包失败，node 退出码 $LASTEXITCODE" }
