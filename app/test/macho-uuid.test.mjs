import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { afterPack } from '../scripts/after-pack.mjs'
import {
  collectMacAppExecutables,
  deriveMachOUuid,
  formatUuid,
  LC_UUID,
  patchMachOBuffer,
  patchMachOFile,
  readMachOUuids,
} from '../scripts/macho-uuid.mjs'

const CPU_TYPE_X86_64 = 0x01000007
const CPU_TYPE_ARM64 = 0x0100000c
const CPU_SUBTYPE_ALL = 0x00000000
const CPU_SUBTYPE_X86_64_ALL = 0x00000003
const STOCK_ELECTRON_UUID = Buffer.from('4C4C44AF55553144A1E77E571B4F50E9', 'hex')

function writeU32(buf, value, offset, littleEndian) {
  if (littleEndian) buf.writeUInt32LE(value >>> 0, offset)
  else buf.writeUInt32BE(value >>> 0, offset)
}

/**
 * Build a synthetic thin Mach-O buffer containing a dummy LC_SEGMENT_64 / LC_SEGMENT
 * command, an optional LC_UUID command, a trailing dummy load command, and deterministic
 * payload bytes so tests can verify byte-for-byte preservation outside LC_UUID.
 */
function buildSyntheticMachO({
  is64 = true,
  littleEndian = true,
  cpuType = CPU_TYPE_ARM64,
  cpuSubType = CPU_SUBTYPE_ALL,
  uuid = STOCK_ELECTRON_UUID,
  includeUuid = true,
  uuidCmdSize = 24,
  codeBytes = Buffer.from('SYNTHETIC-MACH-O-CODE-SECTION-PAYLOAD-0123456789ABCDEF', 'ascii'),
} = {}) {
  const headerSize = is64 ? 32 : 28
  const magic = is64
    ? (littleEndian ? 0xcffaedfe : 0xfeedfacf)
    : (littleEndian ? 0xcefaedfe : 0xfeedface)

  const cmdBefore = Buffer.alloc(16)
  writeU32(cmdBefore, 0x19, 0, littleEndian) // LC_SEGMENT_64 placeholder
  writeU32(cmdBefore, 16, 4, littleEndian)
  cmdBefore.write('__TEXT\0\0', 8, 'ascii')

  const cmdUuid = includeUuid ? Buffer.alloc(Math.max(8, uuidCmdSize)) : null
  if (cmdUuid) {
    writeU32(cmdUuid, LC_UUID, 0, littleEndian)
    writeU32(cmdUuid, uuidCmdSize, 4, littleEndian)
    if (uuidCmdSize >= 24) uuid.copy(cmdUuid, 8)
  }

  const cmdAfter = Buffer.alloc(16)
  writeU32(cmdAfter, 0x2a, 0, littleEndian) // LC_SOURCE_VERSION
  writeU32(cmdAfter, 16, 4, littleEndian)
  cmdAfter.writeUInt32LE(0x11223344, 8)
  cmdAfter.writeUInt32LE(0x55667788, 12)

  const cmds = [cmdBefore, ...(cmdUuid ? [cmdUuid] : []), cmdAfter]
  const sizeofcmds = cmds.reduce((sum, item) => sum + item.length, 0)
  const header = Buffer.alloc(headerSize)
  header.writeUInt32BE(magic, 0)
  writeU32(header, cpuType, 4, littleEndian)
  writeU32(header, cpuSubType, 8, littleEndian)
  writeU32(header, 0x2, 12, littleEndian) // MH_EXECUTE
  writeU32(header, cmds.length, 16, littleEndian)
  writeU32(header, sizeofcmds, 20, littleEndian)
  writeU32(header, 0x00200085, 24, littleEndian)

  return Buffer.concat([header, ...cmds, codeBytes])
}

function buildSyntheticFat(slices, { fat64 = false } = {}) {
  const entrySize = fat64 ? 32 : 20
  const headerSize = 8 + slices.length * entrySize
  const align = 16
  const alignUp = value => Math.ceil(value / align) * align
  let offset = alignUp(headerSize)
  const placements = slices.map((slice) => {
    const start = offset
    offset = alignUp(start + slice.buffer.length)
    return { ...slice, offset: start, size: slice.buffer.length }
  })
  const out = Buffer.alloc(offset)
  out.writeUInt32BE(fat64 ? 0xcafebabf : 0xcafebabe, 0)
  out.writeUInt32BE(placements.length, 4)
  for (let i = 0; i < placements.length; i += 1) {
    const entry = 8 + i * entrySize
    const item = placements[i]
    out.writeUInt32BE(item.cpuType >>> 0, entry)
    out.writeUInt32BE(item.cpuSubType >>> 0, entry + 4)
    if (fat64) {
      out.writeBigUInt64BE(BigInt(item.offset), entry + 8)
      out.writeBigUInt64BE(BigInt(item.size), entry + 16)
      out.writeUInt32BE(4, entry + 24)
      out.writeUInt32BE(0, entry + 28)
    } else {
      out.writeUInt32BE(item.offset, entry + 8)
      out.writeUInt32BE(item.size, entry + 12)
      out.writeUInt32BE(4, entry + 16)
    }
    item.buffer.copy(out, item.offset)
  }
  return out
}

function assertOnlyUuidBytesChanged(before, after, uuidOffsets) {
  assert.equal(after.length, before.length)
  for (let i = 0; i < before.length; i += 1) {
    const insideUuid = uuidOffsets.some(start => i >= start && i < start + 16)
    if (!insideUuid) {
      assert.equal(after[i], before[i], `unexpected byte change at offset ${String(i)}`)
    }
  }
}

test('deriveMachOUuid produces deterministic RFC 4122 UUIDv5 distinct by appId, binary, arch, and optional version', () => {
  const dsbotArm = deriveMachOUuid({
    appId: 'io.github.fei2411.dsbot',
    binaryId: 'Contents/MacOS/DS Bot',
    cpuType: CPU_TYPE_ARM64,
    cpuSubType: CPU_SUBTYPE_ALL,
  })
  const dsbotArmAgain = deriveMachOUuid({
    appId: 'io.github.fei2411.dsbot',
    binaryId: 'Contents/MacOS/DS Bot',
    cpuType: CPU_TYPE_ARM64,
    cpuSubType: CPU_SUBTYPE_ALL,
  })
  const dshArm = deriveMachOUuid({
    appId: 'com.deepseek.dsh',
    binaryId: 'Contents/MacOS/DS Bot',
    cpuType: CPU_TYPE_ARM64,
    cpuSubType: CPU_SUBTYPE_ALL,
  })
  const dsbotHelper = deriveMachOUuid({
    appId: 'io.github.fei2411.dsbot',
    binaryId: 'Contents/Frameworks/DS Bot Helper.app/Contents/MacOS/DS Bot Helper',
    cpuType: CPU_TYPE_ARM64,
    cpuSubType: CPU_SUBTYPE_ALL,
  })
  const dsbotX64 = deriveMachOUuid({
    appId: 'io.github.fei2411.dsbot',
    binaryId: 'Contents/MacOS/DS Bot',
    cpuType: CPU_TYPE_X86_64,
    cpuSubType: CPU_SUBTYPE_X86_64_ALL,
  })
  const dsbotV1 = deriveMachOUuid({
    appId: 'io.github.fei2411.dsbot',
    binaryId: 'Contents/MacOS/DS Bot',
    cpuType: CPU_TYPE_ARM64,
    cpuSubType: CPU_SUBTYPE_ALL,
    version: '0.4.2',
  })
  const dsbotV2 = deriveMachOUuid({
    appId: 'io.github.fei2411.dsbot',
    binaryId: 'Contents/MacOS/DS Bot',
    cpuType: CPU_TYPE_ARM64,
    cpuSubType: CPU_SUBTYPE_ALL,
    version: '0.4.3',
  })

  assert.ok(dsbotArm.equals(dsbotArmAgain))
  assert.equal((dsbotArm[6] & 0xf0), 0x50, 'UUID version must be 5')
  assert.equal((dsbotArm[8] & 0xc0), 0x80, 'UUID variant must be RFC 4122')
  assert.notEqual(formatUuid(dsbotArm), formatUuid(STOCK_ELECTRON_UUID))
  assert.notEqual(formatUuid(dsbotArm), formatUuid(dshArm))
  assert.notEqual(formatUuid(dsbotArm), formatUuid(dsbotHelper))
  assert.notEqual(formatUuid(dsbotArm), formatUuid(dsbotX64))
  assert.notEqual(formatUuid(dsbotV1), formatUuid(dsbotV2))
  assert.notEqual(formatUuid(dsbotArm), formatUuid(dsbotV1))
})

test('patchMachOBuffer patches thin arm64, x64, 32-bit, and big-endian Mach-O preserving all other bytes', () => {
  const cases = [
    { name: '64-bit arm64 LE', is64: true, littleEndian: true, cpuType: CPU_TYPE_ARM64, cpuSubType: CPU_SUBTYPE_ALL },
    { name: '64-bit x86_64 LE', is64: true, littleEndian: true, cpuType: CPU_TYPE_X86_64, cpuSubType: CPU_SUBTYPE_X86_64_ALL },
    { name: '32-bit LE', is64: false, littleEndian: true, cpuType: 0x00000007, cpuSubType: CPU_SUBTYPE_X86_64_ALL },
    { name: '64-bit BE', is64: true, littleEndian: false, cpuType: CPU_TYPE_ARM64, cpuSubType: CPU_SUBTYPE_ALL },
  ]
  for (const spec of cases) {
    const original = buildSyntheticMachO(spec)
    const first = patchMachOBuffer(original, {
      appId: 'io.github.fei2411.dsbot',
      binaryId: 'Contents/MacOS/DS Bot',
      version: '0.4.2',
    })
    assert.equal(first.changed, true, spec.name)
    assert.equal(first.patches.length, 1, spec.name)
    assert.equal(first.patches[0].previous, formatUuid(STOCK_ELECTRON_UUID), spec.name)
    assert.notEqual(first.patches[0].next, formatUuid(STOCK_ELECTRON_UUID), spec.name)
    assertOnlyUuidBytesChanged(original, first.buffer, [first.patches[0].uuidOffset])

    const reread = readMachOUuids(first.buffer)
    assert.equal(reread.length, 1)
    assert.equal(reread[0].uuidString, first.patches[0].next)

    // Idempotent on second patch.
    const second = patchMachOBuffer(first.buffer, {
      appId: 'io.github.fei2411.dsbot',
      binaryId: 'Contents/MacOS/DS Bot',
      version: '0.4.2',
    })
    assert.equal(second.changed, false, `${spec.name} second patch must be a no-op`)
    assert.ok(second.buffer.equals(first.buffer))
  }
})

test('patchMachOBuffer patches both slices of FAT32 and FAT64 universal binaries independently', () => {
  for (const fat64 of [false, true]) {
    const armSlice = buildSyntheticMachO({ cpuType: CPU_TYPE_ARM64, cpuSubType: CPU_SUBTYPE_ALL })
    const x64Slice = buildSyntheticMachO({ cpuType: CPU_TYPE_X86_64, cpuSubType: CPU_SUBTYPE_X86_64_ALL })
    const universal = buildSyntheticFat([
      { cpuType: CPU_TYPE_X86_64, cpuSubType: CPU_SUBTYPE_X86_64_ALL, buffer: x64Slice },
      { cpuType: CPU_TYPE_ARM64, cpuSubType: CPU_SUBTYPE_ALL, buffer: armSlice },
    ], { fat64 })

    const patched = patchMachOBuffer(universal, {
      appId: 'io.github.fei2411.dsbot',
      binaryId: 'Contents/MacOS/DS Bot',
    })
    assert.equal(patched.changed, true)
    assert.equal(patched.patches.length, 2)
    assert.notEqual(patched.patches[0].next, patched.patches[1].next, 'each arch slice must get its own UUID')
    assert.notEqual(patched.patches[0].next, formatUuid(STOCK_ELECTRON_UUID))
    assert.notEqual(patched.patches[1].next, formatUuid(STOCK_ELECTRON_UUID))
    assertOnlyUuidBytesChanged(universal, patched.buffer, patched.patches.map(p => p.uuidOffset))

    const again = patchMachOBuffer(patched.buffer, {
      appId: 'io.github.fei2411.dsbot',
      binaryId: 'Contents/MacOS/DS Bot',
    })
    assert.equal(again.changed, false)
    assert.ok(again.buffer.equals(patched.buffer))
  }
})

test('readMachOUuids and patchMachOBuffer reject non-Mach-O, Java .class, truncated, and malformed binaries', () => {
  assert.throws(() => readMachOUuids(Buffer.from('not a binary')), /Not a Mach-O binary/)
  assert.throws(() => readMachOUuids(Buffer.from('\x7fELF\x02\x01\x01\x00' + '0'.repeat(40))), /Not a Mach-O binary/)
  assert.throws(() => readMachOUuids(Buffer.from('MZ' + '0'.repeat(64))), /Not a Mach-O binary/)
  assert.throws(() => readMachOUuids(Buffer.alloc(4)), /too small/)

  // Java class files start with 0xCAFEBABE followed by minor=0, major=52 (0x00000034).
  const javaClass = Buffer.alloc(64)
  javaClass.writeUInt32BE(0xcafebabe, 0)
  javaClass.writeUInt16BE(0, 4)
  javaClass.writeUInt16BE(52, 6)
  assert.throws(() => readMachOUuids(javaClass), /Invalid universal Mach-O header/)

  // Missing LC_UUID load command.
  const noUuid = buildSyntheticMachO({ includeUuid: false })
  assert.throws(() => readMachOUuids(noUuid), /No LC_UUID load command/)

  // Malformed LC_UUID cmdsize.
  const badUuidSize = buildSyntheticMachO({ uuidCmdSize: 16 })
  assert.throws(() => readMachOUuids(badUuidSize), /Invalid LC_UUID cmdsize/)

  // Zero cmdsize must not infinite-loop.
  const zeroCmd = buildSyntheticMachO()
  zeroCmd.writeUInt32LE(0, 32 + 4)
  assert.throws(() => readMachOUuids(zeroCmd), /Invalid Mach-O load command size/)

  // Overlapping FAT slices must be rejected.
  const slice = buildSyntheticMachO()
  const badFat = Buffer.alloc(64 + slice.length)
  badFat.writeUInt32BE(0xcafebabe, 0)
  badFat.writeUInt32BE(2, 4)
  for (let i = 0; i < 2; i += 1) {
    const entry = 8 + i * 20
    badFat.writeUInt32BE(CPU_TYPE_ARM64, entry)
    badFat.writeUInt32BE(0, entry + 4)
    badFat.writeUInt32BE(64, entry + 8)
    badFat.writeUInt32BE(slice.length, entry + 12)
  }
  slice.copy(badFat, 64)
  assert.throws(() => readMachOUuids(badFat), /overlap/)
})

test('afterPack patches main + Helper executables in place, preserves file mode, skips third-party helpers and non-mac builds', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsb-macho-test-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))

  const appPath = join(work, 'DS Bot.app')
  const mainExe = join(appPath, 'Contents', 'MacOS', 'DS Bot')
  const helperNames = ['DS Bot Helper', 'DS Bot Helper (GPU)', 'DS Bot Helper (Plugin)', 'DS Bot Helper (Renderer)']
  const thirdPartyExe = join(appPath, 'Contents', 'Frameworks', 'DSH Computer Use.app', 'Contents', 'MacOS', 'DSH Computer Use')

  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
  const stockMain = buildSyntheticMachO({ cpuType: CPU_TYPE_ARM64 })
  writeFileSync(mainExe, stockMain)
  chmodSync(mainExe, 0o755)

  const helperPaths = []
  for (const name of helperNames) {
    const dir = join(appPath, 'Contents', 'Frameworks', `${name}.app`, 'Contents', 'MacOS')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    writeFileSync(file, buildSyntheticMachO({ cpuType: CPU_TYPE_ARM64 }))
    chmodSync(file, 0o755)
    helperPaths.push(file)
  }

  mkdirSync(join(appPath, 'Contents', 'Frameworks', 'DSH Computer Use.app', 'Contents', 'MacOS'), { recursive: true })
  const stockThirdParty = buildSyntheticMachO({ cpuType: CPU_TYPE_ARM64 })
  writeFileSync(thirdPartyExe, stockThirdParty)

  const targets = collectMacAppExecutables(appPath, 'DS Bot')
  assert.equal(targets.length, 1 + helperNames.length)
  assert.ok(targets.every(item => !item.filePath.includes('DSH Computer Use')))

  const logs = []
  const context = {
    electronPlatformName: 'darwin',
    appOutDir: work,
    packager: {
      appInfo: {
        id: 'io.github.fei2411.dsbot',
        productFilename: 'DS Bot',
        version: '0.4.2',
      },
    },
  }

  const modeBefore = statSync(mainExe).mode & 0o777
  if (process.platform !== 'win32') assert.equal(modeBefore, 0o755, 'fixture executable starts with 0o755 on POSIX')

  const firstRun = await afterPack(context, { info: line => logs.push(line) })
  assert.equal(firstRun.length, 5)
  assert.ok(firstRun.every(item => item.changed === true))
  assert.equal(statSync(mainExe).mode & 0o777, modeBefore, 'executable mode must stay intact')

  // Main and every helper must have unique UUIDs, all different from stock Electron.
  const allUuids = new Set()
  for (const file of [mainExe, ...helperPaths]) {
    const [slice] = readMachOUuids(readFileSync(file))
    assert.notEqual(slice.uuidString, formatUuid(STOCK_ELECTRON_UUID))
    assert.equal(allUuids.has(slice.uuidString), false, `duplicate LC_UUID on ${file}`)
    allUuids.add(slice.uuidString)
  }

  // Third-party Developer ID helper must remain untouched byte-for-byte.
  assert.ok(readFileSync(thirdPartyExe).equals(stockThirdParty))

  // Second afterPack run is idempotent.
  const secondRun = await afterPack(context, { info: () => {} })
  assert.ok(secondRun.every(item => item.changed === false))

  // patchMachOFile rejects non-Mach-O cleanly.
  const bogus = join(work, 'not-macho.bin')
  writeFileSync(bogus, 'plain text')
  await assert.rejects(patchMachOFile(bogus, { appId: 'io.github.fei2411.dsbot', binaryId: 'bogus' }), /Not a Mach-O binary/)

  // Windows and Linux builds are a no-op.
  assert.deepEqual(await afterPack({ electronPlatformName: 'win32', appOutDir: work, packager: context.packager }, { info: () => {} }), [])
  assert.deepEqual(await afterPack({ electronPlatformName: 'linux', appOutDir: work, packager: context.packager }, { info: () => {} }), [])
})

test('electron-builder wires afterPack before macOS code signing', () => {
  const yml = readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')
  assert.match(yml, /^afterPack: \.\/scripts\/after-pack\.mjs$/m)

  // Verify in the pinned app-builder-lib that emitAfterPack runs strictly before doSignAfterPack.
  const packagerSrc = readFileSync(new URL('../node_modules/app-builder-lib/out/platformPackager.js', import.meta.url), 'utf8')
  const afterPackIdx = packagerSrc.indexOf('await this.info.emitAfterPack(packContext)')
  const signIdx = packagerSrc.indexOf('await this.doSignAfterPack(')
  assert.ok(afterPackIdx > 0 && signIdx > afterPackIdx, 'emitAfterPack must run before doSignAfterPack')
})
