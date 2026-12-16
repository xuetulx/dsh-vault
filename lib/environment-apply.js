import fs from 'node:fs'
import path from 'node:path'
import { runPowerShellJson } from './powershell.js'
import { isSensitiveEnvironmentName, isSensitiveEnvironmentValue } from './environment-collect.js'
import { buildEnvironmentPlan, validateEnvironmentSelection } from './environment-plan.js'

export const ENVIRONMENT_APPLY_SCHEMA = 'dsh-vault-environment-apply/1'

export function toAdapterAction(action) {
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
      targetPath: action.targetValue,
    }
  }
  throw new Error(`不支持的环境变更：${action.id}`)
}

function assertSafeAction(action) {
  if (action.kind === 'environment-variable' && isSensitiveEnvironmentName(action.key)) {
    throw new Error(`环境变更包含敏感变量名：${action.id}`)
  }
  for (const value of [action.sourceValue, action.targetValue]) {
    if (isSensitiveEnvironmentValue(value)) {
      throw new Error(`环境变更包含敏感值：${action.id}`)
    }
  }
}

function appendAudit(backupRoot, entry) {
  if (!backupRoot) return
  const auditPath = path.join(backupRoot, 'operations.jsonl')
  fs.appendFileSync(auditPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8')
}

export function previewEnvironmentPlan({ manifest, current, targetHomes = {}, selectedIds = [] } = {}) {
  const plan = buildEnvironmentPlan({ manifest, current, targetHomes })
  const selected = validateEnvironmentSelection({ plan, selectedIds, manifest, current, targetHomes })
  return { plan, selected }
}

export async function applyEnvironmentPlan({
  plan,
  manifest,
  selectedActionIds,
  current,
  targetHomes = {},
  confirm = false,
  whatIf = false,
  backupRoot,
  stateDir,
  scriptPath,
  run = runPowerShellJson,
} = {}) {
  if (!whatIf && confirm !== true) throw new Error('环境变更需要 confirm:true')
  if (!backupRoot) throw new Error('缺少环境变更审计目录')
  if (!scriptPath) throw new Error('缺少环境适配器脚本')

  const selected = validateEnvironmentSelection({
    plan,
    manifest,
    selectedIds: selectedActionIds,
    current,
    targetHomes,
  })
  if (selected.length === 0) return { ok: true, applied: [], skipped: true }

  for (const action of selected) assertSafeAction(action)
  fs.mkdirSync(backupRoot, { recursive: true })
  const requestPath = path.join(backupRoot, 'environment-request.json')
  const resultPath = path.join(backupRoot, 'environment-result.json')
  const rollbackPath = path.join(backupRoot, 'environment-rollback.json')

  const request = {
    schema: ENVIRONMENT_APPLY_SCHEMA,
    planHash: plan.stateHash,
    allowedRoots: Object.values(targetHomes).filter(Boolean),
    actions: selected.map(toAdapterAction),
  }
  fs.writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, 'utf8')

  const args = [
    '-RequestFile', requestPath,
    '-ResultFile', resultPath,
    '-RollbackFile', rollbackPath,
  ]
  if (stateDir) args.push('-StateDir', stateDir)
  if (whatIf) args.push('-WhatIf')
  else args.push('-Confirm')

  try {
    const result = await run(scriptPath, args)
    appendAudit(backupRoot, {
      op: whatIf ? 'preview-apply' : 'apply',
      planHash: plan.stateHash,
      selected: selected.map((action) => action.id),
      resultPath,
      rollbackPath,
    })
    return { ...result, requestPath, resultPath, rollbackPath }
  } catch (error) {
    error.rollbackPath = rollbackPath
    error.requestPath = requestPath
    throw error
  }
}

export async function rollbackEnvironment({
  rollbackFile,
  confirm = false,
  stateDir,
  scriptPath,
  backupRoot,
  run = runPowerShellJson,
} = {}) {
  if (confirm !== true) throw new Error('环境回滚需要 confirm:true')
  if (!rollbackFile || !fs.existsSync(rollbackFile)) throw new Error('环境回滚记录不存在')
  if (!scriptPath) throw new Error('缺少环境适配器脚本')
  const args = ['-RollbackFile', rollbackFile]
  if (stateDir) args.push('-StateDir', stateDir)
  args.push('-Confirm')
  const result = await run(scriptPath, args)
  appendAudit(backupRoot, { op: 'rollback', rollbackFile })
  return result
}
