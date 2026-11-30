/**
 * dsh-config-vault — single source of truth for exclusion rules.
 *
 * install.ps1 keeps a mirrored copy of these rules (search for
 * "MIRROR of lib/exclude.js"). Both must stay in sync: the packer excludes,
 * the installer additionally protects the same paths from overwrite/delete.
 *
 * sessions/ is intentionally RETAINED (chat history is part of "all config").
 * Residual risk: a session may contain a pasted plaintext key; filename
 * filtering cannot catch that. manifests/reports carry a warning about it.
 */

export const EXACT_NAMES = new Set([
  '.credentials.yaml',
  '.credentials.yml',
  '.env',
])

// Source files are CODE, never secrets. Excluding a file merely because its
// name starts with `token` or `credentials` silently dropped library sources
// such as token-count.js / token_store.js from the vault; a restore then left
// plugins broken with ERR_MODULE_NOT_FOUND. Any file with one of these
// extensions is therefore never treated as a credential. Data/config formats
// (.json / .yaml / .txt / .env / .key ...) are deliberately absent so real
// token files stay protected.
export const SOURCE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx',
  '.ts', '.mts', '.cts', '.tsx',
  '.py', '.pyc', '.go', '.rs', '.java',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs',
  '.rb', '.php', '.swift', '.kt', '.scala',
  '.sh', '.ps1', '.bat', '.cmd',
  '.css', '.scss', '.less', '.vue', '.svelte',
])

export const PREFIX_NAMES = [
  'credentials.',
  'token',
  'id_rsa',
  '.env.',
]

export const SUFFIX_NAMES = [
  '.pem',
  '.key',
  '.cert',
  '.pfx',
  '.p12',
  '.keystore',
  '.apikey',
]

export const EXCLUDED_DIR_SEGMENTS = [
  '.dsh-memory',
  'backups',
]

export function normalizeRel(rel) {
  return String(rel).split('\\').join('/')
}

export function isCredentialName(fileName) {
  const n = String(fileName).toLowerCase()
  if (EXACT_NAMES.has(n)) return true
  // Source code is never a credential, whatever its name looks like.
  if ([...SOURCE_EXTENSIONS].some((ext) => n.endsWith(ext))) return false
  if (PREFIX_NAMES.some((p) => n.startsWith(p))) return true
  if (SUFFIX_NAMES.some((s) => n.endsWith(s))) return true
  return false
}

/**
 * @returns {boolean} true when this path must not be packed.
 */
export function isExcluded(relPath, fileName, isDirectory) {
  const normalized = normalizeRel(relPath)
  const segments = normalized.split('/')
  if (segments.some((s) => EXCLUDED_DIR_SEGMENTS.includes(s.toLowerCase()))) return true
  if (isDirectory) return false
  return isCredentialName(fileName)
}

export function exclusionRulesForManifest() {
  return {
    exactNames: [...EXACT_NAMES],
    sourceExtensionsNeverExcluded: [...SOURCE_EXTENSIONS],
    prefixNames: [...PREFIX_NAMES],
    suffixNames: [...SUFFIX_NAMES],
    excludedDirSegments: [...EXCLUDED_DIR_SEGMENTS],
    retainedWithRisk: ['sessions/'],
  }
}
