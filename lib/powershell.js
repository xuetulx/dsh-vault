import { spawn } from 'node:child_process'

const DEFAULT_LIMIT = 4 * 1024 * 1024

/**
 * Run a PowerShell script file and parse its JSON stdout.
 * Arguments are passed as an array so paths and values are never shell-parsed.
 */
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

    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }

    const timer = setTimeout(() => {
      child.kill()
      finish(new Error(`PowerShell timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      if (Buffer.byteLength(stdout, 'utf8') > maxBytes) {
        child.kill()
        finish(new Error(`PowerShell output exceeded ${maxBytes} bytes`))
      }
    })

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })

    child.on('error', (error) => finish(error))

    child.on('close', (code) => {
      const text = stdout.trim()
      if (code !== 0) {
        finish(new Error(`PowerShell exited with ${code}: ${stderr.trim() || text}`))
        return
      }
      if (!text) {
        finish(new Error('PowerShell returned no JSON output'))
        return
      }
      try {
        finish(null, JSON.parse(text))
      } catch (error) {
        finish(new Error(`PowerShell returned invalid JSON: ${error.message}`))
      }
    })
  })
}
