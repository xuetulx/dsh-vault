/**
 * Minimal streaming ZIP writer built only on node:zlib + node:fs.
 * No third-party dependency (none is installed in the profile).
 *
 * Supports ZIP64 so a vault with >65535 entries or a member >=4 GiB still
 * works. Deflate level is configurable; level 1 keeps a ~600 MB vault fast.
 */
import { createDeflateRaw } from 'node:zlib'
import { once } from 'node:events'

const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_ZIP64_LOC = 0x07064b50
const SIG_DESC = 0x08074b50
const U32_MAX = 0xffffffff
const U16_MAX = 0xffff

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

export function crc32Update(crc, buffer) {
  let c = crc
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return c >>> 0
}

function dosDateTime(date) {
  const y = Math.max(1980, date.getFullYear())
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2)),
    date: ((y - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

export class ZipWriter {
  constructor(outputStream, { level = 1 } = {}) {
    this.out = outputStream
    this.level = level
    this.offset = 0
    this.entries = []
    this.closed = false
  }

  _writeBuffer(buf) {
    this.offset += buf.length
    if (!this.out.write(buf)) return new Promise((r) => this.out.once('drain', r))
  }

  async _writeSequential(iterable) {
    for await (const buf of iterable) {
      if (!this.out.write(buf)) await once(this.out, 'drain')
      this.offset += buf.length
    }
  }

  /**
   * Add one file from a stream.
   * @param {string} name forward-slash entry name
   * @param {Readable} source
   * @param {(buf:Buffer)=>void} [onChunk] receives raw bytes for sha256 computation
   */
  async addStream(name, source, onChunk) {
    if (this.closed) throw new Error('ZipWriter is closed')
    const nameBuf = Buffer.from(name, 'utf8')
    const dos = dosDateTime(new Date())
    const method = 8 // deflate
    const flag = 0x0808 // bit 3: data descriptor; bit 11: UTF-8 filename

    // Optimistic local header with zero sizes; real sizes go in the descriptor.
    const local = Buffer.alloc(30)
    local.writeUInt32LE(SIG_LOCAL, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flag, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(dos.time, 10)
    local.writeUInt16LE(dos.date, 12)
    local.writeUInt32LE(0, 14) // crc32 placeholder
    local.writeUInt32LE(0, 18) // comp size placeholder
    local.writeUInt32LE(0, 22) // uncomp size placeholder
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28) // extra length
    await this._writeBuffer(local)
    await this._writeBuffer(nameBuf)

    let crc = 0xffffffff
    let rawSize = 0
    let compSize = 0
    const deflate = createDeflateRaw({ level: this.level })
    deflate.on('data', (chunk) => {
      compSize += chunk.length
      this.offset += chunk.length
      if (!this.out.write(chunk)) {
        deflate.pause()
        this.out.once('drain', () => deflate.resume())
      }
    })
    const done = new Promise((resolve, reject) => {
      deflate.on('end', resolve)
      deflate.on('error', reject)
      source.on('error', reject) // propagate EBUSY/EPERM so caller can skip
    })
    source.on('data', (chunk) => {
      crc = crc32Update(crc, chunk)
      rawSize += chunk.length
      if (onChunk) onChunk(chunk)
    })
    source.pipe(deflate)
    await done

    const crcFinal = (crc ^ 0xffffffff) >>> 0
    const desc = Buffer.alloc(16)
    desc.writeUInt32LE(SIG_DESC, 0)
    desc.writeUInt32LE(crcFinal, 4)
    desc.writeUInt32LE(compSize >>> 0, 8)
    desc.writeUInt32LE(rawSize >>> 0, 12)
    await this._writeBuffer(desc)

    this.entries.push({
      nameBuf,
      crc: crcFinal,
      compSize,
      rawSize,
      localOffset: this.offset - local.length - nameBuf.length - compSize - desc.length,
      dos,
      method,
      flag,
    })
  }

  /** Add an in-memory buffer as a file entry. */
  async addBuffer(name, buffer) {
    const { Readable } = await import('node:stream')
    await this.addStream(name, Readable.from([buffer]))
  }

  async close() {
    if (this.closed) return
    const cdStart = this.offset
    let cdSize = 0
    const useZip64 = this.entries.length > U16_MAX || cdStart > U32_MAX
    for (const e of this.entries) {
      const need64 = e.rawSize > U32_MAX || e.compSize > U32_MAX || e.localOffset > U32_MAX
      const extraLen = need64 ? 28 : 0
      const h = Buffer.alloc(46)
      h.writeUInt32LE(SIG_CENTRAL, 0)
      h.writeUInt16LE(need64 ? 45 : 20, 4)
      h.writeUInt16LE(need64 ? 45 : 20, 6)
      h.writeUInt16LE(e.flag, 8)
      h.writeUInt16LE(e.method, 10)
      h.writeUInt16LE(e.dos.time, 12)
      h.writeUInt16LE(e.dos.date, 14)
      h.writeUInt32LE(e.crc, 16)
      h.writeUInt32LE(need64 ? U32_MAX : e.compSize >>> 0, 20)
      h.writeUInt32LE(need64 ? U32_MAX : e.rawSize >>> 0, 24)
      h.writeUInt16LE(e.nameBuf.length, 28)
      h.writeUInt16LE(extraLen, 30)
      h.writeUInt16LE(0, 32) // comment len
      h.writeUInt16LE(0, 34) // disk start
      h.writeUInt16LE(0, 36) // internal attrs
      h.writeUInt32LE(0, 38) // external attrs
      h.writeUInt32LE(need64 ? U32_MAX : e.localOffset >>> 0, 42)
      await this._writeBuffer(h)
      await this._writeBuffer(e.nameBuf)
      if (need64) {
        const z = Buffer.alloc(28)
        z.writeUInt16LE(0x0001, 0)
        z.writeUInt16LE(24, 2)
        z.writeBigUInt64LE(BigInt(e.rawSize), 4)
        z.writeBigUInt64LE(BigInt(e.compSize), 12)
        z.writeBigUInt64LE(BigInt(e.localOffset), 20)
        await this._writeBuffer(z)
      }
      cdSize += 46 + e.nameBuf.length + extraLen
    }

    if (useZip64) {
      const zip64Offset = this.offset
      const z64 = Buffer.alloc(56)
      z64.writeUInt32LE(SIG_ZIP64_EOCD, 0)
      z64.writeBigUInt64LE(44n, 4)
      z64.writeUInt16LE(45, 12)
      z64.writeUInt16LE(45, 14)
      z64.writeUInt32LE(0, 16)
      z64.writeUInt32LE(0, 20)
      z64.writeBigUInt64LE(BigInt(this.entries.length), 24)
      z64.writeBigUInt64LE(BigInt(this.entries.length), 32)
      z64.writeBigUInt64LE(BigInt(cdSize), 40)
      z64.writeBigUInt64LE(BigInt(cdStart), 48)
      await this._writeBuffer(z64)
      const loc = Buffer.alloc(20)
      loc.writeUInt32LE(SIG_ZIP64_LOC, 0)
      loc.writeUInt32LE(0, 4)
      loc.writeBigUInt64LE(BigInt(zip64Offset), 8)
      loc.writeUInt32LE(1, 16)
      await this._writeBuffer(loc)
    }

    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(SIG_EOCD, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(useZip64 ? U16_MAX : this.entries.length, 8)
    eocd.writeUInt16LE(useZip64 ? U16_MAX : this.entries.length, 10)
    eocd.writeUInt32LE(useZip64 ? U32_MAX : cdSize >>> 0, 12)
    eocd.writeUInt32LE(useZip64 ? U32_MAX : cdStart >>> 0, 16)
    eocd.writeUInt16LE(0, 20)
    await this._writeBuffer(eocd)
    this.closed = true
  }
}
