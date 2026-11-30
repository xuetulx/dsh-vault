/**
 * Minimal pure-Node ZIP reader built only on node:fs + node:zlib.
 * Needed because no zip library is installed and spawning `tar` is blocked in
 * the DSH sandbox. Reads the central directory (so data descriptors written by
 * our ZipWriter are handled correctly) and supports ZIP64.
 */
import fs from 'node:fs'
import path from 'node:path'
import { inflateRawSync, inflateSync } from 'node:zlib'

const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_ZIP64_LOC = 0x07064b50
const SIG_CENTRAL = 0x02014b50
const SIG_LOCAL = 0x04034b50
const U32_MAX = 0xffffffff

function readAt(fd, buffer, offset, position) {
  return fs.readSync(fd, buffer, offset, buffer.length - offset, position)
}

/** Locate and parse the End Of Central Directory record. */
function findEocd(fd, fileSize) {
  const tailLen = Math.min(fileSize, 66000)
  const tail = Buffer.alloc(tailLen)
  readAt(fd, tail, 0, fileSize - tailLen)
  // Scan backwards for EOCD signature.
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD) {
      const eocd = tail.subarray(i)
      let entries = eocd.readUInt16LE(10)
      let cdSize = eocd.readUInt32LE(12)
      let cdOffset = eocd.readUInt32LE(16)
      // ZIP64 locator sits 20 bytes before EOCD.
      if (i >= 20 && tail.readUInt32LE(i - 20) === SIG_ZIP64_LOC) {
        const loc = tail.subarray(i - 20, i)
        const z64Offset = Number(loc.readBigUInt64LE(8))
        const z64 = Buffer.alloc(56)
        readAt(fd, z64, 0, z64Offset)
        if (z64.readUInt32LE(0) === SIG_ZIP64_EOCD) {
          entries = Number(z64.readBigUInt64LE(32))
          cdSize = Number(z64.readBigUInt64LE(40))
          cdOffset = Number(z64.readBigUInt64LE(48))
        }
      }
      return { entries, cdSize, cdOffset }
    }
  }
  throw new Error('找不到 ZIP 结束记录（EOCD）')
}

/** Parse ZIP64 extra field (0x0001) for real size/offset values. */
function parseZip64Extra(extra, rawSize, compSize, localOffset) {
  if (!extra || extra.length < 4) return { rawSize, compSize, localOffset }
  let pos = 0
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos)
    const len = extra.readUInt16LE(pos + 2)
    const data = extra.subarray(pos + 4, pos + 4 + len)
    if (id === 0x0001) {
      let p = 0
      if (rawSize === U32_MAX && p + 8 <= data.length) { rawSize = Number(data.readBigUInt64LE(p)); p += 8 }
      if (compSize === U32_MAX && p + 8 <= data.length) { compSize = Number(data.readBigUInt64LE(p)); p += 8 }
      if (localOffset === U32_MAX && p + 8 <= data.length) { localOffset = Number(data.readBigUInt64LE(p)); p += 8 }
      return { rawSize, compSize, localOffset }
    }
    pos += 4 + len
  }
  return { rawSize, compSize, localOffset }
}

/** List entries as {name, method, compSize, rawSize, localOffset, isDir}. */
export function listZip(zipPath) {
  const fd = fs.openSync(zipPath, 'r')
  try {
    const fileSize = fs.fstatSync(fd).size
    const { entries, cdOffset } = findEocd(fd, fileSize)
    const out = []
    let pos = cdOffset
    for (let i = 0; i < entries; i++) {
      const h = Buffer.alloc(46)
      readAt(fd, h, 0, pos)
      if (h.readUInt32LE(0) !== SIG_CENTRAL) throw new Error(`中央目录头损坏 @ ${pos}`)
      const nameLen = h.readUInt16LE(28)
      const extraLen = h.readUInt16LE(30)
      const commentLen = h.readUInt16LE(32)
      const method = h.readUInt16LE(10)
      let rawSize = h.readUInt32LE(24)
      let compSize = h.readUInt32LE(20)
      let localOffset = h.readUInt32LE(42)
      const nameBuf = Buffer.alloc(nameLen)
      readAt(fd, nameBuf, 0, pos + 46)
      const extraBuf = Buffer.alloc(extraLen)
      readAt(fd, extraBuf, 0, pos + 46 + nameLen)
      if (rawSize === U32_MAX || compSize === U32_MAX || localOffset === U32_MAX) {
        const fixed = parseZip64Extra(extraBuf, rawSize, compSize, localOffset)
        rawSize = fixed.rawSize; compSize = fixed.compSize; localOffset = fixed.localOffset
      }
      const name = nameBuf.toString('utf8')
      out.push({ name, method, compSize, rawSize, localOffset, isDir: name.endsWith('/') })
      pos += 46 + nameLen + extraLen + commentLen
    }
    return out
  } finally {
    fs.closeSync(fd)
  }
}

/** Extract one entry's payload to a Buffer. */
function readEntry(fd, entry) {
  const local = Buffer.alloc(30)
  readAt(fd, local, 0, entry.localOffset)
  if (local.readUInt32LE(0) !== SIG_LOCAL) throw new Error(`本地文件头损坏: ${entry.name}`)
  const nameLen = local.readUInt16LE(26)
  const extraLen = local.readUInt16LE(28)
  const dataStart = entry.localOffset + 30 + nameLen + extraLen
  const comp = Buffer.alloc(entry.compSize)
  readAt(fd, comp, 0, dataStart)
  if (entry.method === 0) return comp
  if (entry.method === 8) return inflateRawSync(comp)
  // method 9 = deflate64 not supported by node:zlib
  throw new Error(`不支持的压缩方法 ${entry.method}: ${entry.name}`)
}

/**
 * Extract a zip into destDir. Creates directories, skips path traversal.
 * @returns {{extracted:number, skipped:number}}
 */
export function extractZip(zipPath, destDir, { onEntry } = {}) {
  const fd = fs.openSync(zipPath, 'r')
  let extracted = 0
  let skipped = 0
  try {
    for (const entry of listZip(zipPath)) {
      const name = entry.name
      if (name.includes('..') || path.isAbsolute(name)) {
        skipped++
        continue
      }
      const target = path.join(destDir, name.split('/').join(path.sep))
      if (entry.isDir) {
        fs.mkdirSync(target, { recursive: true })
        continue
      }
      const data = readEntry(fd, entry)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, data)
      extracted++
      if (onEntry) onEntry(name, data.length)
    }
    return { extracted, skipped }
  } finally {
    fs.closeSync(fd)
  }
}
