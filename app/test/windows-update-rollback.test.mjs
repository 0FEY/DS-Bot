import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LEGACY_PRODUCT_NAME, PRODUCT_NAME } from '../src/legacy.mjs'
import { cleanupWindowsUpdateArtifacts, isDsBotNsisTempDir } from '../src/update-cleanup.mjs'

const include = readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8')

function macro(name) {
  const body = new RegExp(`^!macro ${name}\\r?\\n([\\s\\S]*?)^!macroend`, 'm').exec(include)?.[1]
  assert.ok(body, `NSIS must define ${name}`)
  return body
}

test('a silent Windows update prepares a complete backup before the old uninstaller runs', () => {
  // electron-builder calls customInit from .onInit, before the install section runs.
  const body = macro('customInit')
  assert.match(body, /\$\{Silent\}[\s\S]*\$\{isUpdated\}/)
  assert.match(body, /\$\{IfNot\} \$\{FileExists\} "\$\{DSB_ROLLBACK\}\\resources\\app\.asar"/)
  assert.match(body, /CopyFiles \/SILENT "\$INSTDIR\\\*" "\$\{DSB_ROLLBACK_STAGING\}"\s+IfErrors rollbackBackupFailed/)
  assert.match(body, /RMDir \/r "\$\{DSB_ROLLBACK\}"\s+ClearErrors\s+Rename "\$\{DSB_ROLLBACK_STAGING\}" "\$\{DSB_ROLLBACK\}"\s+IfErrors rollbackBackupFailed/)
  assert.match(body, /!insertmacro dsbArmRecovery/)
})

test('a failed rollback backup cleans up staging and lets the silent update continue', () => {
  const body = macro('customInit')
  assert.doesNotMatch(body, /^\s*(?:Abort|Quit|SetErrorLevel)\b/im)
  assert.match(body, /rollbackBackupFailed:[\s\S]*?RMDir \/r "\$\{DSB_ROLLBACK_STAGING\}"\s+rollbackBackupDone:\s+ClearErrors\s*$/)
})

test('a silent update backs up the legacy executable in the registered installation directory', () => {
  const body = macro('customInit')
  assert.ok(include.includes(`!define DSB_LEGACY_EXECUTABLE "${LEGACY_PRODUCT_NAME}.exe"`))
  assert.match(body, /StrCpy \$R8 "\$\{APP_EXECUTABLE_FILENAME\}"\s+\$\{IfNot\} \$\{FileExists\} "\$INSTDIR\\\$R8"\s+StrCpy \$R8 "\$\{DSB_LEGACY_EXECUTABLE\}"/)
  assert.match(body, /\$\{AndIf\} \$\{FileExists\} "\$INSTDIR\\\$R8"/)
  assert.match(body, /IfFileExists "\$\{DSB_ROLLBACK_STAGING\}\\\$R8" 0 rollbackBackupFailed/)
})

test('the old copy is retired and RunOnce recovery is disarmed only after the installed application files are in place', () => {
  // electron-builder calls customInstall after installing files and writing registry entries.
  assert.doesNotMatch(macro('customInit'), /Rename "\$\{DSB_ROLLBACK\}" "\$\{DSB_ROLLBACK_STAGING\}"/)
  const body = macro('customInstall')
  assert.match(body, /IfFileExists "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" 0 dsbInstallVerifyFailed/)
  assert.match(body, /IfFileExists "\$INSTDIR\\resources\\app\.asar" 0 dsbInstallVerifyFailed/)
  assert.match(body, /DeleteRegValue HKCU "\$\{DSB_RUNONCE_KEY\}" "\$\{DSB_RUNONCE_VALUE\}"/)
  assert.match(body, /DeleteRegKey HKCU "\$\{DSB_RECOVERY_REG_KEY\}"/)
  assert.match(body, /Delete "\$\{DSB_RECOVERY_SCRIPT\}"/)
  assert.match(body, /IfFileExists "\$\{DSB_ROLLBACK\}\\resources\\app\.asar" 0 rollbackCleanupDone/)
  assert.match(body, /Rename "\$\{DSB_ROLLBACK\}" "\$\{DSB_ROLLBACK_STAGING\}"\s+IfErrors rollbackCleanupDone\s+RMDir \/r "\$\{DSB_ROLLBACK_STAGING\}"/)
  assert.match(body, /!insertmacro dsbCleanupStaleTempDirs/)
})

test('dsbArmRecovery writes a valid, NSIS-escaped Unicode-safe PowerShell recovery script and registers RunOnce', () => {
  const body = macro('dsbArmRecovery')
  assert.doesNotMatch(body, /^\s*(?:Abort|Quit|SetErrorLevel)\b/im)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "InstallDir" "\$INSTDIR"/)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "RollbackDir" "\$\{DSB_ROLLBACK\}"/)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RECOVERY_REG_KEY\}" "Executable" "\$R7"/)
  assert.match(body, /WriteRegStr HKCU "\$\{DSB_RUNONCE_KEY\}" "\$\{DSB_RUNONCE_VALUE\}" 'powershell\.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "\$\{DSB_RECOVERY_SCRIPT\}"'/)

  // Extract every FileWrite backtick line and verify NSIS escaping + PowerShell recovery invariants.
  const writeLines = [...body.matchAll(/FileWrite \$R9 `([^`]*)`/gu)].map(match => match[1])
  assert.ok(writeLines.length >= 20, 'recovery script must be emitted line-by-line')
  for (const raw of writeLines) {
    // Strip valid NSIS escapes ($$, $\r, $\n) and compile-time ${...} defines; no bare $var may remain.
    const stripped = raw
      .replaceAll('$$', '')
      .replaceAll('$\\r', '')
      .replaceAll('$\\n', '')
      .replace(/\$\{[A-Z0-9_]+\}/gu, '')
    assert.doesNotMatch(stripped, /\$/u, `unescaped NSIS $ in FileWrite line: ${raw}`)
  }

  const ps1 = writeLines
    .map(raw => raw
      .replaceAll('$$', '$')
      .replaceAll('$\\r', '\r')
      .replaceAll('$\\n', '\n')
      .replaceAll('${DSB_RECOVERY_REG_KEY}', 'Software\\DSBot\\UpdateRecovery')
      .replaceAll('${APP_EXECUTABLE_FILENAME}', `${PRODUCT_NAME}.exe`))
    .join('')

  // Verify balanced braces and key safety invariants of recover.ps1.
  const opens = (ps1.match(/\{/gu) ?? []).length
  const closes = (ps1.match(/\}/gu) ?? []).length
  assert.equal(opens, closes, 'recover.ps1 braces must balance')
  assert.match(ps1, /\$ErrorActionPreference = 'Stop'/u)
  assert.match(ps1, /Get-ItemProperty -Path \$regPath/u)
  assert.match(ps1, /if \(-not \$ok\)/u, 'must not overwrite an intact installation')
  assert.match(ps1, /Copy-Item -LiteralPath \$_\.FullName -Destination \$inst -Recurse -Force/u)
  assert.match(ps1, /Set-ItemProperty -Path \$keyPath -Name 'InstallLocation' -Value \$inst/u)
  assert.match(ps1, /if \(\$ok\)\s*\{\s*Remove-Item -LiteralPath \$rb/u, 'must only retire rollback after verifying restored files')
})

test('customHeader defines installer-only .onInstFailed rollback handler and skips BUILD_UNINSTALLER', () => {
  const body = macro('customHeader')
  assert.match(body, /!ifndef BUILD_UNINSTALLER[\s\S]*Function \.onInstFailed[\s\S]*CopyFiles \/SILENT "\$\{DSB_ROLLBACK\}\\\*" "\$INSTDIR"[\s\S]*FunctionEnd[\s\S]*!endif/)
  assert.match(body, /DeleteRegValue HKCU "\$\{DSB_RUNONCE_KEY\}" "\$\{DSB_RUNONCE_VALUE\}"/)
})

test('dsbCleanupStaleTempDirs removes only DS Bot ns*.tmp directories and skips active $PLUGINSDIR', () => {
  const body = macro('dsbCleanupStaleTempDirs')
  assert.match(body, /FindFirst \$R0 \$R1 "\$TEMP\\ns\*\.tmp"/)
  assert.match(body, /\$\{If\} "\$R2" != "\$PLUGINSDIR"/)
  assert.match(body, /\$\{DSB_TEMP_MARKER\}/)
  assert.match(body, /7z-out\\\$\{APP_EXECUTABLE_FILENAME\}/)
  assert.match(body, /old-install\\\$\{APP_EXECUTABLE_FILENAME\}/)
  assert.match(body, /RMDir \/r "\$R2"/)
  assert.match(body, /FindClose \$R0/)
})

test('cleanupWindowsUpdateArtifacts removes aged DS Bot ns*.tmp and rollback-staging without touching active or foreign dirs', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsb-win-cleanup-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))

  const tempDir = join(work, 'temp')
  const localAppData = join(work, 'local')
  mkdirSync(tempDir, { recursive: true })
  mkdirSync(join(localAppData, 'dsbot-updater', 'rollback', 'resources'), { recursive: true })
  mkdirSync(join(localAppData, 'dsbot-updater', 'rollback-staging'), { recursive: true })

  const now = Date.now()
  const oldDate = new Date(now - 30 * 60_000)
  const freshDate = new Date(now - 60_000)

  const makeTemp = (name, relFile, mtime) => {
    const dir = join(tempDir, name)
    mkdirSync(dir, { recursive: true })
    if (relFile) {
      const target = join(dir, relFile)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, 'x')
    }
    utimesSync(dir, mtime, mtime)
    return dir
  }

  const agedMarker = makeTemp('ns1111.tmp', '.dsbot-installer', oldDate)
  const agedExtracted = makeTemp('ns2222.tmp', join('7z-out', `${PRODUCT_NAME}.exe`), oldDate)
  const agedLegacy = makeTemp('ns3333.tmp', join('old-install', `${LEGACY_PRODUCT_NAME}.exe`), oldDate)
  const freshDsBot = makeTemp('ns4444.tmp', '.dsbot-installer', freshDate)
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

  // Age rollback-staging and keep rollback intact.
  const stagingDir = join(localAppData, 'dsbot-updater', 'rollback-staging')
  utimesSync(stagingDir, oldDate, oldDate)
  const rollbackDir = join(localAppData, 'dsbot-updater', 'rollback')
  writeFileSync(join(rollbackDir, 'resources', 'app.asar'), 'ok')
  utimesSync(rollbackDir, oldDate, oldDate)

  assert.equal(isDsBotNsisTempDir(agedMarker), true)
  assert.equal(isDsBotNsisTempDir(agedExtracted), true)
  assert.equal(isDsBotNsisTempDir(agedLegacy), true)
  assert.equal(isDsBotNsisTempDir(foreignNsis), false)

  const logs = []
  const result = await cleanupWindowsUpdateArtifacts({
    tempDir,
    localAppData,
    now,
    minAgeMs: 10 * 60_000,
    log: { info: line => logs.push(line), warn: line => logs.push(line) },
  })

  assert.deepEqual([...result.removedTempDirs].sort(), [agedMarker, agedExtracted, agedLegacy].sort())
  assert.equal(result.removedStaging, true)
  assert.equal(existsSync(agedMarker), false)
  assert.equal(existsSync(agedExtracted), false)
  assert.equal(existsSync(agedLegacy), false)
  assert.equal(existsSync(freshDsBot), true, 'fresh DS Bot temp dir may belong to an active installer')
  assert.equal(existsSync(foreignNsis), true, 'other apps ns*.tmp must never be removed')
  assert.equal(existsSync(regularFile), true)
  assert.equal(existsSync(externalTarget), true, 'symlink target must never be removed')
  assert.equal(existsSync(stagingDir), false)
  assert.equal(existsSync(rollbackDir), true, 'valid rollback copy must never be touched by startup cleanup')
  assert.equal(logs.length, 1)
})
