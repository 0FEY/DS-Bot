import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { afterPack, WINDOWS_INSTALL_MANIFEST_REL } from '../scripts/after-pack.mjs'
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
  assert.ok(writeLines.length >= 40, 'recovery script must be emitted line-by-line')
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
      .replaceAll('${DSB_RUNONCE_KEY}', 'Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce')
      .replaceAll('${DSB_RUNONCE_VALUE}', '!DSBotUpdateRecovery')
      .replaceAll('${DSB_INSTALL_MANIFEST}', 'resources\\dsb-install-manifest.txt')
      .replaceAll('${APP_EXECUTABLE_FILENAME}', `${PRODUCT_NAME}.exe`))
    .join('')
}

test('a silent Windows update acquires exclusive locks and prepares a size-verified backup before the old uninstaller runs', () => {
  // electron-builder calls customInit from .onInit, before the install section runs.
  const body = macro('customInit')
  assert.match(body, /CreateFileW\(w R0, i 0x40000000, i 0, p 0, i 2, i 0x04000080, p 0\)/)
  assert.match(body, /StrCpy \$R0 "\$PLUGINSDIR\\installer\.lock"\s+System::Call 'kernel32::CreateFileW\(w R0, i 0x40000000, i 0, p 0, i 2, i 0x04000080, p 0\) p \.r0'/)
  assert.match(body, /\$\{Silent\}[\s\S]*\$\{isUpdated\}/)
  assert.match(body, /Push "\$\{DSB_ROLLBACK\}\\resources\\app\.asar"\s+Call dsbGetFileSize/)
  assert.match(body, /CopyFiles \/SILENT "\$INSTDIR\\\*" "\$\{DSB_ROLLBACK_STAGING\}"\s+IfErrors rollbackBackupFailed/)
  assert.match(body, /!insertmacro dsbSafeRemoveDir "\$\{DSB_ROLLBACK\}"\s+ClearErrors\s+Rename "\$\{DSB_ROLLBACK_STAGING\}" "\$\{DSB_ROLLBACK\}"\s+IfErrors rollbackBackupFailed/)
  assert.match(body, /!insertmacro dsbArmRecovery\s+\$\{If\} \$dsbRecoveryArmed != "1"\s+Goto rollbackBackupFailed/)
})

test('a failed backup, unreadable registered old install, or recovery registration ABORTS a silent update BEFORE uninstallOldVersion runs (R2 P0 & P1-1)', () => {
  const initBody = macro('customInit')
  const failBlock = initBody.slice(initBody.indexOf('rollbackBackupFailed:'))
  assert.match(failBlock, /!insertmacro dsbSafeRemoveDir "\$\{DSB_ROLLBACK_STAGING\}"/)
  assert.match(failBlock, /\$\{If\} \$dsbRollbackPreexisted != "1"\s+!insertmacro dsbSafeRemoveDir "\$\{DSB_ROLLBACK\}"/)
  assert.match(failBlock, /Delete "\$PLUGINSDIR\\\$\{DSB_TEMP_MARKER\}"/)
  assert.match(failBlock, /\$\{If\} \$\{Silent\}[\s\S]*?Call dsbReleaseInstallerLock\s+SetErrorLevel 1\s+Abort\s+\$\{EndIf\}/)

  // R2 final P0 & R2c P1-2: if no pre-existing rollback exists and old file sizes read as 0 (locked/unreadable),
  // a registered (per-user HKCU OR per-machine HKLM) or on-disk old install must abort via rollbackBackupFailed
  // BEFORE uninstallOldVersion.
  assert.match(
    initBody,
    /\$\{Else\}[\s\S]*?ReadRegStr \$R3 HKCU "\$\{UNINSTALL_REGISTRY_KEY\}" "UninstallString"[\s\S]*?ReadRegStr \$R3 HKCU "\$\{UNINSTALL_REGISTRY_KEY\}" "QuietUninstallString"[\s\S]*?ReadRegStr \$R3 HKCU "\$\{INSTALL_REGISTRY_KEY\}" "InstallLocation"[\s\S]*?ReadRegStr \$R3 HKLM "\$\{UNINSTALL_REGISTRY_KEY\}" "UninstallString"[\s\S]*?ReadRegStr \$R3 HKLM "\$\{UNINSTALL_REGISTRY_KEY\}" "QuietUninstallString"[\s\S]*?ReadRegStr \$R3 HKLM "\$\{INSTALL_REGISTRY_KEY\}" "InstallLocation"[\s\S]*?\$\{FileExists\} "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"[\s\S]*?\$\{OrIf\} \$\{FileExists\} "\$INSTDIR\\\$\{DSB_LEGACY_EXECUTABLE\}"[\s\S]*?\$\{OrIf\} \$\{FileExists\} "\$INSTDIR\\resources\\app\.asar"[\s\S]*?\$\{If\} \$R2 == "1"\s+Goto rollbackBackupFailed\s+\$\{EndIf\}\s+\$\{EndIf\}/,
  )

  // R2 final P1-1, R2c P1-1 & R2d P1-1/P1-2: dsbArmRecovery must validate prior armed recovery
  // (including SnapComplete == "1" and dsbValidateTargetDir on InstallDir) and reuse it directly
  // without mutating InstallDir, Snap*, recover.ps1, or RunOnce in place, while syncing $INSTDIR.
  // Fresh arming must commit recover.ps1 atomically via recover.ps1.tmp + MoveFileExW BEFORE writing
  // UpdateRecovery & Snap*, track write errors across EVERY WriteRegStr without clearing unchecked
  // errors, write SnapComplete=1 only after zero write errors, gate RunOnce behind SnapComplete=1,
  // and NEVER delete a pre-existing valid recovery path.
  assert.ok(include.includes('!define DSB_RECOVERY_SCRIPT_TMP "${DSB_UPDATER_DIR}\\recover.ps1.tmp"'))
  const armBody = macro('dsbArmRecovery')
  assert.match(armBody, /StrCpy \$dsbRecoveryArmed "0"\s+StrCpy \$dsbHadPriorRecovery "0"/)
  assert.match(
    armBody,
    /ReadRegStr \$R6 HKCU "\$\{DSB_RUNONCE_KEY\}" "\$\{DSB_RUNONCE_VALUE\}"\s+\$\{If\} \$R6 != ""\s+\$\{AndIf\} \$\{FileExists\} "\$\{DSB_RECOVERY_SCRIPT\}"[\s\S]*?Push "\$\{DSB_RECOVERY_SCRIPT\}"\s+Call dsbGetFileSize[\s\S]*?ReadRegStr \$R6 HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "Completed"\s+\$\{If\} \$R6 == "0"\s+ReadRegStr \$R6 HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "SnapComplete"\s+\$\{If\} \$R6 == "1"\s+ReadRegStr \$dsbRestoreTarget HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "InstallDir"[\s\S]*?Push "\$dsbRestoreTarget"\s+Call dsbValidateTargetDir\s+Pop \$R6\s+\$\{If\} \$R6 == "1"\s+ReadRegStr \$R6 HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "RollbackDir"\s+\$\{If\} \$R6 == "\$\{DSB_ROLLBACK\}"[\s\S]*?ReadRegStr \$R6 HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "Executable"[\s\S]*?Push "\$\{DSB_ROLLBACK\}\\\$R6"\s+Call dsbGetFileSize[\s\S]*?StrCpy \$dsbHadPriorRecovery "1"/,
  )
  // Valid prior recovery must short-circuit into syncing $INSTDIR and setting $dsbRecoveryArmed "1" BEFORE any writes.
  assert.match(armBody, /\$\{If\} \$dsbHadPriorRecovery == "1"\s+StrCpy \$INSTDIR "\$dsbRestoreTarget"\s+StrCpy \$dsbRecoveryArmed "1"\s+\$\{Else\}/)
  const reuseElseIdx = armBody.indexOf('${If} $dsbHadPriorRecovery == "1"')
  const moveIdx = armBody.indexOf("System::Call 'kernel32::MoveFileExW(w R6, w R7, i 0x9) i .R9'")
  const snapInitIdx = armBody.indexOf('WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapComplete" "0"')
  const installDirWriteIdx = armBody.indexOf('WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "InstallDir"')
  const snapWriteIdx = armBody.indexOf('WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapUninstallString"')
  const snapCompleteIdx = armBody.indexOf('WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapComplete" "1"')
  const runOnceWriteIdx = armBody.indexOf('WriteRegStr HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"')
  assert.ok(
    reuseElseIdx > 0 &&
      moveIdx > reuseElseIdx &&
      snapInitIdx > moveIdx &&
      installDirWriteIdx > snapInitIdx &&
      snapWriteIdx > installDirWriteIdx &&
      snapCompleteIdx > snapWriteIdx &&
      runOnceWriteIdx > snapCompleteIdx,
    'fresh arming must run only in ${Else} after prior-recovery reuse, committing recover.ps1 before UpdateRecovery/Snap*, writing SnapComplete=1 after all Snap* writes, and activating RunOnce last',
  )
  // R2e/R2f/R2g P1-1 & P1-2 invariants: fresh arming must delete any stale !DSBotUpdateRecovery
  // RunOnce value FIRST via Win32 RegDeleteKeyValueW and check its exact LSTATUS return code
  // (proceeding ONLY on ERROR_SUCCESS=0 or ERROR_FILE_NOT_FOUND=2, aborting on ACCESS_DENIED
  // or any other error), then trim + validate $INSTDIR via dsbValidateTargetDir before any writes.
  assert.match(
    armBody,
    /\$\{Else\}\s+StrCpy \$dsbRestoreTarget ""[\s\S]*?Push \$R7\s+StrCpy \$R6 "\$\{DSB_RUNONCE_KEY\}"\s+StrCpy \$R7 "\$\{DSB_RUNONCE_VALUE\}"\s+StrCpy \$R5 "-1"\s+System::Call 'advapi32::RegDeleteKeyValueW\(p 0x80000001, w R6, w R7\) i \.R5'\s+Pop \$R7\s+\$\{If\} \$R5 == "0"\s+\$\{OrIf\} \$R5 == "2"[\s\S]*?StrCpy \$R6 "\$INSTDIR"[\s\S]*?Push "\$R6"\s+Call dsbValidateTargetDir\s+Pop \$R6\s+\$\{Else\}[\s\S]*?StrCpy \$R6 "0"\s+\$\{EndIf\}\s+\$\{If\} \$R6 == "1"\s+ClearErrors\s+CreateDirectory "\$\{DSB_UPDATER_DIR\}"/,
    'fresh arming must delete stale RunOnce via RegDeleteKeyValueW checking ERROR_SUCCESS/ERROR_FILE_NOT_FOUND, then validate trimmed $INSTDIR before any writes',
  )
  // recover.ps1 must also gate install-directory restore on SnapComplete == '1' before clearing $inst.
  const snapGateIdx = armBody.indexOf("if ([string]$$cfg.SnapComplete -ne '1') { exit 0 }")
  const removeTreeCallIdx = armBody.indexOf('Remove-TreeSafe -Path $$inst -RemoveSelf $$false')
  assert.ok(
    snapGateIdx > 0 && removeTreeCallIdx > snapGateIdx,
    'recover.ps1 must verify SnapComplete == 1 before clearing or restoring $inst',
  )
  const staleRunOnceDeleteIdx = armBody.indexOf("System::Call 'advapi32::RegDeleteKeyValueW(p 0x80000001, w R6, w R7) i .R5'")
  assert.ok(
    staleRunOnceDeleteIdx > reuseElseIdx && staleRunOnceDeleteIdx < moveIdx && staleRunOnceDeleteIdx < snapInitIdx,
    'stale RunOnce deletion must run inside the fresh-arm ${Else} before recover.ps1 publication and SnapComplete "0"',
  )
  assert.match(armBody, /FileOpen \$R9 "\$\{DSB_RECOVERY_SCRIPT_TMP\}" w/)
  assert.doesNotMatch(armBody, /FileOpen\s+\$R9\s+"\$\{DSB_RECOVERY_SCRIPT\}"/)
  assert.match(
    armBody,
    /Push "\$\{DSB_RECOVERY_SCRIPT_TMP\}"\s+Call dsbGetFileSize\s+Pop \$R6\s+\$\{If\} \$R6 != 0\s+Push \$R7\s+StrCpy \$R6 "\$\{DSB_RECOVERY_SCRIPT_TMP\}"\s+StrCpy \$R7 "\$\{DSB_RECOVERY_SCRIPT\}"\s+StrCpy \$R9 "0"\s+System::Call 'kernel32::MoveFileExW\(w R6, w R7, i 0x9\) i \.R9'\s+Pop \$R7\s+\$\{If\} \$R9 != ""\s+\$\{AndIf\} \$R9 != "0"\s+\$\{AndIf\} \$\{FileExists\} "\$\{DSB_RECOVERY_SCRIPT\}"/,
  )
  // R2d P1-2 invariant: every Snap* WriteRegStr must be checked for ${Errors} immediately without
  // ever clearing ${Errors} after an unchecked WriteRegStr, and SnapComplete=1 must succeed before RunOnce.
  const regArmSection = armBody.slice(snapInitIdx, runOnceWriteIdx)
  assert.doesNotMatch(
    regArmSection,
    /WriteRegStr[^\n]*\r?\n\s*ClearErrors/,
    'must never ClearErrors immediately after WriteRegStr without checking ${Errors} first',
  )
  for (const snapField of [
    'SnapUninstallString',
    'SnapQuietUninstallString',
    'SnapDisplayName',
    'SnapDisplayVersion',
    'SnapPublisher',
    'SnapDisplayIcon',
    'SnapInstallLocation',
    'SnapKeepShortcuts',
    'SnapShortcutName',
    'SnapMenuDirectory',
  ]) {
    assert.match(
      regArmSection,
      new RegExp(`ClearErrors\\s+WriteRegStr HKCU "\\$\\{DSB_RECOVERY_REG_KEY\\}" "${snapField}"[^\\n]*\\s+\\$\\{If\\} \\$\\{Errors\\}\\s+StrCpy \\$R9 "1"\\s+\\$\\{EndIf\\}`),
      `${snapField} write must check \${Errors} and record failure in $R9`,
    )
  }
  assert.match(
    armBody,
    /\$\{If\} \$R9 == "0"\s+ClearErrors\s+WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "SnapComplete" "1"\s+\$\{IfNot\} \$\{Errors\}\s+ClearErrors\s+WriteRegStr HKCU "\$\{DSB_RUNONCE_KEY\}" "\$\{DSB_RUNONCE_VALUE\}" 'powershell\.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "\$\{DSB_RECOVERY_SCRIPT\}"'\s+\$\{IfNot\} \$\{Errors\}\s+StrCpy \$dsbRecoveryArmed "1"/,
  )
  assert.match(
    armBody,
    /\$\{If\} \$dsbRecoveryArmed != "1"\s+Delete "\$\{DSB_RECOVERY_SCRIPT_TMP\}"\s+\$\{If\} \$dsbHadPriorRecovery != "1"\s+DeleteRegValue HKCU "\$\{DSB_RUNONCE_KEY\}" "\$\{DSB_RUNONCE_VALUE\}"\s+DeleteRegKey HKCU "\$\{DSB_RECOVERY_REG_KEY\}"\s+Delete "\$\{DSB_RECOVERY_SCRIPT\}"\s+\$\{EndIf\}\s+\$\{EndIf\}/,
  )
})

test('a silent update backs up the legacy executable in the registered installation directory', () => {
  const body = macro('customInit')
  assert.ok(include.includes(`!define DSB_LEGACY_EXECUTABLE "${LEGACY_PRODUCT_NAME}.exe"`))
  assert.match(body, /StrCpy \$R8 "\$\{APP_EXECUTABLE_FILENAME\}"\s+\$\{IfNot\} \$\{FileExists\} "\$INSTDIR\\\$R8"\s+StrCpy \$R8 "\$\{DSB_LEGACY_EXECUTABLE\}"/)
  assert.match(body, /Push "\$INSTDIR\\\$R8"\s+Call dsbGetFileSize/)
  assert.match(body, /Push "\$\{DSB_ROLLBACK_STAGING\}\\\$R8"\s+Call dsbGetFileSize/)
})

test('afterPack generates a Windows ASCII size manifest for existing critical files and refreshes it after signing (R2 P1-1)', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsb-win-manifest-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))

  mkdirSync(join(work, 'resources'), { recursive: true })
  writeFileSync(join(work, `${PRODUCT_NAME}.exe`), Buffer.alloc(4096, 0x4d))
  writeFileSync(join(work, 'resources', 'app.asar'), Buffer.alloc(16384, 0x41))
  writeFileSync(join(work, 'icudtl.dat'), Buffer.alloc(2048, 0x49))
  writeFileSync(join(work, 'v8_context_snapshot.bin'), Buffer.alloc(1024, 0x56))
  // Deliberately omit snapshot_blob.bin and leave ffmpeg.dll absent so we assert only existing files are listed.

  const listeners = new Map()
  const eventEmitter = {
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
    off(event, fn) {
      listeners.set(event, (listeners.get(event) ?? []).filter(item => item !== fn))
    },
    async emit(event, payload) {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        await fn(payload)
      }
    },
  }

  const context = {
    electronPlatformName: 'win32',
    appOutDir: work,
    packager: {
      appInfo: { productFilename: PRODUCT_NAME },
      info: { eventEmitter },
    },
  }

  const logs = []
  const entries = await afterPack(context, { info: line => logs.push(line) })
  assert.deepEqual(entries, [
    { path: `${PRODUCT_NAME}.exe`, size: 4096 },
    { path: 'resources\\app.asar', size: 16384 },
    { path: 'icudtl.dat', size: 2048 },
    { path: 'v8_context_snapshot.bin', size: 1024 },
  ])

  const manifestPath = join(work, WINDOWS_INSTALL_MANIFEST_REL)
  assert.equal(existsSync(manifestPath), true)
  const initialRaw = readFileSync(manifestPath, 'ascii')
  assert.equal(
    initialRaw,
    `4096|${PRODUCT_NAME}.exe\r\n16384|resources\\app.asar\r\n2048|icudtl.dat\r\n1024|v8_context_snapshot.bin\r\n`,
  )
  assert.doesNotMatch(initialRaw, /snapshot_blob\.bin|ffmpeg\.dll/)
  assert.equal(logs.length, 1)

  // Simulate electron-builder WinPackager editWindowsResources + Authenticode signing mutating DS Bot.exe after afterPack.
  writeFileSync(join(work, `${PRODUCT_NAME}.exe`), Buffer.alloc(4608, 0x4d))
  await eventEmitter.emit('afterSign', context)
  const refreshedRaw = readFileSync(manifestPath, 'ascii')
  assert.equal(
    refreshedRaw,
    `4608|${PRODUCT_NAME}.exe\r\n16384|resources\\app.asar\r\n2048|icudtl.dat\r\n1024|v8_context_snapshot.bin\r\n`,
  )
  // Listener must be one-shot so subsequent builds do not accumulate stale listeners.
  assert.equal((listeners.get('afterSign') ?? []).length, 0)
})

test('installer.nsh uses reparse-point-safe recursive deletion, aborts on reparse-point root, and respects sibling installer.lock (R2 P1-3 & P2)', () => {
  assert.doesNotMatch(include, /\bRMDir\s+\/r\b/i, 'bare RMDir /r traverses NTFS junctions/reparse points')

  const removeFn = nsisFunction('dsbSafeRemoveDir')
  assert.match(removeFn, /kernel32::GetFileAttributesW\(w R0\) i \.R1/)
  assert.match(removeFn, /IntOp \$R2 \$R1 & 0x400/)
  assert.match(removeFn, /IntOp \$R2 \$R1 & 0x400[\s\S]*?\$\{If\} \$R2 != 0[\s\S]*?RMDir "\$R0"[\s\S]*?Delete "\$R0"/)

  // R2 P1-3, final P1-2 & R2c P2: dsbSafeClearDir must reject reparse-point roots, non-empty directories,
  // inaccessible directories, and mid-enumeration FindNextFileW I/O errors by verifying Win32
  // ERROR_NO_MORE_FILES (18) via FindFirstFileW/FindNextFileW (?e) and freeing WIN32_FIND_DATAW on all paths.
  const clearFn = nsisFunction('dsbSafeClearDir')
  assert.match(clearFn, /StrCpy \$R6 "0"/)
  assert.match(clearFn, /kernel32::GetFileAttributesW\(w R0\) i \.R1 \?e/)
  assert.match(clearFn, /IntOp \$R2 \$R1 & 0x400/)
  assert.match(clearFn, /\$\{If\} \$R2 == 0\s+\$\{AndIf\} \$R5 != 0/)
  assert.doesNotMatch(clearFn, /StrCpy \$R6 "1"\s+ClearErrors\s+FindFirst/, 'must never optimistically assume empty before enumeration succeeds')
  assert.match(
    clearFn,
    /System::Alloc 592\s+Pop \$R7\s+\$\{If\} \$R7 != ""\s+\$\{AndIf\} \$R7 != "0"[\s\S]*?System::Call 'kernel32::FindFirstFileW\(w R8, p R7\) p \.R3 \?e'\s+Pop \$R9\s+\$\{If\} \$R3 != ""\s+\$\{AndIf\} \$R3 != "0"\s+\$\{AndIf\} \$R3 != "-1"[\s\S]*?System::Call '\*\$R7\(i, i, i, i, i, i, i, i, i, i, i, &w260\.R4\)'[\s\S]*?System::Call 'kernel32::FindNextFileW\(p R3, p R7\) i \.R1 \?e'\s+Pop \$R8\s+\$\{If\} \$R1 == 0\s+\$\{OrIf\} \$R1 == ""\s+\$\{If\} \$R1 == 0\s+\$\{AndIf\} \$R8 == 18\s+StrCpy \$R9 "1"\s+\$\{EndIf\}\s+\$\{ExitDo\}\s+\$\{EndIf\}\s+\$\{Loop\}\s+System::Call 'kernel32::FindClose\(p R3\)'\s+\$\{If\} \$R5 == "1"\s+\$\{AndIf\} \$R2 == "0"\s+\$\{AndIf\} \$R9 == "1"\s+StrCpy \$R6 "1"\s+\$\{EndIf\}\s+\$\{EndIf\}\s+System::Free \$R7\s+\$\{EndIf\}/,
  )
  assert.match(clearFn, /StrCpy \$R0 \$R6[\s\S]*?Exch \$R0/)

  // Top-level ns*.tmp must be checked for reparse point attribute BEFORE inspecting markers inside it,
  // and must probe sibling installer.lock with exclusive CreateFileW before calling dsbSafeRemoveDir (R2 P2).
  const cleanupBody = macro('dsbCleanupStaleTempDirs')
  const attrIdx = cleanupBody.indexOf('GetFileAttributesW(w R2)')
  const reparseIdx = cleanupBody.indexOf('0x400')
  const markerIdx = cleanupBody.indexOf('${DSB_TEMP_MARKER}')
  const lockCheckIdx = cleanupBody.indexOf('$R2\\installer.lock')
  const removeIdx = cleanupBody.indexOf('!insertmacro dsbSafeRemoveDir "$R2"')
  assert.ok(attrIdx > 0 && reparseIdx > attrIdx && markerIdx > reparseIdx, 'must reject reparse points before inspecting markers inside ns*.tmp')
  assert.ok(lockCheckIdx > markerIdx && removeIdx > lockCheckIdx, 'must check sibling installer.lock before deleting ns*.tmp')
  assert.match(cleanupBody, /CreateFileW\(w R4, i 0x40000000, i 0, p 0, i 3, i 0x80, p 0\) p \.R3/)
  assert.match(cleanupBody, /CloseHandle\(p R3\)/)
  assert.match(cleanupBody, /\$\{If\} \$R5 == "0"\s+!insertmacro dsbSafeRemoveDir "\$R2"/)
})

test('customInstall verifies manifest exact byte sizes before marking Completed=1 and rolls back + Aborts on mismatch (R2 P1-1)', () => {
  // electron-builder calls customInstall after installing files and writing registry entries.
  assert.doesNotMatch(macro('customInit'), /Rename "\$\{DSB_ROLLBACK\}" "\$\{DSB_ROLLBACK_STAGING\}"/)
  assert.ok(include.includes('!define DSB_INSTALL_MANIFEST "resources\\dsb-install-manifest.txt"'))
  const body = macro('customInstall')
  assert.match(body, /IfFileExists "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" 0 dsbInstallVerifyFailed/)
  assert.match(body, /IfFileExists "\$INSTDIR\\resources\\app\.asar" 0 dsbInstallVerifyFailed/)
  assert.match(body, /IfFileExists "\$INSTDIR\\\$\{DSB_INSTALL_MANIFEST\}" 0 dsbInstallVerifyFailed/)
  assert.match(body, /Push "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"\s+Call dsbGetFileSize/)
  assert.match(body, /Push "\$INSTDIR\\resources\\app\.asar"\s+Call dsbGetFileSize/)
  assert.match(body, /Push "\$INSTDIR"\s+Call dsbVerifyInstallManifest\s+Pop \$R0\s+\$\{If\} \$R0 != "1"\s+Goto dsbInstallVerifyFailed/)

  // Verify dsbVerifyInstallManifest parses <size>|<relPath>, checks exact size, and requires both exe & app.asar.
  const verifyFn = nsisFunction('dsbVerifyInstallManifest')
  assert.match(verifyFn, /FileOpen \$1 "\$R1" r/)
  assert.match(verifyFn, /FileRead \$1 \$2/)
  assert.match(verifyFn, /Push "\$0\\\$6"\s+Call dsbGetFileSize\s+Pop \$7\s+\$\{If\} \$7 == 0\s+\$\{OrIf\} \$7 != \$5/)
  assert.match(verifyFn, /\$\{If\} \$6 == "\$\{APP_EXECUTABLE_FILENAME\}"\s+StrCpy \$8 "1"\s+\$\{ElseIf\} \$6 == "resources\\app\.asar"\s+StrCpy \$9 "1"/)
  assert.match(verifyFn, /\$\{If\} \$8 == "1"\s+\$\{AndIf\} \$9 == "1"\s+StrCpy \$R0 "1"/)

  // Completed=1 must be written AFTER manifest verification and BEFORE rollback retirement.
  const manifestIdx = body.indexOf('Call dsbVerifyInstallManifest')
  const completedIdx = body.indexOf('WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "Completed" "1"')
  const renameIdx = body.indexOf('Rename "${DSB_ROLLBACK}" "${DSB_ROLLBACK_STAGING}"')
  const disarmIdx = body.indexOf('DeleteRegValue HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"')
  assert.ok(manifestIdx > 0 && completedIdx > manifestIdx && renameIdx > completedIdx && disarmIdx > renameIdx)

  assert.match(body, /!insertmacro dsbSafeRemoveDir "\$\{DSB_ROLLBACK_STAGING\}"/)
  assert.match(body, /DeleteRegKey HKCU "\$\{DSB_RECOVERY_REG_KEY\}"/)
  assert.match(body, /Delete "\$\{DSB_RECOVERY_SCRIPT\}"/)
  assert.match(body, /!insertmacro dsbCleanupStaleTempDirs/)
  assert.match(body, /Call dsbReleaseInstallerLock/)

  // Verification failure must NOT fall through as success: must restore rollback, clean temp, release lock, and Abort non-zero.
  const failBlock = body.slice(body.indexOf('dsbInstallVerifyFailed:'))
  assert.match(failBlock, /Call dsbRestoreRollback/)
  assert.match(failBlock, /!insertmacro dsbCleanupStaleTempDirs/)
  assert.match(failBlock, /Call dsbReleaseInstallerLock/)
  assert.match(failBlock, /SetErrorLevel 1/)
  assert.match(failBlock, /\bAbort\b/)
})

test('dsbArmRecovery uses deferred-delete !DSBotUpdateRecovery, re-arms on error, and aborts on reparse-point root (R2 P1-2 & P1-3)', () => {
  assert.ok(include.includes('!define DSB_RUNONCE_VALUE "!DSBotUpdateRecovery"'))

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

  const ps1 = extractRecoveryPs1()
  const opens = (ps1.match(/\{/gu) ?? []).length
  const closes = (ps1.match(/\}/gu) ?? []).length
  assert.equal(opens, closes, 'recover.ps1 braces must balance')

  // P0 invariant: NEVER treat Test-Path on $inst as proof of a healthy install!
  assert.match(ps1, /\$ErrorActionPreference = 'Stop'/u)
  assert.match(ps1, /\$runOnceName = '!DSBotUpdateRecovery'/u)
  assert.match(ps1, /function Rearm-Recovery/u)
  assert.match(ps1, /\$completed = \[string\]\$cfg\.Completed/u)
  assert.match(ps1, /if \(\$completed -eq '1'\)/u)
  assert.doesNotMatch(ps1, /Test-Path \(Join-Path \$inst/u, 'must never skip rollback based on file existence in $inst (truncated app.asar would fool Test-Path)')

  // R2e P1-1 invariant: recover.ps1 must reject empty, relative, UNC, drive-root, or
  // dot-traversal InstallDir values BEFORE clearing/writing the target, sharing the exact
  // same target safety boundary as NSIS dsbValidateTargetDir.
  assert.match(ps1, /function Test-ValidTargetDir\(\[string\]\$Path\)/u)
  assert.ok(ps1.includes("$p.Trim().TrimEnd([char[]]('\\', '/'))"), 'recover.ps1 must trim trailing separators off InstallDir')
  assert.ok(ps1.includes("$p.Split([char[]]('\\', '/'))"), 'recover.ps1 must split InstallDir on both separator kinds')
  assert.match(ps1, /\(\$p\.Length -le 3\) -or \(\$p -notmatch '\^\[A-Za-z\]:\[\\\\\/\]'\)/u)
  assert.match(ps1, /\(\$seg -eq '\.'\) -or \(\$seg -eq '\.\.'\)/u)
  assert.match(ps1, /if \(-not \(Test-ValidTargetDir \$inst\)\) \{ throw "InstallDir is not a safe rollback target" \}/u)
  const targetValidIdx = ps1.indexOf('Test-ValidTargetDir $inst')
  const clearTargetIdx = ps1.indexOf('Remove-TreeSafe -Path $inst -RemoveSelf $false')
  assert.ok(targetValidIdx > 0 && clearTargetIdx > targetValidIdx, 'target validation must gate clearing InstallDir')

  // R2e P1-2 invariant: Snap* registry restore must be gated behind SnapComplete == '1' so a
  // torn/incomplete snapshot is never applied to the real registry.
  assert.match(ps1, /if \(\[string\]\$cfg\.SnapComplete -eq '1'\)/u)
  const snapGateIdx = ps1.indexOf("$cfg.SnapComplete -eq '1'")
  const instRegRestoreIdx = ps1.indexOf("$keyPath = 'HKCU:\\' + $instReg")
  const uninstRegRestoreIdx = ps1.indexOf("$uKeyPath = 'HKCU:\\' + $uninstReg")
  assert.ok(
    snapGateIdx > 0 && instRegRestoreIdx > snapGateIdx && uninstRegRestoreIdx > snapGateIdx,
    'Snap* registry restore must run only inside the SnapComplete == 1 gate',
  )

  // R2 P1-3 invariant: Remove-TreeSafe MUST throw when asked to clear (-RemoveSelf $false) a reparse-point root or non-empty dir.
  assert.match(ps1, /\[System\.IO\.FileAttributes\]::ReparsePoint/u, 'Remove-TreeSafe must guard against reparse points')
  assert.match(ps1, /throw "Refusing to clear reparse point root: \$Path"/u)
  assert.match(ps1, /throw "Directory not empty after clear: \$Path"/u)
  assert.match(ps1, /throw "InstallDir is a reparse point or non-directory"/u)
  assert.match(ps1, /throw "InstallDir is not empty after clear"/u)
  assert.match(ps1, /\[System\.IO\.Directory\]::Delete\(\$Path, \$false\)/u, 'Remove-TreeSafe must unlink junctions non-recursively')
  assert.match(ps1, /Remove-TreeSafe -Path \$inst -RemoveSelf \$false/u)
  assert.match(ps1, /Copy-Item -LiteralPath \$_\.FullName -Destination \$inst -Recurse -Force/u)
  assert.match(ps1, /\$instExe\.Length -eq \$rbExe\.Length.*\$instAsar\.Length -eq \$rbAsar\.Length/u)
  assert.match(ps1, /if \(-not \$ok\) \{ throw "Restored file verification failed" \}/u)
  assert.match(ps1, /\$rbManifest = Join-Path \$rb 'resources\\dsb-install-manifest\.txt'/u)

  // R2 P1-2 invariant: registry restore must NOT swallow errors with -ErrorAction SilentlyContinue,
  // catch block MUST re-arm !DSBotUpdateRecovery and exit non-zero leaving rollback intact,
  // and rollback/RunOnce/UpdateRecovery are ONLY retired AFTER try succeeds.
  for (const name of ['InstallLocation', 'UninstallString', 'QuietUninstallString', 'DisplayName', 'DisplayVersion', 'Publisher', 'DisplayIcon', 'NoModify', 'NoRepair']) {
    assert.match(ps1, new RegExp(`Set-ItemProperty -Path \\$(?:keyPath|uKeyPath) -Name '${name}'(?!.*SilentlyContinue)`, 'u'))
  }
  assert.match(ps1, /\} catch \{\r?\n\s*Rearm-Recovery\r?\n\s*exit 1\r?\n\}/u)
  const catchIdx = ps1.indexOf('} catch {')
  const retireRbIdx = ps1.lastIndexOf('Remove-TreeSafe -Path $rb -RemoveSelf $true')
  const retireRunOnceIdx = ps1.lastIndexOf('Remove-ItemProperty -Path $runOncePath -Name $runOnceName')
  const retireRegIdx = ps1.lastIndexOf('Remove-Item -Path $regPath -Recurse -Force')
  assert.ok(catchIdx > 0 && retireRbIdx > catchIdx && retireRunOnceIdx > retireRbIdx && retireRegIdx > retireRunOnceIdx)
})

test('customHeader defines installer-only reparse-safe rollback, strict registry restore, and .onInstFailed guarded by !ifndef BUILD_UNINSTALLER', () => {
  const header = macro('customHeader')
  assert.match(header, /!ifndef BUILD_UNINSTALLER[\s\S]*Function dsbValidateTargetDir[\s\S]*Function dsbVerifyInstallManifest[\s\S]*Function dsbRestoreRollback[\s\S]*Function \.onInstFailed[\s\S]*FunctionEnd[\s\S]*!endif/)

  // R2d P1-1 invariant: dsbValidateTargetDir rejects empty/root/relative/UNC/dot-traversal paths
  // and reparse points or non-directories.
  const validateFn = nsisFunction('dsbValidateTargetDir')
  assert.match(validateFn, /StrLen \$R2 \$R1\s+\$\{If\} \$R1 != ""\s+\$\{AndIf\} \$R2 > 3/)
  assert.match(validateFn, /\$\{If\} \$R3 == ":\\"/)
  assert.match(validateFn, /\$\{If\} \$R4 == "\."\s+\$\{OrIf\} \$R4 == "\.\."/)
  assert.match(validateFn, /kernel32::GetFileAttributesW\(w R1\) i \.R3 \?e[\s\S]*?IntOp \$R4 \$R3 & 0x400\s+IntOp \$R3 \$R3 & 0x10\s+\$\{If\} \$R4 == 0\s+\$\{AndIf\} \$R3 != 0/)

  const restoreFn = nsisFunction('dsbRestoreRollback')
  // P0 invariant: never skip rollback if target resources\app.asar happens to exist (could be truncated).
  assert.doesNotMatch(restoreFn, /IfNot.*FileExists.*resources\\app\.asar/i)
  // R2d P1-1 invariant: immediate rollback must resolve and validate UpdateRecovery\InstallDir
  // (falling back to $INSTDIR only if empty), sync $INSTDIR, and use $dsbRestoreTarget consistently
  // for clearing, copying, size/manifest verification, and registry restore (matching recover.ps1).
  assert.match(
    restoreFn,
    /ReadRegStr \$dsbRestoreTarget HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "InstallDir"\s+\$\{If\} \$dsbRestoreTarget == ""\s+StrCpy \$dsbRestoreTarget "\$INSTDIR"\s+\$\{EndIf\}[\s\S]*?Push "\$dsbRestoreTarget"\s+Call dsbValidateTargetDir\s+Pop \$R4\s+\$\{If\} \$R4 == "1"\s+StrCpy \$INSTDIR "\$dsbRestoreTarget"/,
  )
  assert.doesNotMatch(restoreFn, /!insertmacro dsbSafeClearDir "\$INSTDIR"/, 'must clear validated $dsbRestoreTarget, not raw $INSTDIR')
  assert.doesNotMatch(restoreFn, /CopyFiles \/SILENT "\$\{DSB_ROLLBACK\}\\\*" "\$INSTDIR"/, 'must copy into validated $dsbRestoreTarget, not raw $INSTDIR')
  // R2 P1-3 invariant: must abort without copying or retiring rollback if dsbSafeClearDir fails or target is a reparse point.
  assert.match(restoreFn, /!insertmacro dsbSafeClearDir "\$dsbRestoreTarget"\s+Pop \$R4\s+\$\{If\} \$R4 == "1"/)
  assert.match(restoreFn, /CreateDirectory "\$dsbRestoreTarget"[\s\S]*?GetFileAttributesW\(w R5\) i \.R4[\s\S]*?IntOp \$R5 \$R4 & 0x400[\s\S]*?IntOp \$R4 \$R4 & 0x10[\s\S]*?\$\{If\} \$R5 == 0\s+\$\{AndIf\} \$R4 != 0[\s\S]*?CopyFiles \/SILENT "\$\{DSB_ROLLBACK\}\\\*" "\$dsbRestoreTarget"/)
  assert.match(restoreFn, /Push "\$dsbRestoreTarget\\\$R8"\s+Call dsbGetFileSize[\s\S]*?Push "\$dsbRestoreTarget\\resources\\app\.asar"\s+Call dsbGetFileSize[\s\S]*?\$\{If\} \$R4 == \$R6\s+\$\{AndIf\} \$R5 == \$R7/)
  assert.match(restoreFn, /Push "\$dsbRestoreTarget"\s+Call dsbVerifyInstallManifest/)
  assert.match(restoreFn, /Call dsbRestoreRegistry\s+Pop \$R4\s+\$\{If\} \$R4 == "1"/)
  assert.match(restoreFn, /DeleteRegValue HKCU "\$\{DSB_RUNONCE_KEY\}" "\$\{DSB_RUNONCE_VALUE\}"/)

  const regFn = nsisFunction('dsbRestoreRegistry')
  assert.match(regFn, /ReadRegStr \$R0 HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "SnapInstallLocation"\s+\$\{If\} \$R0 == ""\s+StrCpy \$R0 "\$dsbRestoreTarget"\s+\$\{EndIf\}/)
  for (const field of ['UninstallString', 'QuietUninstallString', 'DisplayName', 'DisplayVersion', 'Publisher', 'DisplayIcon']) {
    assert.match(regFn, new RegExp(`ReadRegStr \\$R0 HKCU "\\$\\{DSB_RECOVERY_REG_KEY\\}" "Snap${field}"`))
    assert.match(regFn, new RegExp(`WriteRegStr HKCU "\\$\\{UNINSTALL_REGISTRY_KEY\\}" "${field}"`))
  }
  assert.match(regFn, /WriteRegStr HKCU "\$\{INSTALL_REGISTRY_KEY\}" "InstallLocation"/)
  assert.match(regFn, /StrCpy \$R1 "0"/)

  const failedFn = nsisFunction('.onInstFailed')
  assert.match(failedFn, /Call dsbRestoreRollback/)
  assert.match(failedFn, /!insertmacro dsbCleanupStaleTempDirs/)
  assert.match(failedFn, /Call dsbReleaseInstallerLock/)

  const releaseFn = nsisFunction('dsbReleaseInstallerLock')
  assert.match(releaseFn, /\$dsbInstallerLockHandle/)
  assert.match(releaseFn, /\$dsbPluginsLockHandle/)
})

test('cleanupWindowsUpdateArtifacts uses a generous threshold, checks deep subtree mtimes, and honors global and per-dir installer.lock', async (t) => {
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

  // R2 P2 regression test: aged sibling ns*.tmp holding an active per-dir installer.lock must be skipped.
  const siblingLocked = makeTemp('ns9999.tmp', '.dsbot-installer', oldDate)
  const siblingLockPath = join(siblingLocked, 'installer.lock')
  writeFileSync(siblingLockPath, '')
  utimesSync(siblingLockPath, oldDate, oldDate)
  utimesSync(siblingLocked, oldDate, oldDate)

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

  // 4) Once global installer.lock is aged & unlocked, stale cleanup runs while STILL
  //    preserving slowActiveExtract (fresh deep file), freshDsBot, and siblingLocked (active per-dir lock).
  utimesSync(lockPath, oldDate, oldDate)
  const logs = []
  const { open } = await import('node:fs/promises')
  const result = await cleanupWindowsUpdateArtifacts({
    tempDir,
    localAppData,
    now,
    openFile: async (path, flags) => {
      if (path === siblingLockPath) {
        const error = new Error('resource busy')
        error.code = 'EBUSY'
        throw error
      }
      return open(path, flags)
    },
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
  assert.equal(existsSync(siblingLocked), true, 'sibling ns*.tmp with active installer.lock must never be deleted')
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
    openFile: async (path, flags) => {
      if (path === siblingLockPath) {
        const error = new Error('resource busy')
        error.code = 'EBUSY'
        throw error
      }
      return open(path, flags)
    },
    log: { info() {}, warn() {} },
  })
  assert.equal(freshStagingResult.removedStaging, false)
  assert.equal(existsSync(stagingDir), true, 'rollback-staging with fresh deep file must not be removed')
})
