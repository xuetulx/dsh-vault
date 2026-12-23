import { isAbsolute, resolve } from 'node:path'
import { existsSync, statSync } from 'node:fs'

/**
 * Validate a configured home path. Rejects relative paths and anything that
 * does not exist as a directory, so a bad Config fails fast instead of
 * producing an empty or partial vault.
 */
export function requireHome(input, label) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new Error(`${label}: path is not configured`)
  }
  if (!isAbsolute(input)) {
    throw new Error(`${label}: path must be absolute, got: ${input}`)
  }
  const p = resolve(input)
  if (!existsSync(p)) throw new Error(`${label}: path does not exist: ${p}`)
  if (!statSync(p).isDirectory()) throw new Error(`${label}: not a directory: ${p}`)
  return p
}

/** Optional override for the output directory; must be absolute and creatable. */
export function requireOutputDir(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new Error('outputDir: path is not configured')
  }
  if (!isAbsolute(input)) {
    throw new Error(`outputDir: path must be absolute, got: ${input}`)
  }
  return resolve(input)
}
