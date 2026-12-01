// electron-builder's afterPack hook: on macOS it runs after the .app bundle is assembled and
// BEFORE macOS code signing seals it, so patching Mach-O LC_UUID here produces a clean, validly
// signed bundle whose Local Network NECP identity never collides with other Electron apps (#2485).
import { join } from 'node:path'
import { collectMacAppExecutables, patchMachOFile } from './macho-uuid.mjs'

export async function afterPack(context, log = console) {
  const platform = context?.electronPlatformName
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
