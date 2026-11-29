import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LEGACY_PRODUCT_NAME, PRODUCT_NAME } from '../src/legacy.mjs'
import { cleanupWindowsUpdateArtifacts, DEFAULT_MIN_AGE_MS, isDsBotNsisTempDir, latestTreeMtimeMs } from '../src/update-cleanup.mjs'

const include = readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8')

function macro(name) {
  const body = new RegExp(`^!macro ${name}\\r?\\n([\\s\\S]*?)^!macroend`, 'm').exec(include)?.[1]
  assert.ok(body, `NSIS must define ${name}`)
  return body
}

function nsisFunction(name) {
  const escaped = name.replaceAll('.', '\\.')
  const body = new RegExp(`^\\s*Function ${escaped}\\r?\\n([\\s\\S]*?)^\\s*FunctionEnd`, 'm').exec(include)?.[1]
  assert.ok(body, `NSIS must define Function ${name}`)
  return body
}

function extractRecoveryPs1() {
  const body = macro('dsbArmRecovery')
  const writeLines = [...body.matchAll(/FileWrite \$R9 `([^`]*)`/gu)].map(match => match[1])
  assert.ok(writeLines.length >= 30, 'recovery script must be emitted line-by-line')
  for (const raw of writeLines) {
    // Strip valid NSIS escapes ($$, $\r, $\n) and compile-time ${...} defines; no bare $var may remain.
    const stripped = raw
      .replaceAll('$$', '')
      .replaceAll('$\\r', '')
      .replaceAll('$\\n', '')
      .replace(/\$\{[A-Z0-9_]+\}/gu, '')
    assert.doesNotMatch(stripped, /\$/u, `unescaped NSIS $ in FileWrite line: ${raw}`)
  }
  return writeLines
    .map(raw => raw
      .replaceAll('$$', '$')
      .replaceAll('$\\r', '\r')
      .replaceAll('$\\n', '\n')
      .replaceAll('${DSB_RECOVERY_REG_KEY}', 'Software\\DSBot\\UpdateRecovery')
      .replaceAll('${APP_EXECUTABLE_FILENAME}', `${PRODUCT_NAME}.exe`))
    .join('')
}

test('a silent Windows update acquires an exclusive lock and prepares a size-verified backup before the old uninstaller runs', () => {
  // electron-builder calls customInit from .onInit, before the install section runs.
  const body = macro('customInit')
  assert.match(body, /CreateFileW\(w R0, i 0x40000000, i 0, p 0, i 2, i 0x04000080, p 0\)/)
  assert.match(body, /\$\{Silent\}[\s\S]*\$\{isUpdated\}/)
  assert.match(body, /Push "\$\{DSB_ROLLBACK\}\\resources\\app\.asar"\s+Call dsbGetFileSize/)
  assert.match(body, /CopyFiles \/SILENT "\$INSTDIR\\\*" "\$\{DSB_ROLLBACK_STAGING\}"\s+IfErrors rollbackBackupFailed/)
  assert.match(body, /!insertmacro dsbSafeRemoveDir "\$\{DSB_ROLLBACK\}"\s+ClearErrors\s+Rename "\$\{DSB_ROLLBACK_STAGING\}" "\$\{DSB_ROLLBACK\}"\s+IfErrors rollbackBackupFailed/)
  assert.match(body, /!insertmacro dsbArmRecovery/)
})

test('a failed rollback backup cleans up staging safely and lets the silent update continue', () => {
  const body = macro('customInit')
  assert.doesNotMatch(body, /^\s*(?:Abort|Quit|SetErrorLevel)\b/im)
  assert.match(body, /rollbackBackupFailed:[\s\S]*?!insertmacro dsbSafeRemoveDir "\$\{DSB_ROLLBACK_STAGING\}"\s+rollbackBackupDone:\s+ClearErrors\s*$/)
})

test('a silent update backs up the legacy executable in the registered installation directory', () => {
  const body = macro('customInit')
  assert.ok(include.includes(`!define DSB_LEGACY_EXECUTABLE "${LEGACY_PRODUCT_NAME}.exe"`))
  assert.match(body, /StrCpy \$R8 "\$\{APP_EXECUTABLE_FILENAME\}"\s+\$\{IfNot\} \$\{FileExists\} "\$INSTDIR\\\$R8"\s+StrCpy \$R8 "\$\{DSB_LEGACY_EXECUTABLE\}"/)
  assert.match(body, /Push "\$INSTDIR\\\$R8"\s+Call dsbGetFileSize/)
  assert.match(body, /Push "\$\{DSB_ROLLBACK_STAGING\}\\\$R8"\s+Call dsbGetFileSize/)
})

test('installer.nsh uses reparse-point-safe recursive deletion everywhere and contains zero bare RMDir /r calls', () => {
  assert.doesNotMatch(include, /\bRMDir\s+\/r\b/i, 'bare RMDir /r traverses NTFS junctions/reparse points')

  const removeFn = nsisFunction('dsbSafeRemoveDir')
  assert.match(removeFn, /kernel32::GetFileAttributesW\(w R0\) i \.R1/)
  assert.match(removeFn, /IntOp \$R2 \$R1 & 0x400/)
  // Reparse point branch must unlink via non-recursive RMDir/Delete and never recurse.
  assert.match(removeFn, /IntOp \$R2 \$R1 & 0x400[\s\S]*?\$\{If\} \$R2 != 0[\s\S]*?RMDir "\$R0"[\s\S]*?Delete "\$R0"/)

  const clearFn = nsisFunction('dsbSafeClearDir')
  assert.match(clearFn, /kernel32::GetFileAttributesW\(w R0\) i \.R1/)
  assert.match(clearFn, /IntOp \$R2 \$R1 & 0x400/)
  assert.match(clearFn, /\$\{If\} \$R2 == 0\s+\$\{AndIf\} \$R5 != 0/)

  // Top-level ns*.tmp must be checked for reparse point attribute BEFORE inspecting markers inside it.
  const cleanupBody = macro('dsbCleanupStaleTempDirs')
  const attrIdx = cleanupBody.indexOf('GetFileAttributesW(w R2)')
  const reparseIdx = cleanupBody.indexOf('0x400')
  const markerIdx = cleanupBody.indexOf('${DSB_TEMP_MARKER}')
  assert.ok(attrIdx > 0 && reparseIdx > attrIdx && markerIdx > reparseIdx, 'must reject reparse points before inspecting markers inside ns*.tmp')
  assert.match(cleanupBody, /!insertmacro dsbSafeRemoveDir "\$R2"/)
})

test('customInstall marks Completed=1 only after non-empty verification and rolls back + Aborts on verification failure', () => {
  // electron-builder calls customInstall after installing files and writing registry entries.
  assert.doesNotMatch(macro('customInit'), /Rename "\$\{DSB_ROLLBACK\}" "\$\{DSB_ROLLBACK_STAGING\}"/)
  const body = macro('customInstall')
  assert.match(body, /IfFileExists "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" 0 dsbInstallVerifyFailed/)
  assert.match(body, /IfFileExists "\$INSTDIR\\resources\\app\.asar" 0 dsbInstallVerifyFailed/)
  assert.match(body, /Push "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"\s+Call dsbGetFileSize/)
  assert.match(body, /Push "\$INSTDIR\\resources\\app\.asar"\s+Call dsbGetFileSize/)

  // Completed=1 must be written AFTER verification and BEFORE rollback retirement.
  const completedIdx = body.indexOf('WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "Completed" "1"')
  const renameIdx = body.indexOf('Rename "${DSB_ROLLBACK}" "${DSB_ROLLBACK_STAGING}"')
  const disarmIdx = body.indexOf('DeleteRegValue HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"')
  assert.ok(completedIdx > 0 && renameIdx > completedIdx && disarmIdx > renameIdx)

  assert.match(body, /!insertmacro dsbSafeRemoveDir "\$\{DSB_ROLLBACK_STAGING\}"/)
  assert.match(body, /DeleteRegKey HKCU "\$\{DSB_RECOVERY_REG_KEY\}"/)
  assert.match(body, /Delete "\$\{DSB_RECOVERY_SCRIPT\}"/)
  assert.match(body, /!insertmacro dsbCleanupStaleTempDirs/)
  assert.match(body, /Call dsbReleaseInstallerLock/)

  // Verification failure must NOT fall through as success: must restore rollback, clean temp, and Abort non-zero.
  const failBlock = body.slice(body.indexOf('dsbInstallVerifyFailed:'))
  assert.match(failBlock, /Call dsbRestoreRollback/)
  assert.match(failBlock, /!insertmacro dsbCleanupStaleTempDirs/)
  assert.match(failBlock, /SetErrorLevel 1/)
  assert.match(failBlock, /\bAbort\b/)
})

test('dsbArmRecovery snapshots full uninstall metadata and writes a Completed-gated, reparse-safe recover.ps1', () => {
  const body = macro('dsbArmRecovery')
  assert.doesNotMatch(body, /^\s*(?:Abort|Quit|SetErrorLevel)\b/im)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "Completed" "0"/)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "InstallDir" "\$INSTDIR"/)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "RollbackDir" "\$\{DSB_ROLLBACK\}"/)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "Executable" "\$R7"/)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "InstallRegKey" "\$\{INSTALL_REGISTRY_KEY\}"/)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "UninstallRegKey" "\$\{UNINSTALL_REGISTRY_KEY\}"/)

  for (const field of ['UninstallString', 'QuietUninstallString', 'DisplayName', 'DisplayVersion', 'Publisher', 'DisplayIcon']) {
    assert.match(body, new RegExp(`ReadRegStr \\$R6 HKCU "\\$\\{UNINSTALL_REGISTRY_KEY\\}" "${field}"`))
    assert.match(body, new RegExp(`WriteRegStr HKCU "\\$\\{DSB_RECOVERY_REG_KEY\\}" "Snap${field}"`))
  }
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "SnapInstallLocation"/)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RUNONCE_KEY\}" "\$\{DSB_RUNONCE_VALUE\}" 'powershell\.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "\$\{DSB_RECOVERY_SCRIPT\}"'/)

  const ps1 = extractRecoveryPs1()
  const opens = (ps1.match(/\{/gu) ?? []).length
  const closes = (ps1.match(/\}/gu) ?? []).length
  assert.equal(opens, closes, 'recover.ps1 braces must balance')

  // P0 invariant: NEVER treat Test-Path on $inst as proof of a healthy install!
  // Only Completed == '1' skips rollback; otherwise unconditionally clear & restore $rb.
  assert.match(ps1, /\$ErrorActionPreference = 'Stop'/u)
  assert.match(ps1, /\$completed = \[string\]\$cfg\.Completed/u)
  assert.match(ps1, /if \(\$completed -eq '1'\)/u)
  assert.doesNotMatch(ps1, /Test-Path \(Join-Path \$inst/u, 'must never skip rollback based on file existence in $inst (truncated app.asar would fool Test-Path)')
  assert.match(ps1, /Remove-TreeSafe -Path \$inst -RemoveSelf \$false/u, 'must clear partial $inst files safely before restoring rollback')
  assert.match(ps1, /\[System\.IO\.FileAttributes\]::ReparsePoint/u, 'Remove-TreeSafe must guard against reparse points')
  assert.match(ps1, /\[System\.IO\.Directory\]::Delete\(\$Path, \$false\)/u, 'Remove-TreeSafe must unlink junctions non-recursively')
  assert.match(ps1, /Copy-Item -LiteralPath \$_\.FullName -Destination \$inst -Recurse -Force/u)
  assert.match(ps1, /\$instExe\.Length -eq \$rbExe\.Length.*\$instAsar\.Length -eq \$rbAsar\.Length/u, 'must verify restored file sizes match backup before retiring rollback')

  // P1-3 invariant: restore full install & uninstall registry metadata.
  for (const name of ['InstallLocation', 'UninstallString', 'QuietUninstallString', 'DisplayName', 'DisplayVersion', 'Publisher', 'DisplayIcon', 'NoModify', 'NoRepair']) {
    assert.match(ps1, new RegExp(`Set-ItemProperty -Path \\$(?:keyPath|uKeyPath) -Name '${name}'`, 'u'))
  }
  assert.match(ps1, /if \(\$ok\)\s*\{[\s\S]*?Remove-TreeSafe -Path \$rb -RemoveSelf \$true/u, 'must only retire rollback after verifying restored files')
})

test('customHeader defines installer-only unconditional rollback, registry restore, and .onInstFailed guarded by !ifndef BUILD_UNINSTALLER', () => {
  const header = macro('customHeader')
  assert.match(header, /!ifndef BUILD_UNINSTALLER[\s\S]*Function dsbRestoreRollback[\s\S]*Function \.onInstFailed[\s\S]*FunctionEnd[\s\S]*!endif/)

  const restoreFn = nsisFunction('dsbRestoreRollback')
  // P0 invariant: never skip rollback if $INSTDIR\resources\app.asar happens to exist (could be truncated).
  assert.doesNotMatch(restoreFn, /IfNot.*FileExists.*\$INSTDIR\\resources\\app\.asar/i)
  assert.match(restoreFn, /!insertmacro dsbSafeClearDir "\$INSTDIR"/)
  assert.match(restoreFn, /CopyFiles \/SILENT "\$\{DSB_ROLLBACK\}\\\*" "\$INSTDIR"/)
  assert.match(restoreFn, /\$\{If\} \$R4 == \$R6\s+\$\{AndIf\} \$R5 == \$R7/)
  assert.match(restoreFn, /Call dsbRestoreRegistry/)
  assert.match(restoreFn, /DeleteRegValue HKCU "\$\{DSB_RUNONCE_KEY\}" "\$\{DSB_RUNONCE_VALUE\}"/)

  const regFn = nsisFunction('dsbRestoreRegistry')
  for (const field of ['UninstallString', 'QuietUninstallString', 'DisplayName', 'DisplayVersion', 'Publisher', 'DisplayIcon']) {
    assert.match(regFn, new RegExp(`ReadRegStr \\$R0 HKCU "\\$\\{DSB_RECOVERY_REG_KEY\\}" "Snap${field}"`))
    assert.match(regFn, new RegExp(`WriteRegStr HKCU "\\$\\{UNINSTALL_REGISTRY_KEY\\}" "${field}"`))
  }
  assert.match(regFn, /WriteRegStr HKCU "\$\{INSTALL_REGISTRY_KEY\}" "InstallLocation"/)

  const failedFn = nsisFunction('.onInstFailed')
  assert.match(failedFn, /Call dsbRestoreRollback/)
  assert.match(failedFn, /!insertmacro dsbCleanupStaleTempDirs/)
  assert.match(failedFn, /Call dsbReleaseInstallerLock/)
})

test('cleanupWindowsUpdateArtifacts uses a generous threshold, checks deep subtree mtimes, and honors active installer lock', async (t) => {
  assert.ok(DEFAULT_MIN_AGE_MS >= 60 * 60_000, 'default stale threshold must be at least 60 minutes')

  const work = mkdtempSync(join(tmpdir(), 'dsb-win-cleanup-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))

  const tempDir = join(work, 'temp')
  const localAppData = join(work, 'local')
  mkdirSync(tempDir, { recursive: true })
  mkdirSync(join(localAppData, 'dsbot-updater', 'rollback', 'resources'), { recursive: true })
  mkdirSync(join(localAppData, 'dsbot-updater', 'rollback-staging', 'resources'), { recursive: true })

  const now = Date.now()
  const oldDate = new Date(now - 2 * 60 * 60_000) // 2 hours ago
  const freshDate = new Date(now - 60_000) // 1 minute ago

  const makeTemp = (name, relFile, dirMtime, fileMtime = dirMtime) => {
    const dir = join(tempDir, name)
    mkdirSync(dir, { recursive: true })
    if (relFile) {
      const target = join(dir, relFile)
      const parent = join(target, '..')
      mkdirSync(parent, { recursive: true })
      writeFileSync(target, 'x')
      utimesSync(target, fileMtime, fileMtime)
      if (parent !== dir) utimesSync(parent, fileMtime, fileMtime)
    }
    utimesSync(dir, dirMtime, dirMtime)
    return dir
  }

  const agedMarker = makeTemp('ns1111.tmp', '.dsbot-installer', oldDate)
  const agedExtracted = makeTemp('ns2222.tmp', join('7z-out', `${PRODUCT_NAME}.exe`), oldDate)
  const agedLegacy = makeTemp('ns3333.tmp', join('old-install', `${LEGACY_PRODUCT_NAME}.exe`), oldDate)
  const freshDsBot = makeTemp('ns4444.tmp', '.dsbot-installer', freshDate)
  // P2-1 regression test: top-level folder is 2h old, but deep extraction inside 7z-out/resources/app.asar is fresh!
  const slowActiveExtract = makeTemp('ns8888.tmp', join('7z-out', `${PRODUCT_NAME}.exe`), oldDate, oldDate)
  mkdirSync(join(slowActiveExtract, '7z-out', 'resources'), { recursive: true })
  writeFileSync(join(slowActiveExtract, '7z-out', 'resources', 'app.asar'), 'extracting...')
  utimesSync(join(slowActiveExtract, '7z-out', 'resources', 'app.asar'), freshDate, freshDate)
  utimesSync(join(slowActiveExtract, '7z-out', 'resources'), oldDate, oldDate)
  utimesSync(join(slowActiveExtract, '7z-out'), oldDate, oldDate)
  utimesSync(slowActiveExtract, oldDate, oldDate)

  const foreignNsis = makeTemp('ns5555.tmp', join('7z-out', 'OtherApp.exe'), oldDate)
  const regularFile = join(tempDir, 'ns6666.tmp')
  writeFileSync(regularFile, '')
  utimesSync(regularFile, oldDate, oldDate)

  // A symlink named ns7777.tmp pointing to an external dir must never be followed or deleted.
  const externalTarget = join(work, 'do-not-delete')
  mkdirSync(externalTarget, { recursive: true })
  writeFileSync(join(externalTarget, '.dsbot-installer'), 'x')
  const linkPath = join(tempDir, 'ns7777.tmp')
  symlinkSync(externalTarget, linkPath, 'dir')

  // Age rollback-staging (and its children) and keep rollback intact.
  const stagingDir = join(localAppData, 'dsbot-updater', 'rollback-staging')
  writeFileSync(join(stagingDir, 'resources', 'app.asar'), 'old')
  utimesSync(join(stagingDir, 'resources', 'app.asar'), oldDate, oldDate)
  utimesSync(join(stagingDir, 'resources'), oldDate, oldDate)
  utimesSync(stagingDir, oldDate, oldDate)
  const rollbackDir = join(localAppData, 'dsbot-updater', 'rollback')
  writeFileSync(join(rollbackDir, 'resources', 'app.asar'), 'ok')
  utimesSync(rollbackDir, oldDate, oldDate)

  assert.equal(isDsBotNsisTempDir(agedMarker), true)
  assert.equal(isDsBotNsisTempDir(agedExtracted), true)
  assert.equal(isDsBotNsisTempDir(agedLegacy), true)
  assert.equal(isDsBotNsisTempDir(foreignNsis), false)
  assert.ok(await latestTreeMtimeMs(slowActiveExtract) >= freshDate.getTime() - 1000)

  // 1) When an active installer holds installer.lock (EBUSY), nothing may be removed.
  const lockPath = join(localAppData, 'dsbot-updater', 'installer.lock')
  writeFileSync(lockPath, '')
  utimesSync(lockPath, oldDate, oldDate)
  const lockedResult = await cleanupWindowsUpdateArtifacts({
    tempDir,
    localAppData,
    now,
    openFile: async () => {
      const error = new Error('resource busy')
      error.code = 'EBUSY'
      throw error
    },
    log: { info() {}, warn() {} },
  })
  assert.equal(lockedResult.skippedActiveInstaller, true)
  assert.deepEqual(lockedResult.removedTempDirs, [])
  assert.equal(lockedResult.removedStaging, false)
  assert.equal(existsSync(agedMarker), true)

  // 2) When installer.lock is recently touched (even if unlocked), skip cleanup.
  utimesSync(lockPath, freshDate, freshDate)
  const freshLockResult = await cleanupWindowsUpdateArtifacts({
    tempDir,
    localAppData,
    now,
    log: { info() {}, warn() {} },
  })
  assert.equal(freshLockResult.skippedActiveInstaller, true)
  assert.equal(existsSync(agedMarker), true)

  // 3) When isInstallerActive reports true, skip cleanup.
  const activeHookResult = await cleanupWindowsUpdateArtifacts({
    tempDir,
    localAppData,
    now,
    isInstallerActive: () => true,
    log: { info() {}, warn() {} },
  })
  assert.equal(activeHookResult.skippedActiveInstaller, true)
  assert.equal(existsSync(agedMarker), true)

  // 4) Once installer.lock is aged & unlocked (orphaned by power cut), stale cleanup runs
  //    while STILL preserving slowActiveExtract (fresh deep file) and freshDsBot.
  utimesSync(lockPath, oldDate, oldDate)
  const logs = []
  const result = await cleanupWindowsUpdateArtifacts({
    tempDir,
    localAppData,
    now,
    log: { info: line => logs.push(line), warn: line => logs.push(line) },
  })

  assert.equal(result.skippedActiveInstaller, false)
  assert.equal(existsSync(lockPath), false, 'aged unlocked installer.lock should be retired')
  assert.deepEqual([...result.removedTempDirs].sort(), [agedMarker, agedExtracted, agedLegacy].sort())
  assert.equal(result.removedStaging, true)
  assert.equal(existsSync(agedMarker), false)
  assert.equal(existsSync(agedExtracted), false)
  assert.equal(existsSync(agedLegacy), false)
  assert.equal(existsSync(freshDsBot), true, 'fresh DS Bot temp dir may belong to an active installer')
  assert.equal(existsSync(slowActiveExtract), true, 'dir with fresh deep 7z-out/resources/app.asar must never be deleted')
  assert.equal(existsSync(foreignNsis), true, 'other apps ns*.tmp must never be removed')
  assert.equal(existsSync(regularFile), true)
  assert.equal(existsSync(externalTarget), true, 'symlink target must never be removed')
  assert.equal(existsSync(stagingDir), false)
  assert.equal(existsSync(rollbackDir), true, 'valid rollback copy must never be touched by startup cleanup')
  assert.equal(logs.length, 1)

  // 5) rollback-staging with an aged top-level dir but a fresh deep child must NOT be deleted.
  mkdirSync(join(stagingDir, 'resources'), { recursive: true })
  writeFileSync(join(stagingDir, 'resources', 'app.asar'), 'copying')
  utimesSync(join(stagingDir, 'resources', 'app.asar'), freshDate, freshDate)
  utimesSync(join(stagingDir, 'resources'), oldDate, oldDate)
  utimesSync(stagingDir, oldDate, oldDate)
  const freshStagingResult = await cleanupWindowsUpdateArtifacts({
    tempDir,
    localAppData,
    now,
    log: { info() {}, warn() {} },
  })
  assert.equal(freshStagingResult.removedStaging, false)
  assert.equal(existsSync(stagingDir), true, 'rollback-staging with fresh deep file must not be removed')
})
