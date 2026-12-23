# DSH Vault Environment Sync Implementation Plan

> **For agentic workers:** Required skill: use `superpowers:executing-plans` to implement this plan task-by-task.

**Goal:** Add opt-in, Windows-only migration of non-sensitive user environment, tool configuration, PATH, and selected path references while preserving the current vault workflow and backward compatibility.

**Architecture:** Collect a validated environment manifest at pack time, preview a deterministic action plan at install time, and apply only explicitly selected actions through a PowerShell adapter that writes user-scope configuration and records rollback data. The environment manifest is an optional ZIP member; old vaults continue to work unchanged.

**Target version:** `1.4.0`

**Design source:** `docs/superpowers/specs/2026-12-16-environment-sync-design.md`

---

## Scope and invariants

1. **Windows-only.** Non-Windows collection returns no environment manifest; pack and install remain usable.
2. **User scope only.** HKCU, user PATH, user npm/pnpm/git config. Never HKLM, UAC, services, machine PATH, or login scripts.
3. **No secrets.** Never collect or apply credentials, tokens, API keys, proxy URLs with credentials, private keys, browser data, SSH agent material, or session state.
4. **Explicit selection.** Environment writes occur only when `environmentActions` is explicitly provided and contains valid action IDs. Omitting it preserves old behavior and performs no environment writes.
5. **Preview binding.** An environment plan has a `stateHash`. Apply re-reads current state and refuses stale plans.
6. **Rollback before write.** The adapter creates a rollback record before the first environment mutation. File rewrites use per-file backups.
7. **No hidden installs.** Missing Node, DSH, Git, npm, pnpm, or PowerShell are reported as conflicts; the plugin never installs software or elevates.
8. **Backward compatibility.** Vault schema stays `dsh-config-vault/1`; environment is an optional `environment/` subtree.

### Files to create

- `lib/powershell.js`
- `lib/environment-collect.js`
- `lib/environment-plan.js`
- `lib/environment-apply.js`
- `scripts/collect-environment.ps1`
- `scripts/adapt-environment.ps1`
- `tests/environment-collect.test.mjs`
- `tests/environment-plan.test.mjs`
- `tests/environment-apply.test.mjs`
- `tests/environment-powershell.test.mjs`
- `tests/environment-integration.test.mjs`

### Files to modify

- `lib/exclude.js`
- `lib/pack.js`
- `lib/install.js`
- `lib/routes.js`
- `lib/tools.js`
- `lib/settings.js`
- `client.js`
- `scripts/install-external-cli.mjs`
- `scripts/install-cli.mjs`
- `scripts/install.ps1`
- `scripts/_test_vault.mjs`
- `README.md`
- `VERSION_LOG.md`
- `package.json`
- `package-lock.json`

### Existing files to read before editing

Read each target file and its direct tests before changing it. In particular, preserve the public signatures of `packVault`, `previewInstall`, `applyInstall`, `createTools`, and `createRoutes`.

---

## Task 1: Harden shared exclusions and update regression expectations

**Files:**
- Modify: `lib/exclude.js`
- Modify: `scripts/_test_vault.mjs`

**Step 1: Add a source-code guard to `isExcluded`.**

Use the existing `SOURCE_EXTENSIONS` guard so a source file named like a credential is not removed merely because of its filename. Add state directories and files, but do not exclude `sessions` when it is part of `node_modules` or another dependency tree.

```js
const EXCLUDED_STATE_DIRS = new Set([
  'sessions',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  'network',
  'local storage',
  'session storage',
])

const EXCLUDED_STATE_FILES = new Set([
  'cookies',
  'cookies-journal',
  'login data',
  'web data',
])

const inDependencyTree = segments =>
  segments.some((part) => part.toLowerCase() === 'node_modules')

export function isExcluded(relPath) {
  const segments = relPath.split(/[\\/]/).filter(Boolean)
  const normalized = segments.map((part) => part.toLowerCase())

  if (isCredentialName(normalized)) return true
  if (normalized.some((part) => EXCLUDED_DIR_SEGMENTS.has(part))) return true

  if (!inDependencyTree(normalized)) {
    for (let i = 0; i < normalized.length; i += 1) {
      if (EXCLUDED_STATE_DIRS.has(normalized[i])) return true
      if (i === normalized.length - 1 && EXCLUDED_STATE_FILES.has(normalized[i])) return true
    }
  }

  return false
}
```

Keep `isCredentialName` authoritative for credential filenames. `SOURCE_EXTENSIONS` must continue to prevent false positives for source code.

**Step 2: Change the vault regression test.**

In `scripts/_test_vault.mjs`, change the session assertion to require exclusion and reduce the expected manifest `fileCount` from `5` to `4` for that fixture.

```js
assert.equal(fs.existsSync(path.join(outDir, 'sessions', 's1.jsonl')), false)
assert.equal(manifest.fileCount, 4)
```

Also assert that a dependency directory containing a nested `sessions` source folder is still packed.

**Step 3: Run focused tests.**

```bash
node scripts/_test_vault.mjs
node --test tests/*.test.mjs
```

Expected: existing vault tests pass with the new exclusion contract.

---

## Task 2: Add a safe PowerShell JSON runner

**File:** Create `lib/powershell.js`

**Step 1: Implement process execution with an argument array.**

```js
import { spawn } from 'node:child_process'

const DEFAULT_LIMIT = 4 * 1024 * 1024

export function runPowerShellJson(scriptPath, args = [], options = {}) {
  const {
    timeoutMs = 30_000,
    maxBytes = DEFAULT_LIMIT,
    shell = 'powershell.exe',
  } = options

  return new Promise((resolve, reject) => {
    const child = spawn(shell, [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      ...args,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error(`PowerShell timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      if (Buffer.byteLength(stdout, 'utf8') > maxBytes) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.kill()
        reject(new Error(`PowerShell output exceeded ${maxBytes} bytes`))
      }
    })

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const text = stdout.trim()
      if (code !== 0) {
        reject(new Error(`PowerShell exited with ${code}: ${stderr.trim() || text}`))
        return
      }
      if (!text) {
        reject(new Error('PowerShell returned no JSON output'))
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(new Error(`PowerShell returned invalid JSON: ${error.message}`))
      }
    })
  })
}
```

**Step 2: Add unit tests.**

- Returns parsed JSON from stdout.
- Preserves arguments containing spaces as one argument.
- Rejects non-zero exits with stderr.
- Rejects invalid JSON.
- Rejects timeout.
- Rejects oversized stdout.

---

## Task 3: Implement environment collection and sanitization

**Files:**
- Create: `scripts/collect-environment.ps1`
- Create: `lib/environment-collect.js`
- Create: `tests/environment-collect.test.mjs`

**Step 1: Define the raw collector output contract.**

The PowerShell script emits `dsh-vault-environment-raw/1`:

```json
{
  "schema": "dsh-vault-environment-raw/1",
  "platform": "win32",
  "arch": "x64",
  "computerName": "DESKTOP",
  "userName": "example",
  "dshHome": "D:\\DSH",
  "powershellVersion": "7.4",
  "pathEntries": ["D:\\Tools\\node", "%USERPROFILE%\\.local\\bin"],
  "userEnvironment": [{ "name": "HTTP_PROXY", "value": "http://proxy:8080" }],
  "packageManagers": {
    "npm": { "registry": "https://registry.npmjs.org/", "proxy": "", "httpsProxy": "", "storeDir": "", "cacheDir": "" },
    "pnpm": { "registry": "", "storeDir": "", "cacheDir": "" },
    "git": { "core.autocrlf": "true", "core.eol": "lf", "init.defaultBranch": "main", "credentialHelperPresent": false }
  },
  "runtimes": [
    { "name": "node", "version": "v22.19.0", "path": "C:\\Program Files\\nodejs\\node.exe", "required": true },
    { "name": "dsh", "version": "0.3.0-rc.2", "path": "D:\\DSH\\dsh.cmd", "required": true },
    { "name": "powershell", "version": "7.4", "path": "C:\\Program Files\\PowerShell\\7\\pwsh.exe", "required": true },
    { "name": "git", "version": "2.47.0", "path": "C:\\Program Files\\Git\\cmd\\git.exe", "required": false },
    { "name": "npm", "version": "10.9.0", "path": "C:\\Program Files\\nodejs\\npm.cmd", "required": false },
    { "name": "pnpm", "version": "10.0.0", "path": "C:\\Users\\example\\AppData\\Roaming\\npm\\pnpm.cmd", "required": false }
  ]
}
```

**Step 2: Implement the PowerShell collector.**

Use `[Environment]::GetEnvironmentVariables('User')` and `[Environment]::GetEnvironmentVariable('Path','User')`. Use `Get-Command` for runtimes. Run package manager config reads with argument arrays, never string concatenation.

Key safety rules:

```powershell
$sensitiveName = '(?i)(SECRET|TOKEN|PASSWORD|PASSWD|PASS|APIKEY|API_KEY|ACCESSKEY|ACCESS_KEY|PRIVATEKEY|PRIVATE_KEY|CREDENTIAL|CONNECTIONSTRING|COOKIE|SESSION|AUTH)'
$sensitiveValue = '(?i)(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|https?://[^/\s:@]+:[^/\s@]+@)'

function Test-SafeName([string]$Name) {
  return ($Name -match '^[A-Za-z_][A-Za-z0-9_]*$') -and ($Name -notmatch $sensitiveName)
}

function Test-SafeValue([string]$Value) {
  return [string]::IsNullOrWhiteSpace($Value) -or (
    ($Value -notmatch $sensitiveValue) -and
    ($Value -notmatch '(?i)([?&](token|key|secret|password|sig|signature|credential)=)')
  )
}
```

The script must:

1. Reject any sensitive environment name before adding it to raw output.
2. Redact credential helper values; emit only `credentialHelperPresent`.
3. Return `ConvertTo-Json -Depth 8 -Compress` on stdout.
4. Exit non-zero on collection failure.

**Step 3: Implement Node sanitization and validation.**

```js
export const ENVIRONMENT_SCHEMA = 'dsh-vault-environment/1'
export const ENVIRONMENT_NAME_ALLOWLIST = Object.freeze([
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'npm_config_registry', 'npm_config_cache', 'npm_config_prefix',
  'PNPM_HOME', 'PNPM_STORE_DIR', 'COREPACK_HOME',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM',
])

const SENSITIVE_NAME_RE = /(SECRET|TOKEN|PASSWORD|PASSWD|PASS|APIKEY|API_KEY|ACCESSKEY|ACCESS_KEY|PRIVATEKEY|PRIVATE_KEY|CREDENTIAL|CONNECTIONSTRING|COOKIE|SESSION|AUTH)/i
const SENSITIVE_VALUE_RE = /(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|https?:\/\/[^/\s:@]+:[^/\s@]+@)/i

export function isSensitiveEnvironmentName(name) {
  return SENSITIVE_NAME_RE.test(String(name || ''))
}

export function isSensitiveEnvironmentValue(value) {
  const text = String(value || '')
  return SENSITIVE_VALUE_RE.test(text) || /[?&](token|key|secret|password|sig|signature|credential)=/i.test(text)
}
```

Implement:

- `sanitizeEnvironmentManifest(raw, { now = new Date(), additionalNames = [] } = {})`
- `validateEnvironmentManifest(value)`
- `collectEnvironment({ scriptPath, run = runPowerShellJson, now, additionalNames = [] })`

`sanitizeEnvironmentManifest` must:

- Verify `raw.schema === 'dsh-vault-environment-raw/1'`.
- Filter user environment by allowlist plus validated `additionalNames`.
- Drop sensitive names/values and count exclusions.
- Expand `%USERPROFILE%`-style source paths for comparison while retaining display values.
- Filter package manager keys to the documented safe subset.
- Filter Git keys to `core.autocrlf`, `core.eol`, `init.defaultBranch`, and `credentialHelperPresent`.
- Mark `node`, `dsh`, and `powershell` as required runtimes.
- Include a `pathMappings` entry for `dshHome` with an empty target, resolved on the target machine.
- Return schema `dsh-vault-environment/1` with `manifestHash` computed over canonical JSON.

`validateEnvironmentManifest` rejects unknown schemas, non-array action inputs, unsafe environment names, sensitive values, and path mappings outside `dshHome`.

**Step 4: Tests.**

Use a fake raw manifest and assert:

- Secret-like values and names are removed.
- Proxy URLs with credentials are removed.
- Allowed proxy and registry values survive.
- Git credential helper becomes boolean presence only.
- Node/DSH/PowerShell are required.
- Invalid schema and unsafe names throw.
- `manifestHash` is stable for identical canonical content.

---

## Task 4: Implement environment planning and stale-plan validation

**Files:**
- Create: `lib/environment-plan.js`
- Create: `tests/environment-plan.test.mjs`

**Step 1: Define plan shape.**

```js
{
  schema: 'dsh-vault-environment-plan/1',
  manifestHash: 'sha256:...',
  stateHash: 'sha256:...',
  actions: [
    {
      id: 'env:HTTP_PROXY',
      kind: 'environment-variable',
      key: 'HTTP_PROXY',
      action: 'add',
      sourceValue: 'http://proxy:8080',
      targetValue: null,
      selectable: true,
      selectedByDefault: true,
      risk: 'info'
    }
  ],
  summary: { total: 3, selectedByDefault: 1, conflicts: 1, unchanged: 1 }
}
```

Allowed action IDs:

- `env:<UPPER_SNAKE_NAME>`
- `path:user`
- `config:npm:<key>`
- `config:pnpm:<key>`
- `config:git:<key>`
- `runtime:<name>`
- `rewrite:<sha256-prefix>`

**Step 2: Implement the planner.**

```js
export function buildEnvironmentPlan({ manifest, current, targetHomes }) {
  if (!manifest) return null
  if (!current) {
    return {
      schema: 'dsh-vault-environment-plan/1',
      manifestHash: manifest.manifestHash,
      stateHash: null,
      available: false,
      actions: [],
      summary: { total: 0, selectedByDefault: 0, conflicts: 0, unchanged: 0 },
      warning: '当前机器环境读取失败；文件预览仍可用，但环境变更不可用。',
    }
  }

  const actions = []
  // environment variables
  // merged User PATH
  // npm/pnpm/git config
  // runtime availability
  // path rewrite candidates under targetHomes
  return {
    schema: 'dsh-vault-environment-plan/1',
    manifestHash: manifest.manifestHash,
    stateHash: computeEnvironmentStateHash(current, targetHomes, rewriteCandidates),
    available: true,
    actions,
    summary: summarizeActions(actions),
  }
}
```

Planner rules:

- Environment variable absent on target -> `add`, selected by default.
- Same value -> `unchanged`, not selectable.
- Different safe value -> `conflict`, selectable, not selected by default.
- Sensitive source or target value -> `skip-sensitive`, not selectable.
- PATH -> one `path:user` action containing only missing entries. Preserve target order and all existing entries. Compare case-insensitively on Windows. Non-existent source paths -> `missing-path` entries inside the action summary and are not added.
- npm/pnpm/Git config -> `add`, `unchanged`, or `conflict` using the same rules.
- Missing required runtime -> `missing-runtime`, selectable false.
- Runtime version mismatch -> `conflict`, selectable false; no install action exists.
- Path rewrite -> only files under `targetHomes`, with allowlisted extensions and no excluded segments. Each action stores target file, source path, replacement path, and occurrence count.

**Step 3: Implement deterministic state hashing.**

Canonicalize:

- User environment entries relevant to the manifest.
- User PATH.
- Safe npm/pnpm/Git config values.
- Runtime name/version/path.
- Target home roots.
- SHA-256 of each path-rewrite candidate file.

```js
import { createHash } from 'node:crypto'

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]),
    )
  }
  return value
}

export function hashCanonical(value) {
  return createHash('sha256').update(JSON.stringify(canonicalJson(value))).digest('hex')
}
```

**Step 4: Implement selection validation.**

```js
export function validateEnvironmentSelection({ plan, selectedIds, current, targetHomes }) {
  if (!plan) return []
  if (!Array.isArray(selectedIds)) return []
  const ids = [...new Set(selectedIds)]
  const byId = new Map(plan.actions.map((action) => [action.id, action]))
  const selected = []

  for (const id of ids) {
    const action = byId.get(id)
    if (!action) throw new Error(`未知环境变更：${id}`)
    if (!action.selectable) throw new Error(`环境变更不可执行：${id}`)
    if (!['add', 'update', 'conflict', 'path', 'path-rewrite'].includes(action.action)) {
      throw new Error(`环境变更状态不可执行：${id}`)
    }
    selected.push(action)
  }

  if (selected.length > 0) {
    const fresh = buildEnvironmentPlan({
      manifest: current.sourceManifest,
      current: current.current,
      targetHomes,
    })
    if (!fresh.available || fresh.stateHash !== plan.stateHash) {
      throw new Error('环境状态已变化，请重新预览')
    }
  }

  return selected
}
```

**Step 5: Tests.**

- Adds missing variables.
- Leaves unchanged variables unselected.
- Marks differences as conflicts.
- Merges PATH without duplicates or lost entries.
- Skips missing paths.
- Detects missing required runtimes.
- Creates rewrites only under target homes.
- Ignores excluded files and `node_modules`.
- Rejects unknown IDs and non-selectable IDs.
- Rejects a stale plan after PATH or config changes.

---

## Task 5: Implement the PowerShell environment adapter

**Files:**
- Create: `scripts/adapt-environment.ps1`
- Create: `tests/environment-powershell.test.mjs`

**Step 1: Define request and result contracts.**

Request:

```json
{
  "schema": "dsh-vault-environment-apply/1",
  "planHash": "sha256:...",
  "allowedRoots": ["D:\\DSH", "D:\\Users\\example\\.dsh"],
  "actions": [
    {
      "id": "env:HTTP_PROXY",
      "kind": "environment-variable",
      "key": "HTTP_PROXY",
      "value": "http://proxy:8080",
      "expected": null
    },
    {
      "id": "path:user",
      "kind": "path",
      "entriesToAdd": ["D:\\Tools\\node"]
    },
    {
      "id": "config:npm:registry",
      "kind": "package-config",
      "manager": "npm",
      "key": "registry",
      "value": "https://registry.npmjs.org/",
      "expected": null
    },
    {
      "id": "rewrite:abc123",
      "kind": "path-rewrite",
      "targetFile": "D:\\DSH\\config.yml",
      "sourcePath": "E:\\DSH",
      "targetPath": "D:\\DSH"
    }
  ]
}
```

Result:

```json
{
  "schema": "dsh-vault-environment-result/1",
  "ok": true,
  "applied": ["env:HTTP_PROXY", "path:user"],
  "rolledBack": false,
  "rollbackFile": "D:\\Backup\\rollback\\environment-rollback.json"
}
```

**Step 2: Implement safe request validation.**

Reject unsafe environment names/values, package managers other than `npm`/`pnpm`/`git`, Git credential keys, package config keys outside the allowlist, and path rewrites outside `allowedRoots`.

**Step 3: Implement rollback capture before mutation.**

```powershell
$rollback = [ordered]@{
  schema = 'dsh-vault-environment-rollback/1'
  createdAt = (Get-Date).ToUniversalTime().ToString('o')
  items = @()
}

function Add-RollbackItem($Item) {
  $script:rollback.items += $Item
}
```

For each action, capture the current user value and whether it existed. For rewrites, copy the original file into the rollback directory and record the backup path.

Write the rollback JSON atomically before the first write.

**Step 4: Implement user-scope mutations.**

```powershell
[Environment]::SetEnvironmentVariable($Name, $Value, 'User')
[Environment]::SetEnvironmentVariable('Path', ($entries -join ';'), 'User')
```

Package config commands must use argument arrays:

```powershell
& $npmCmd @('config', 'set', $Key, $Value, '--location=user')
& $pnpmCmd @('config', 'set', $Key, $Value, '--location=user')
& $gitCmd @('config', '--global', $Key, $Value)
```

**Step 5: Implement path rewrites.**

- Verify the target is inside an allowed root.
- Read as UTF-8, preserve BOM state where practical.
- Replace only literal source-path text.
- Write atomically via temporary file plus `Move-Item -Force`.
- Record the original file backup in rollback data.

**Step 6: Implement `-WhatIf` and rollback mode.**

- `-WhatIf` prints the would-apply actions and performs no target or rollback writes.
- `-RollbackFile` restores captured values and file backups.
- On first mutation failure, stop, mark the result failed, and return the rollback path.

**Step 7: Tests against an isolated HOME.**

Run the adapter with temporary `HOME`, `USERPROFILE`, `npm_config_userconfig`, and Git config environment overrides. Assert:

- HKCU user variables are set, not machine variables.
- PATH entries are appended without duplicates.
- npm/pnpm/Git user config is changed.
- Secrets and HKLM actions are rejected.
- Rewrites occur only under allowed roots.
- Rollback restores original values and file content.
- `-WhatIf` does not change files or registry values.

---

## Task 6: Add the Node environment apply orchestrator

**Files:**
- Create: `lib/environment-apply.js`
- Create: `tests/environment-apply.test.mjs`

**Step 1: Implement request generation and adapter invocation.**

```js
import fs from 'node:fs'
import path from 'node:path'
import { runPowerShellJson } from './powershell.js'
import { validateEnvironmentSelection } from './environment-plan.js'

function toAdapterAction(action) {
  if (action.kind === 'environment-variable') {
    return {
      id: action.id,
      kind: 'environment-variable',
      key: action.key,
      value: action.sourceValue,
      expected: action.targetValue,
    }
  }
  if (action.kind === 'path') {
    return { id: action.id, kind: 'path', entriesToAdd: action.entriesToAdd }
  }
  if (action.kind === 'package-config' || action.kind === 'git-config') {
    return {
      id: action.id,
      kind: 'package-config',
      manager: action.manager,
      key: action.key,
      value: action.sourceValue,
      expected: action.targetValue,
    }
  }
  if (action.kind === 'path-rewrite') {
    return {
      id: action.id,
      kind: 'path-rewrite',
      targetFile: action.targetFile,
      sourcePath: action.sourcePath,
      targetPath: action.targetPath,
    }
  }
  throw new Error(`不支持的环境变更：${action.id}`)
}

export async function applyEnvironmentPlan({
  plan,
  selectedActionIds,
  current,
  targetHomes,
  confirm,
  backupRoot,
  scriptPath,
  run = runPowerShellJson,
}) {
  if (confirm !== true) throw new Error('环境变更需要 confirm:true')
  const selected = validateEnvironmentSelection({
    plan,
    selectedIds: selectedActionIds,
    current,
    targetHomes,
  })
  if (selected.length === 0) return { ok: true, applied: [], skipped: true }

  fs.mkdirSync(backupRoot, { recursive: true })
  const requestPath = path.join(backupRoot, 'environment-request.json')
  const resultPath = path.join(backupRoot, 'environment-result.json')
  const rollbackPath = path.join(backupRoot, 'environment-rollback.json')

  const request = {
    schema: 'dsh-vault-environment-apply/1',
    planHash: plan.stateHash,
    allowedRoots: Object.values(targetHomes).filter(Boolean),
    actions: selected.map(toAdapterAction),
  }
  fs.writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, 'utf8')

  const result = await run(scriptPath, [
    '-RequestFile', requestPath,
    '-ResultFile', resultPath,
    '-RollbackFile', rollbackPath,
    '-Confirm',
  ])
  return { ...result, requestPath, resultPath, rollbackPath }
}
```

**Step 2: Add rollback support.**

```js
export async function rollbackEnvironment({ rollbackFile, confirm, scriptPath, run = runPowerShellJson }) {
  if (confirm !== true) throw new Error('环境回滚需要 confirm:true')
  return run(scriptPath, ['-RollbackFile', rollbackFile, '-Confirm'])
}
```

**Step 3: Tests with a fake runner.**

- No selected actions -> no runner call and no request file.
- Missing confirmation -> throws.
- Unknown action -> throws before writing.
- Stale plan -> throws before writing.
- Correct adapter arguments are passed.
- Adapter failure propagates with rollback path.
- Sensitive values never appear in request JSON.

---

## Task 7: Integrate collection into packing

**Files:**
- Modify: `lib/pack.js`
- Modify: `scripts/pack-cli.mjs`
- Modify: `scripts/pack.ps1`

**Step 1: Extend `packVault` options.**

```js
export async function packVault(opts = {}) {
  const {
    // existing options...
    includeEnvironment = true,
    additionalEnvironmentNames = [],
    environmentScriptPath = path.join(__dirname, '..', 'scripts', 'collect-environment.ps1'),
    collectEnvironmentFn = collectEnvironment,
  } = opts
```

**Step 2: Collect on Windows before ZIP creation.**

```js
let environmentManifest = null
if (includeEnvironment && process.platform === 'win32') {
  environmentManifest = await collectEnvironmentFn({
    scriptPath: environmentScriptPath,
    additionalNames: additionalEnvironmentNames,
  })
}
```

Collection failure must fail the pack and preserve the existing error style.

**Step 3: Add optional ZIP members.**

```js
if (environmentManifest) {
  manifest.environment = {
    schema: environmentManifest.schema,
    manifestHash: environmentManifest.manifestHash,
    collectedAt: environmentManifest.collectedAt,
  }
  zip.addBuffer(Buffer.from(`${JSON.stringify(environmentManifest, null, 2)}\n`, 'utf8'), 'environment/manifest.json')
  zip.addFile(path.join(__dirname, '..', 'scripts', 'adapt-environment.ps1'), 'environment/adapt-environment.ps1')
  zip.addBuffer(Buffer.from(environmentReadme(), 'utf8'), 'environment/README.md')
}
```

**Step 4: Update manifest notes.**

Replace the sessions-retained note with:

```js
'Session, browser, credential, and keychain state is excluded by default.'
```

When environment is omitted, add a note that no environment manifest was included.

**Step 5: Tests.**

- Windows fake collector includes `environment/` members and manifest metadata.
- `includeEnvironment:false` omits the subtree.
- Non-Windows skips collection without failing.
- Collector failure rejects pack.
- Existing file counts remain correct after sessions exclusion.

---

## Task 8: Integrate environment planning into install preview/apply

**Files:**
- Modify: `lib/install.js`
- Modify: `scripts/_test_vault.mjs`

**Step 1: Extend `previewInstall` options.**

```js
export function previewInstall(opts = {}) {
  const {
    // existing options...
    currentEnvironment = null,
  } = opts
```

**Step 2: Read optional environment manifest.**

After manifest validation:

```js
let environmentManifest = null
if (zip.hasFile('environment/manifest.json')) {
  environmentManifest = validateEnvironmentManifest(
    JSON.parse(zip.readFile('environment/manifest.json').toString('utf8')),
  )
}
const environmentPlan = buildEnvironmentPlan({
  manifest: environmentManifest,
  current: currentEnvironment?.current || null,
  targetHomes,
})
```

Store `environmentManifest`, `environmentPlan`, and `environmentScriptPath` on the preview object.

**Step 3: Validate selected environment actions before file writes.**

At the start of `applyInstall`:

```js
const environmentActions = validateEnvironmentSelection({
  plan: plan.environmentPlan,
  selectedIds: opts.environmentActions,
  current: opts.currentEnvironment,
  targetHomes: plan.targetHomes,
})
```

If `environmentActions.length > 0` and no fresh current environment was supplied, throw before any file backup.

**Step 4: Apply environment after file installation.**

After file actions and report creation:

```js
let environmentResult = null
if (environmentActions.length > 0) {
  environmentResult = await applyEnvironmentPlan({
    plan: plan.environmentPlan,
    selectedActionIds: opts.environmentActions,
    current: opts.currentEnvironment,
    targetHomes: plan.targetHomes,
    confirm: opts.confirm,
    backupRoot: path.join(backupRoot, 'environment'),
    scriptPath: plan.environmentScriptPath,
    run: opts.runPowerShell,
  })
  report.environment = environmentResult
}
```

If environment apply fails, preserve the file install report, include the rollback path in the error, and do not claim full success.

**Step 5: Keep old vault behavior.**

If no environment manifest exists, `environmentPlan` is `null`, omitted `environmentActions` is accepted, and no PowerShell process is started.

---

## Task 9: Wire environment data through tools, routes, settings, and CLI

**Files:**
- Modify: `lib/tools.js`
- Modify: `lib/routes.js`
- Modify: `lib/settings.js`
- Modify: `scripts/install-cli.mjs`
- Modify: `scripts/install-external-cli.mjs`

**Step 1: Extend tool schemas.**

`vault_pack`:

```js
properties: {
  includeEnvironment: { type: 'boolean', description: '包含非敏感 Windows 用户环境' },
  additionalEnvironmentNames: {
    type: 'array',
    items: { type: 'string' },
    description: '额外允许收集的环境变量名；仍会过滤敏感值',
  },
}
```

`vault_install_preview` and `vault_install`:

```js
environmentActions: {
  type: 'array',
  items: { type: 'string' },
  description: '明确选择执行的环境变更 ID；省略则不修改环境',
}
```

**Step 2: Collect current state before preview.**

Add a shared helper in `lib/environment-collect.js`:

```js
export async function collectCurrentEnvironmentBestEffort(options = {}) {
  if (process.platform !== 'win32') return null
  try {
    return await collectEnvironment(options)
  } catch {
    return null
  }
}
```

Tools and routes call this before `previewInstall`. Old vaults do not depend on it; new vaults show an unavailable environment plan if collection failed.

**Step 3: Recollect immediately before apply.**

`vault_install` and `/install/apply` must call `collectEnvironment` again, not reuse preview state. `applyInstall` receives `currentEnvironment` and `environmentActions`.

**Step 4: Extend `/settings` and `/pack`.**

`POST /settings` accepts `includeEnvironment` and persists it. `POST /pack` reads the JSON body and passes `includeEnvironment` and `additionalEnvironmentNames`.

**Step 5: Extend external install config.**

`buildExternalLaunch` receives `environmentActions`, writes them to the launch JSON, and `install-external-cli.mjs` passes them to `applyInstall` after collecting fresh current state.

**Step 6: Extend CLI flags.**

- `pack-cli.mjs`: `--no-environment`, `--environment-name <NAME>`.
- `install-cli.mjs`: `--environment-action <ID>` repeatable.
- `install-external-cli.mjs`: `--environment-action <ID>` repeatable.
- `install.ps1`: `-EnvironmentAction <String[]>`.

**Step 7: Tests.**

- Tool schemas expose the new fields.
- `/settings` persists `includeEnvironment`.
- `/pack` honors body options.
- `/install/apply` forwards selected IDs.
- External launch JSON contains selected IDs.
- CLI parses repeatable action flags.

---

## Task 10: Add the client preview and per-item selection

**File:** Modify `client.js`

**Step 1: Add settings state.**

```js
let includeEnvironment = settings.includeEnvironment !== false
```

Render a checkbox labeled “包含非敏感用户环境（Windows）” and an optional input for additional environment variable names.

**Step 2: Render environment preview.**

After `vault_install_preview`, render `preview.environmentPlan.actions` in a table with:

- Selection checkbox for selectable actions.
- Action kind/key.
- Source value.
- Target value.
- Status (`add`, `conflict`, `unchanged`, `missing-runtime`, `missing-path`, `skip-sensitive`).

Unchanged and non-selectable rows are disabled.

**Step 3: Send explicit selection.**

```js
const environmentActions = [...document.querySelectorAll('[data-env-action]:checked')]
  .map((node) => node.dataset.envAction)

await api('vault_install', {
  handle,
  confirm,
  backupDir,
  environmentActions,
})
```

For external installation, send the same list to `/install/external`.

**Step 4: Preserve compatibility.**

If `environmentPlan` is absent, render nothing and omit `environmentActions` from requests.

---

## Task 11: Update tests, documentation, and release metadata

**Files:**
- Modify: `scripts/_test_vault.mjs`
- Modify: `README.md`
- Modify: `VERSION_LOG.md`
- Modify: `package.json`
- Modify: `package-lock.json`

**Step 1: Update integration tests.**

Add a full fixture containing:

- Safe `HTTP_PROXY`.
- Sensitive `GITHUB_TOKEN`.
- User PATH with one existing and one missing directory.
- npm registry.
- Git `core.autocrlf`.
- A config file containing the source DSH home path.

Assert:

- Pack includes sanitized environment manifest.
- Preview returns actions with stable IDs.
- Apply without `environmentActions` performs no environment mutation.
- Apply with selected actions invokes the adapter once.
- Old vault preview/apply still works.
- `sessions` is excluded.

**Step 2: Update README.**

Document:

- What is collected and what is never collected.
- `includeEnvironment` setting.
- Preview action states and explicit selection.
- User-scope-only behavior.
- Rollback file location.
- Old vault compatibility.
- Known limitations: no software install, no credential migration, no path remap for arbitrary tools.

**Step 3: Append version log.**

```md
## v1.4.0 — 2026-12-16

- 新增 Windows 非敏感用户环境预览与按项迁移。
- 支持用户环境变量、User PATH、npm/pnpm/Git 用户配置及受限路径重写。
- 排除 sessions、浏览器状态、凭证和密钥链数据。
- 环境变更支持预览绑定、确认、回滚和旧 vault 兼容。
```

**Step 4: Bump version.**

Set `package.json` and `package-lock.json` to `1.4.0`.

---

## Verification matrix

Run all commands from `D:\3.aidata\dsh\backups\dsh-vault`.

### Syntax and unit tests

```bash
node --check lib/powershell.js
node --check lib/environment-collect.js
node --check lib/environment-plan.js
node --check lib/environment-apply.js
node --check lib/pack.js
node --check lib/install.js
node --check lib/routes.js
node --check lib/tools.js
node --check client.js
node --test tests/*.test.mjs
```

### Existing vault smoke test

```bash
node scripts/_test_vault.mjs
```

Expected: `ALL ASSERTIONS PASSED`.

### Real PowerShell adapter test

Use an isolated temporary HOME and user config. Verify:

1. A safe user variable is set.
2. PATH is merged once.
3. npm and Git user config change.
4. A path rewrite changes only the allowed file.
5. Rollback restores the original state.
6. `-WhatIf` changes nothing.

### Manual GUI smoke test

1. Open the DSH Vault settings page.
2. Enable environment collection and pack a vault.
3. Inspect the ZIP for `environment/manifest.json`.
4. Preview install and confirm safe actions are shown.
5. Apply with no environment actions selected; verify no environment mutation.
6. Apply with selected actions; verify user-scope changes.
7. Roll back and verify original state.

### Audit and diff checks

```bash
node "$env:DSH_HOME\scripts\ai_audit.mjs" check --dir "D:\3.aidata\dsh\backups\dsh-vault"
git status --short
git diff --check
git diff --stat
```

Expected: audit `RESULT: OK`, no whitespace errors, and only task-related files changed.

---

## Delivery sequence

1. Create branch `feat/environment-sync`.
2. Commit after each coherent task group using Conventional Commits.
3. Run the full verification matrix.
4. Request independent review with `superpowers:requesting-code-review` or a review subagent.
5. Push `feat/environment-sync`.
6. Create a PR with sections `## 改动`, `## 为什么`, `## 验证`, `## 风险 · 回滚`.
7. Merge only after review and verification pass.

## Self-review checklist

- [ ] No credential, token, cookie, session, or private-key content is collected or written.
- [ ] All environment writes are user-scoped.
- [ ] `environmentActions` is required for any environment mutation.
- [ ] Stale previews are rejected.
- [ ] Rollback data is written before mutation.
- [ ] Old vaults and `environmentActions` omission remain compatible.
- [ ] `sessions` is excluded without excluding dependency source directories named `sessions`.
- [ ] Non-Windows behavior remains usable.
- [ ] No software installation, UAC, login, or HKLM operation exists.
- [ ] README and version log match the implementation.
