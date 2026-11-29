// electron-builder's afterPack hook:
// - macOS: runs after the .app bundle is assembled and BEFORE macOS code signing seals it,
//   so patching Mach-O LC_UUID here produces a clean, validly signed bundle whose Local Network
//   NECP identity never collides with other Electron apps (#2485).
// - Windows: writes a flat ASCII size manifest (`resources/dsb-install-manifest.txt`) of key
//   runtime files and refreshes it after resource-editing / code signing (`afterSign`) so the
//   NSIS installer can detect truncated payloads or missing runtime files (#2428).
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectMacAppExecutables, patchMachOFile } from './macho-uuid.mjs'

export const WINDOWS_INSTALL_MANIFEST_REL = 'resources/dsb-install-manifest.txt'

const WINDOWS_CRITICAL_RUNTIME_FILES = [
  'resources/app.asar',
  'icudtl.dat',
  'v8_context_snapshot.bin',
  'snapshot_blob.bin',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'resources.pak',
  'ffmpeg.dll',
]

export function writeWindowsInstallManifest(context, log = console) {
  const appOutDir = context?.appOutDir
  if (typeof appOutDir !== 'string' || appOutDir.trim() === '') {
    throw new Error('afterPack: missing appOutDir for Windows install manifest')
  }
  const appInfo = context.packager?.appInfo
  const productFilename = appInfo?.productFilename ?? appInfo?.productName
  if (typeof productFilename !== 'string' || productFilename.trim() === '') {
    throw new Error('afterPack: missing productFilename for Windows install manifest')
  }

  const candidates = [`${productFilename}.exe`, ...WINDOWS_CRITICAL_RUNTIME_FILES]
  const entries = []
  for (const relPath of candidates) {
    let stat
    try {
      stat = statSync(join(appOutDir, relPath))
    } catch {
      continue
    }
    if (!stat.isFile() || stat.size <= 0) continue
    entries.push({ path: relPath.replaceAll('/', '\\'), size: stat.size })
  }
  if (entries.length === 0) return []

  mkdirSync(join(appOutDir, 'resources'), { recursive: true })
  const content = `${entries.map(entry => `${String(entry.size)}|${entry.path}`).join('\r\n')}\r\n`
  writeFileSync(join(appOutDir, WINDOWS_INSTALL_MANIFEST_REL), content, 'ascii')
  log.info?.(`afterPack: wrote ${WINDOWS_INSTALL_MANIFEST_REL} (${String(entries.length)} entries)`)
  return entries
}

export async function afterPack(context, log = console) {
  const platform = context?.electronPlatformName
  if (platform === 'win32') {
    const entries = writeWindowsInstallManifest(context, log)
    const emitter = context.packager?.info?.eventEmitter
    if (entries.length > 0 && typeof emitter?.on === 'function') {
      const targetOutDir = context.appOutDir
      const refreshAfterSign = (signContext) => {
        if (signContext?.electronPlatformName !== 'win32') return
        if (signContext.appOutDir !== targetOutDir) return
        emitter.off?.('afterSign', refreshAfterSign)
        writeWindowsInstallManifest(signContext, log)
      }
      emitter.on('afterSign', refreshAfterSign)
    }
    return entries
  }
  if (platform !== 'darwin' && platform !== 'mas') return []

  const appInfo = context.packager?.appInfo
  const appId = appInfo?.id ?? context.packager?.config?.appId
  const productFilename = appInfo?.productFilename ?? appInfo?.productName
  if (typeof appId !== 'string' || appId.trim() === '') {
    throw new Error('afterPack: missing appId for macOS LC_UUID patching')
  }
  if (typeof productFilename !== 'string' || productFilename.trim() === '') {
    throw new Error('afterPack: missing productFilename for macOS LC_UUID patching')
  }

  const appPath = join(context.appOutDir, `${productFilename}.app`)
  const executables = collectMacAppExecutables(appPath, productFilename)
  const results = []
  for (const { filePath, binaryId } of executables) {
    const result = await patchMachOFile(filePath, { appId, binaryId })
    results.push({ binaryId, ...result })
    const summary = result.patches.map(p => `${p.previous} -> ${p.next}`).join(', ')
    log.info(`afterPack: ${result.changed ? 'patched' : 'verified'} LC_UUID for ${binaryId} (${summary})`)
  }
  return results
}

export default afterPack
