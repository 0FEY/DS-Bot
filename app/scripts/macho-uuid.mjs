// Pure-Node Mach-O LC_UUID reader and deterministic patcher for macOS packaging (#2485).
// Electron ships prebuilt executables with a fixed LC_UUID per Electron release. macOS NECP
// Local Network policy indexes apps by their main executable's LC_UUID, so two apps built on
// the same Electron version collide and revoke each other's LAN access. Patching LC_UUID in
// afterPack (before codesign seals the bundle) gives DS Bot its own stable, deterministic UUID.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const LC_UUID = 0x1b
const LC_UUID_SIZE = 24

// Standard RFC 4122 DNS namespace UUID (6ba7b810-9dad-11d1-80b4-00c04fd430c8).
const UUID_V5_DNS_NAMESPACE = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex')

const MH_MAGIC_BE = 0xfeedface
const MH_MAGIC_LE = 0xcefaedfe
const MH_MAGIC_64_BE = 0xfeedfacf
const MH_MAGIC_64_LE = 0xcffaedfe
const FAT_MAGIC = 0xcafebabe
const FAT_MAGIC_64 = 0xcafebabf
const MAX_FAT_ARCHS = 64

/**
 * Format a 16-byte buffer as an uppercase canonical UUID string (matching `otool -l`).
 * @param {Buffer} bytes
 * @returns {string}
 */
export function formatUuid(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== 16) {
    throw new TypeError(`Expected a 16-byte UUID buffer, got ${Buffer.isBuffer(bytes) ? `${String(bytes.length)} bytes` : typeof bytes}`)
  }
  const hex = bytes.toString('hex').toUpperCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Derive a deterministic RFC 4122 UUIDv5 for a Mach-O slice.
 * `version` is optional and intentionally omitted by afterPack so cross-version upgrades keep
 * the same LC_UUID and preserve the user's macOS Local Network permission grant.
 * @param {{ appId: string, binaryId: string, cpuType: number, cpuSubType: number, version?: string }} seed
 * @returns {Buffer}
 */
export function deriveMachOUuid({ appId, binaryId, cpuType, cpuSubType, version }) {
  if (typeof appId !== 'string' || appId.trim() === '') throw new TypeError('appId must be a non-empty string')
  if (typeof binaryId !== 'string' || binaryId.trim() === '') throw new TypeError('binaryId must be a non-empty string')
  if (!Number.isInteger(cpuType) || !Number.isInteger(cpuSubType)) {
    throw new TypeError('cpuType and cpuSubType must be integers')
  }
  const normalizedBinary = binaryId.replaceAll('\\', '/')
  const archKey = `${(cpuType >>> 0).toString(16).padStart(8, '0')}:${(cpuSubType >>> 0).toString(16).padStart(8, '0')}`
  const name = typeof version === 'string' && version.trim() !== ''
    ? `${appId}:${normalizedBinary}:${archKey}:${version.trim()}`
    : `${appId}:${normalizedBinary}:${archKey}`
  const hash = createHash('sha1').update(UUID_V5_DNS_NAMESPACE).update(name, 'utf8').digest()
  const uuid = Buffer.from(hash.subarray(0, 16))
  uuid[6] = (uuid[6] & 0x0f) | 0x50
  uuid[8] = (uuid[8] & 0x3f) | 0x80
  return uuid
}

function readUInt32(buffer, offset, littleEndian) {
  return littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset)
}

function parseThinSlice(buffer, sliceOffset, sliceSize) {
  if (sliceOffset < 0 || sliceSize < 4 || sliceOffset + sliceSize > buffer.length) {
    throw new Error(`Mach-O slice out of bounds (offset=${String(sliceOffset)}, size=${String(sliceSize)}, length=${String(buffer.length)})`)
  }
  const magic = buffer.readUInt32BE(sliceOffset)
  let is64
  let littleEndian
  if (magic === MH_MAGIC_64_LE) {
    is64 = true
    littleEndian = true
  } else if (magic === MH_MAGIC_64_BE) {
    is64 = true
    littleEndian = false
  } else if (magic === MH_MAGIC_LE) {
    is64 = false
    littleEndian = true
  } else if (magic === MH_MAGIC_BE) {
    is64 = false
    littleEndian = false
  } else {
    throw new Error(`Not a Mach-O binary (magic 0x${magic.toString(16).padStart(8, '0')} at offset ${String(sliceOffset)})`)
  }

  const headerSize = is64 ? 32 : 28
  if (sliceSize < headerSize) {
    throw new Error(`Truncated Mach-O header at offset ${String(sliceOffset)}`)
  }
  const cpuType = readUInt32(buffer, sliceOffset + 4, littleEndian)
  const cpuSubType = readUInt32(buffer, sliceOffset + 8, littleEndian)
  const ncmds = readUInt32(buffer, sliceOffset + 16, littleEndian)
  const sizeofcmds = readUInt32(buffer, sliceOffset + 20, littleEndian)
  const cmdsStart = sliceOffset + headerSize
  const cmdsEnd = cmdsStart + sizeofcmds
  if (cmdsEnd > sliceOffset + sliceSize) {
    throw new Error(`Mach-O load commands exceed slice bounds (offset=${String(sliceOffset)}, sizeofcmds=${String(sizeofcmds)})`)
  }

  let cursor = cmdsStart
  let found = null
  for (let i = 0; i < ncmds; i += 1) {
    if (cursor + 8 > cmdsEnd) {
      throw new Error(`Truncated Mach-O load command ${String(i)} at offset ${String(cursor)}`)
    }
    const cmd = readUInt32(buffer, cursor, littleEndian)
    const cmdsize = readUInt32(buffer, cursor + 4, littleEndian)
    if (cmdsize < 8 || cursor + cmdsize > cmdsEnd) {
      throw new Error(`Invalid Mach-O load command size ${String(cmdsize)} at offset ${String(cursor)}`)
    }
    if (cmd === LC_UUID) {
      if (cmdsize !== LC_UUID_SIZE) {
        throw new Error(`Invalid LC_UUID cmdsize ${String(cmdsize)} (expected ${String(LC_UUID_SIZE)})`)
      }
      if (found !== null) {
        throw new Error(`Multiple LC_UUID load commands in Mach-O slice at offset ${String(sliceOffset)}`)
      }
      const uuidOffset = cursor + 8
      const uuid = Buffer.from(buffer.subarray(uuidOffset, uuidOffset + 16))
      found = {
        sliceOffset,
        sliceSize,
        cpuType,
        cpuSubType,
        is64,
        littleEndian,
        uuidOffset,
        uuid,
        uuidString: formatUuid(uuid),
      }
    }
    cursor += cmdsize
  }

  if (found === null) {
    throw new Error(`No LC_UUID load command found in Mach-O slice at offset ${String(sliceOffset)}`)
  }
  return found
}

/**
 * Parse a thin or universal (FAT / FAT64) Mach-O buffer and locate every slice's LC_UUID.
 * @param {Buffer} buffer
 */
export function readMachOUuids(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
    throw new Error('Buffer is too small to be a Mach-O binary')
  }
  const magic = buffer.readUInt32BE(0)
  if (magic === FAT_MAGIC || magic === FAT_MAGIC_64) {
    const isFat64 = magic === FAT_MAGIC_64
    const nfatArch = buffer.readUInt32BE(4)
    const entrySize = isFat64 ? 32 : 20
    const tableEnd = 8 + nfatArch * entrySize
    if (nfatArch === 0 || nfatArch > MAX_FAT_ARCHS || tableEnd > buffer.length) {
      throw new Error(`Invalid universal Mach-O header (nfat_arch=${String(nfatArch)})`)
    }
    const slices = []
    for (let i = 0; i < nfatArch; i += 1) {
      const entryOffset = 8 + i * entrySize
      const offsetBig = isFat64 ? buffer.readBigUInt64BE(entryOffset + 8) : BigInt(buffer.readUInt32BE(entryOffset + 8))
      const sizeBig = isFat64 ? buffer.readBigUInt64BE(entryOffset + 16) : BigInt(buffer.readUInt32BE(entryOffset + 12))
      if (offsetBig > BigInt(Number.MAX_SAFE_INTEGER) || sizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`Universal Mach-O slice ${String(i)} offset/size exceeds safe integer range`)
      }
      const sliceOffset = Number(offsetBig)
      const sliceSize = Number(sizeBig)
      if (sliceOffset < tableEnd || sliceOffset + sliceSize > buffer.length) {
        throw new Error(`Universal Mach-O slice ${String(i)} out of bounds (offset=${String(sliceOffset)}, size=${String(sliceSize)})`)
      }
      slices.push(parseThinSlice(buffer, sliceOffset, sliceSize))
    }
    const ordered = [...slices].sort((a, b) => a.sliceOffset - b.sliceOffset)
    for (let i = 1; i < ordered.length; i += 1) {
      if (ordered[i - 1].sliceOffset + ordered[i - 1].sliceSize > ordered[i].sliceOffset) {
        throw new Error('Universal Mach-O slices overlap')
      }
    }
    return slices
  }
  return [parseThinSlice(buffer, 0, buffer.length)]
}

/**
 * Return a buffer with every slice's LC_UUID replaced by its deterministic UUIDv5.
 * Every byte outside the 16-byte LC_UUID payload(s) remains byte-for-byte identical.
 * @param {Buffer} buffer
 * @param {{ appId: string, binaryId: string, version?: string }} options
 */
export function patchMachOBuffer(buffer, { appId, binaryId, version }) {
  const slices = readMachOUuids(buffer)
  const output = Buffer.from(buffer)
  let changed = false
  const patches = slices.map((slice) => {
    const next = deriveMachOUuid({
      appId,
      binaryId,
      cpuType: slice.cpuType,
      cpuSubType: slice.cpuSubType,
      version,
    })
    const sliceChanged = !slice.uuid.equals(next)
    if (sliceChanged) {
      next.copy(output, slice.uuidOffset)
      changed = true
    }
    return {
      cpuType: slice.cpuType,
      cpuSubType: slice.cpuSubType,
      uuidOffset: slice.uuidOffset,
      previous: slice.uuidString,
      next: formatUuid(next),
      nextBytes: next,
      changed: sliceChanged,
    }
  })
  return { buffer: output, changed, patches }
}

/**
 * Patch LC_UUID in place on a Mach-O file, modifying only the 16-byte UUID payload(s) so
 * file permissions and all other bytes remain untouched.
 * @param {string} filePath
 * @param {{ appId: string, binaryId: string, version?: string }} options
 */
export async function patchMachOFile(filePath, options) {
  const contents = await readFile(filePath)
  const { changed, patches } = patchMachOBuffer(contents, options)
  if (changed) {
    const handle = await open(filePath, 'r+')
    try {
      for (const patch of patches) {
        if (!patch.changed) continue
        await handle.write(patch.nextBytes, 0, 16, patch.uuidOffset)
      }
    } finally {
      await handle.close()
    }
  }
  return {
    filePath,
    changed,
    patches: patches.map(({ nextBytes: _nextBytes, ...rest }) => rest),
  }
}

/**
 * Locate the main executable and all Electron Helper executables inside a macOS .app bundle.
 * Leaves third-party signed helpers (such as DSH Computer Use.app) and framework dylibs alone.
 * @param {string} appPath
 * @param {string} productFilename
 * @returns {Array<{ filePath: string, binaryId: string }>}
 */
export function collectMacAppExecutables(appPath, productFilename) {
  const mainRel = `Contents/MacOS/${productFilename}`
  const mainPath = join(appPath, 'Contents', 'MacOS', productFilename)
  if (!existsSync(mainPath) || !lstatSync(mainPath).isFile()) {
    throw new Error(`macOS main executable not found: ${mainPath}`)
  }
  const targets = [{ filePath: mainPath, binaryId: mainRel }]
  const frameworksDir = join(appPath, 'Contents', 'Frameworks')
  if (existsSync(frameworksDir)) {
    const prefix = `${productFilename} Helper`
    const entries = readdirSync(frameworksDir).sort()
    for (const entry of entries) {
      if (!entry.startsWith(prefix) || !entry.endsWith('.app')) continue
      const helperName = entry.slice(0, -'.app'.length)
      const helperPath = join(frameworksDir, entry, 'Contents', 'MacOS', helperName)
      if (!existsSync(helperPath) || !lstatSync(helperPath).isFile()) continue
      targets.push({
        filePath: helperPath,
        binaryId: `Contents/Frameworks/${entry}/Contents/MacOS/${helperName}`,
      })
    }
  }
  return targets
}
