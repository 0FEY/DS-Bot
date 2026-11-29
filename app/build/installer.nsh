; Install for the current user only: the installer skips the page that asks
; "for all users or only for me" and never asks for administrator rights.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!define DSB_UPDATER_DIR "$LOCALAPPDATA\dsbot-updater"
!define DSB_ROLLBACK "${DSB_UPDATER_DIR}\rollback"
!define DSB_ROLLBACK_STAGING "${DSB_UPDATER_DIR}\rollback-staging"
!define DSB_RECOVERY_SCRIPT "${DSB_UPDATER_DIR}\recover.ps1"
!define DSB_RECOVERY_SCRIPT_TMP "${DSB_UPDATER_DIR}\recover.ps1.tmp"
!define DSB_INSTALLER_LOCK "${DSB_UPDATER_DIR}\installer.lock"
!define DSB_INSTALL_MANIFEST "resources\dsb-install-manifest.txt"
!define DSB_RECOVERY_REG_KEY "Software\DSBot\UpdateRecovery"
!define DSB_RUNONCE_KEY "Software\Microsoft\Windows\CurrentVersion\RunOnce"
; Leading '!' instructs Windows RunOnce to defer deleting the value until AFTER
; the recovery command completes, so an interrupted recovery retries next login.
!define DSB_RUNONCE_VALUE "!DSBotUpdateRecovery"
!define DSB_LEGACY_EXECUTABLE "DeepSeek Bot.exe"
!define DSB_TEMP_MARKER ".dsbot-installer"

!macro dsbSafeRemoveDir TARGET_DIR
  Push `${TARGET_DIR}`
  Call dsbSafeRemoveDir
!macroend

!macro dsbSafeClearDir TARGET_DIR
  Push `${TARGET_DIR}`
  Call dsbSafeClearDir
!macroend

; Register a deferred-delete RunOnce recovery script after a valid rollback copy is
; published. If a reboot or power cut kills the silent update before customInstall
; verifies the new install and marks Completed=1, Windows runs this at next login
; before startup shortcuts so the previous working copy and its uninstall metadata
; are restored unconditionally (#2428). Sets $dsbRecoveryArmed to "1" only when all
; required registry entries, recover.ps1, and RunOnce registration succeed.
!macro dsbArmRecovery
  StrCpy $dsbRecoveryArmed "0"
  StrCpy $dsbHadPriorRecovery "0"
  Push "${DSB_ROLLBACK}\resources\app.asar"
  Call dsbGetFileSize
  Pop $R6
  ${If} $R6 != 0
    StrCpy $R7 "${APP_EXECUTABLE_FILENAME}"
    ${IfNot} ${FileExists} "${DSB_ROLLBACK}\$R7"
      StrCpy $R7 "${DSB_LEGACY_EXECUTABLE}"
    ${EndIf}
    Push "${DSB_ROLLBACK}\$R7"
    Call dsbGetFileSize
    Pop $R6
    ${If} $R6 != 0
      ; Detect whether a prior valid armed recovery already exists before re-arming.
      ; If one exists, preserve and reuse its validated UpdateRecovery metadata,
      ; Snap* snapshot, recover.ps1, and RunOnce entry intact without mutating
      ; InstallDir or Snap* in place.
      StrCpy $dsbRestoreTarget ""
      ClearErrors
      ReadRegStr $R6 HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"
      ${If} $R6 != ""
      ${AndIf} ${FileExists} "${DSB_RECOVERY_SCRIPT}"
        Push "${DSB_RECOVERY_SCRIPT}"
        Call dsbGetFileSize
        Pop $R6
        ${If} $R6 != 0
          ReadRegStr $R6 HKCU "${DSB_RECOVERY_REG_KEY}" "Completed"
          ${If} $R6 == "0"
            ReadRegStr $R6 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapComplete"
            ${If} $R6 == "1"
              ReadRegStr $dsbRestoreTarget HKCU "${DSB_RECOVERY_REG_KEY}" "InstallDir"
              ${Do}
                StrCpy $R6 $dsbRestoreTarget 1 -1
                ${If} $R6 == "\"
                ${OrIf} $R6 == "/"
                  StrCpy $dsbRestoreTarget $dsbRestoreTarget -1
                ${Else}
                  ${ExitDo}
                ${EndIf}
              ${Loop}
              Push "$dsbRestoreTarget"
              Call dsbValidateTargetDir
              Pop $R6
              ${If} $R6 == "1"
                ReadRegStr $R6 HKCU "${DSB_RECOVERY_REG_KEY}" "RollbackDir"
                ${If} $R6 == "${DSB_ROLLBACK}"
                  ReadRegStr $R6 HKCU "${DSB_RECOVERY_REG_KEY}" "Executable"
                  ${If} $R6 != ""
                    Push "${DSB_ROLLBACK}\$R6"
                    Call dsbGetFileSize
                    Pop $R6
                    ${If} $R6 != 0
                      StrCpy $dsbHadPriorRecovery "1"
                    ${EndIf}
                  ${EndIf}
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}

      ${If} $dsbHadPriorRecovery == "1"
        StrCpy $INSTDIR "$dsbRestoreTarget"
        StrCpy $dsbRecoveryArmed "1"
      ${Else}
        StrCpy $dsbRestoreTarget ""
        ; Fresh arming: delete any stale !DSBotUpdateRecovery RunOnce value FIRST
        ; so a power loss mid-arming can never trigger a stale RunOnce executing an
        ; incomplete snapshot, then trim and validate $INSTDIR via
        ; dsbValidateTargetDir (aborting arming cleanly when invalid), then write and
        ; atomically publish recover.ps1, then populate UpdateRecovery metadata +
        ; Snap* snapshot, and finally activate RunOnce so any failure leaves zero
        ; broken recovery state.
        Push $R7
        StrCpy $R6 "${DSB_RUNONCE_KEY}"
        StrCpy $R7 "${DSB_RUNONCE_VALUE}"
        StrCpy $R5 "-1"
        System::Call 'advapi32::RegDeleteKeyValueW(p 0x80000001, w R6, w R7) i .R5'
        Pop $R7
        ${If} $R5 == "0"
        ${OrIf} $R5 == "2"
          ; Stale RunOnce deleted (ERROR_SUCCESS=0) or absent (ERROR_FILE_NOT_FOUND=2);
          ; now trim trailing separators off a copy of $INSTDIR so drive roots like C:\
          ; are rejected by dsbValidateTargetDir (same boundary recover.ps1 enforces).
          StrCpy $R6 "$INSTDIR"
          ${Do}
            StrCpy $R5 $R6 1 -1
            ${If} $R5 == "\"
            ${OrIf} $R5 == "/"
              StrCpy $R6 $R6 -1
            ${Else}
              ${ExitDo}
            ${EndIf}
          ${Loop}
          Push "$R6"
          Call dsbValidateTargetDir
          Pop $R6
        ${Else}
          ; Failed to remove stale RunOnce entry (e.g. ERROR_ACCESS_DENIED): abort arming before writing script or Snap*.
          StrCpy $R6 "0"
        ${EndIf}
        ${If} $R6 == "1"
        ClearErrors
        CreateDirectory "${DSB_UPDATER_DIR}"
        ${IfNot} ${Errors}
          ClearErrors
          Delete "${DSB_RECOVERY_SCRIPT_TMP}"
          ClearErrors
          FileOpen $R9 "${DSB_RECOVERY_SCRIPT_TMP}" w
          ${IfNot} ${Errors}
            FileWrite $R9 `$$ErrorActionPreference = 'Stop'$\r$\n`
            FileWrite $R9 `$$regPath = 'HKCU:\${DSB_RECOVERY_REG_KEY}'$\r$\n`
            FileWrite $R9 `$$runOncePath = 'HKCU:\${DSB_RUNONCE_KEY}'$\r$\n`
            FileWrite $R9 `$$runOnceName = '${DSB_RUNONCE_VALUE}'$\r$\n`
            FileWrite $R9 `$$runOnceCmd = 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $$PSCommandPath + '"'$\r$\n`
            FileWrite $R9 `function Rearm-Recovery {$\r$\n`
            FileWrite $R9 `  try {$\r$\n`
            FileWrite $R9 `    if (-not (Test-Path $$runOncePath)) { New-Item -Path $$runOncePath -Force | Out-Null }$\r$\n`
            FileWrite $R9 `    Set-ItemProperty -Path $$runOncePath -Name $$runOnceName -Value $$runOnceCmd$\r$\n`
            FileWrite $R9 `  } catch {}$\r$\n`
            FileWrite $R9 `}$\r$\n`
            FileWrite $R9 `if (-not (Test-Path $$regPath)) { exit 0 }$\r$\n`
            FileWrite $R9 `$$cfg = Get-ItemProperty -Path $$regPath$\r$\n`
            FileWrite $R9 `$$inst = $$cfg.InstallDir$\r$\n`
            FileWrite $R9 `$$rb = $$cfg.RollbackDir$\r$\n`
            FileWrite $R9 `$$exe = $$cfg.Executable$\r$\n`
            FileWrite $R9 `$$instReg = $$cfg.InstallRegKey$\r$\n`
            FileWrite $R9 `$$uninstReg = $$cfg.UninstallRegKey$\r$\n`
            FileWrite $R9 `$$completed = [string]$$cfg.Completed$\r$\n`
            FileWrite $R9 `function Remove-TreeSafe([string]$$Path, [bool]$$RemoveSelf = $$true) {$\r$\n`
            FileWrite $R9 `  $$item = Get-Item -LiteralPath $$Path -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `  if ($$null -eq $$item) { return }$\r$\n`
            FileWrite $R9 `  if ($$item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {$\r$\n`
            FileWrite $R9 `    if ($$RemoveSelf) {$\r$\n`
            FileWrite $R9 `      if ($$item.PSIsContainer) { [System.IO.Directory]::Delete($$Path, $$false) }$\r$\n`
            FileWrite $R9 `      else { [System.IO.File]::Delete($$Path) }$\r$\n`
            FileWrite $R9 `      return$\r$\n`
            FileWrite $R9 `    }$\r$\n`
            FileWrite $R9 `    throw "Refusing to clear reparse point root: $$Path"$\r$\n`
            FileWrite $R9 `  }$\r$\n`
            FileWrite $R9 `  if ($$item.PSIsContainer) {$\r$\n`
            FileWrite $R9 `    Get-ChildItem -LiteralPath $$Path -Force | ForEach-Object { Remove-TreeSafe -Path $$_.FullName -RemoveSelf $$true }$\r$\n`
            FileWrite $R9 `    if ($$RemoveSelf) {$\r$\n`
            FileWrite $R9 `      $$item.Attributes = [System.IO.FileAttributes]::Normal$\r$\n`
            FileWrite $R9 `      [System.IO.Directory]::Delete($$Path, $$false)$\r$\n`
            FileWrite $R9 `    } else {$\r$\n`
            FileWrite $R9 `      if (@(Get-ChildItem -LiteralPath $$Path -Force).Count -gt 0) { throw "Directory not empty after clear: $$Path" }$\r$\n`
            FileWrite $R9 `    }$\r$\n`
            FileWrite $R9 `  } else {$\r$\n`
            FileWrite $R9 `    if (-not $$RemoveSelf) { throw "Target root is not a directory: $$Path" }$\r$\n`
            FileWrite $R9 `    $$item.Attributes = [System.IO.FileAttributes]::Normal$\r$\n`
            FileWrite $R9 `    [System.IO.File]::Delete($$Path)$\r$\n`
            FileWrite $R9 `  }$\r$\n`
            FileWrite $R9 `}$\r$\n`
            FileWrite $R9 `function Test-ValidTargetDir([string]$$Path) {$\r$\n`
            FileWrite $R9 `  $$p = [string]$$Path$\r$\n`
            FileWrite $R9 `  if ([string]::IsNullOrWhiteSpace($$p)) { return $$false }$\r$\n`
            FileWrite $R9 `  $$p = $$p.Trim().TrimEnd([char[]]('\', '/'))$\r$\n`
            FileWrite $R9 `  if (($$p.Length -le 3) -or ($$p -notmatch '^[A-Za-z]:[\\/]')) { return $$false }$\r$\n`
            FileWrite $R9 `  foreach ($$seg in $$p.Split([char[]]('\', '/'))) {$\r$\n`
            FileWrite $R9 `    if (($$seg -eq '.') -or ($$seg -eq '..')) { return $$false }$\r$\n`
            FileWrite $R9 `  }$\r$\n`
            FileWrite $R9 `  return $$true$\r$\n`
            FileWrite $R9 `}$\r$\n`
            FileWrite $R9 `if ($$completed -eq '1') {$\r$\n`
            FileWrite $R9 `  if (-not [string]::IsNullOrWhiteSpace($$rb)) { try { Remove-TreeSafe -Path $$rb -RemoveSelf $$true } catch {} }$\r$\n`
            FileWrite $R9 `  Remove-ItemProperty -Path $$runOncePath -Name $$runOnceName -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `  Remove-Item -Path $$regPath -Recurse -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `  Remove-Item -LiteralPath $$PSCommandPath -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `  exit 0$\r$\n`
            FileWrite $R9 `}$\r$\n`
            FileWrite $R9 `if ([string]::IsNullOrWhiteSpace($$inst) -or [string]::IsNullOrWhiteSpace($$rb) -or [string]::IsNullOrWhiteSpace($$exe)) { exit 0 }$\r$\n`
            FileWrite $R9 `if ([string]$$cfg.SnapComplete -ne '1') { exit 0 }$\r$\n`
            FileWrite $R9 `$$asar = Join-Path 'resources' 'app.asar'$\r$\n`
            FileWrite $R9 `$$rbExe = Get-Item -LiteralPath (Join-Path $$rb $$exe) -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `$$rbAsar = Get-Item -LiteralPath (Join-Path $$rb $$asar) -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `if (($$null -eq $$rbExe) -or ($$null -eq $$rbAsar) -or ($$rbExe.Length -le 0) -or ($$rbAsar.Length -le 0)) { exit 0 }$\r$\n`
            FileWrite $R9 `try {$\r$\n`
            FileWrite $R9 `  if (-not (Test-ValidTargetDir $$inst)) { throw "InstallDir is not a safe rollback target" }$\r$\n`
            FileWrite $R9 `  $$instItem = Get-Item -LiteralPath $$inst -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `  if ($$null -ne $$instItem) {$\r$\n`
            FileWrite $R9 `    if (($$instItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or (-not $$instItem.PSIsContainer)) { throw "InstallDir is a reparse point or non-directory" }$\r$\n`
            FileWrite $R9 `  }$\r$\n`
            FileWrite $R9 `  Remove-TreeSafe -Path $$inst -RemoveSelf $$false$\r$\n`
            FileWrite $R9 `  if (-not (Test-Path -LiteralPath $$inst)) { New-Item -ItemType Directory -Path $$inst -Force | Out-Null }$\r$\n`
            FileWrite $R9 `  $$instItem = Get-Item -LiteralPath $$inst -Force$\r$\n`
            FileWrite $R9 `  if (($$instItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or (-not $$instItem.PSIsContainer)) { throw "InstallDir is a reparse point or non-directory" }$\r$\n`
            FileWrite $R9 `  if (@(Get-ChildItem -LiteralPath $$inst -Force).Count -gt 0) { throw "InstallDir is not empty after clear" }$\r$\n`
            FileWrite $R9 `  Get-ChildItem -LiteralPath $$rb -Force | ForEach-Object { Copy-Item -LiteralPath $$_.FullName -Destination $$inst -Recurse -Force }$\r$\n`
            FileWrite $R9 `  $$instExe = Get-Item -LiteralPath (Join-Path $$inst $$exe) -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `  $$instAsar = Get-Item -LiteralPath (Join-Path $$inst $$asar) -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `  $$ok = ($$null -ne $$instExe) -and ($$null -ne $$instAsar) -and ($$instExe.Length -eq $$rbExe.Length) -and ($$instAsar.Length -eq $$rbAsar.Length)$\r$\n`
            FileWrite $R9 `  if (-not $$ok) { throw "Restored file verification failed" }$\r$\n`
            FileWrite $R9 `  $$rbManifest = Join-Path $$rb '${DSB_INSTALL_MANIFEST}'$\r$\n`
            FileWrite $R9 `  if (Test-Path -LiteralPath $$rbManifest) {$\r$\n`
            FileWrite $R9 `    $$checked = 0$\r$\n`
            FileWrite $R9 `    foreach ($$line in Get-Content -LiteralPath $$rbManifest) {$\r$\n`
            FileWrite $R9 `      if ([string]::IsNullOrWhiteSpace($$line)) { continue }$\r$\n`
            FileWrite $R9 `      $$sep = $$line.IndexOf('|')$\r$\n`
            FileWrite $R9 `      if ($$sep -le 0) { throw "Malformed manifest entry" }$\r$\n`
            FileWrite $R9 `      $$expectedSize = [int64]$$line.Substring(0, $$sep)$\r$\n`
            FileWrite $R9 `      $$relPath = $$line.Substring($$sep + 1)$\r$\n`
            FileWrite $R9 `      if (($$expectedSize -le 0) -or [string]::IsNullOrWhiteSpace($$relPath)) { throw "Malformed manifest entry" }$\r$\n`
            FileWrite $R9 `      $$restoredItem = Get-Item -LiteralPath (Join-Path $$inst $$relPath) -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `      if (($$null -eq $$restoredItem) -or ($$restoredItem.Length -ne $$expectedSize)) { throw "Restored manifest mismatch: $$relPath" }$\r$\n`
            FileWrite $R9 `      $$checked += 1$\r$\n`
            FileWrite $R9 `    }$\r$\n`
            FileWrite $R9 `    if ($$checked -eq 0) { throw "Empty rollback manifest" }$\r$\n`
            FileWrite $R9 `  }$\r$\n`
            FileWrite $R9 `  if ([string]$$cfg.SnapComplete -eq '1') {$\r$\n`
            FileWrite $R9 `    if (-not [string]::IsNullOrWhiteSpace($$instReg)) {$\r$\n`
            FileWrite $R9 `    $$keyPath = 'HKCU:\' + $$instReg$\r$\n`
            FileWrite $R9 `    if (-not (Test-Path $$keyPath)) { New-Item -Path $$keyPath -Force | Out-Null }$\r$\n`
            FileWrite $R9 `    $$snapInstLoc = if ([string]::IsNullOrWhiteSpace($$cfg.SnapInstallLocation)) { $$inst } else { $$cfg.SnapInstallLocation }$\r$\n`
            FileWrite $R9 `    Set-ItemProperty -Path $$keyPath -Name 'InstallLocation' -Value $$snapInstLoc$\r$\n`
            FileWrite $R9 `    if (-not [string]::IsNullOrWhiteSpace($$cfg.SnapKeepShortcuts)) { Set-ItemProperty -Path $$keyPath -Name 'KeepShortcuts' -Value $$cfg.SnapKeepShortcuts }$\r$\n`
            FileWrite $R9 `    if (-not [string]::IsNullOrWhiteSpace($$cfg.SnapShortcutName)) { Set-ItemProperty -Path $$keyPath -Name 'ShortcutName' -Value $$cfg.SnapShortcutName }$\r$\n`
            FileWrite $R9 `    if (-not [string]::IsNullOrWhiteSpace($$cfg.SnapMenuDirectory)) { Set-ItemProperty -Path $$keyPath -Name 'MenuDirectory' -Value $$cfg.SnapMenuDirectory }$\r$\n`
            FileWrite $R9 `  }$\r$\n`
            FileWrite $R9 `  if (-not [string]::IsNullOrWhiteSpace($$uninstReg) -and -not [string]::IsNullOrWhiteSpace($$cfg.SnapUninstallString)) {$\r$\n`
            FileWrite $R9 `    $$uKeyPath = 'HKCU:\' + $$uninstReg$\r$\n`
            FileWrite $R9 `    if (-not (Test-Path $$uKeyPath)) { New-Item -Path $$uKeyPath -Force | Out-Null }$\r$\n`
            FileWrite $R9 `    Set-ItemProperty -Path $$uKeyPath -Name 'UninstallString' -Value $$cfg.SnapUninstallString$\r$\n`
            FileWrite $R9 `    if (-not [string]::IsNullOrWhiteSpace($$cfg.SnapQuietUninstallString)) { Set-ItemProperty -Path $$uKeyPath -Name 'QuietUninstallString' -Value $$cfg.SnapQuietUninstallString }$\r$\n`
            FileWrite $R9 `    if (-not [string]::IsNullOrWhiteSpace($$cfg.SnapDisplayName)) { Set-ItemProperty -Path $$uKeyPath -Name 'DisplayName' -Value $$cfg.SnapDisplayName }$\r$\n`
            FileWrite $R9 `    if (-not [string]::IsNullOrWhiteSpace($$cfg.SnapDisplayVersion)) { Set-ItemProperty -Path $$uKeyPath -Name 'DisplayVersion' -Value $$cfg.SnapDisplayVersion }$\r$\n`
            FileWrite $R9 `    if (-not [string]::IsNullOrWhiteSpace($$cfg.SnapPublisher)) { Set-ItemProperty -Path $$uKeyPath -Name 'Publisher' -Value $$cfg.SnapPublisher }$\r$\n`
            FileWrite $R9 `    if (-not [string]::IsNullOrWhiteSpace($$cfg.SnapDisplayIcon)) { Set-ItemProperty -Path $$uKeyPath -Name 'DisplayIcon' -Value $$cfg.SnapDisplayIcon }$\r$\n`
            FileWrite $R9 `    Set-ItemProperty -Path $$uKeyPath -Name 'NoModify' -Value 1 -Type DWord$\r$\n`
            FileWrite $R9 `    Set-ItemProperty -Path $$uKeyPath -Name 'NoRepair' -Value 1 -Type DWord$\r$\n`
            FileWrite $R9 `    }$\r$\n`
            FileWrite $R9 `  }$\r$\n`
            FileWrite $R9 `} catch {$\r$\n`
            FileWrite $R9 `  Rearm-Recovery$\r$\n`
            FileWrite $R9 `  exit 1$\r$\n`
            FileWrite $R9 `}$\r$\n`
            FileWrite $R9 `Set-ItemProperty -Path $$regPath -Name 'Completed' -Value '1' -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `try { Remove-TreeSafe -Path $$rb -RemoveSelf $$true } catch {}$\r$\n`
            FileWrite $R9 `Remove-ItemProperty -Path $$runOncePath -Name $$runOnceName -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `Remove-Item -Path $$regPath -Recurse -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `Remove-Item -LiteralPath $$PSCommandPath -Force -ErrorAction SilentlyContinue$\r$\n`
            FileWrite $R9 `exit 0$\r$\n`
            FileClose $R9
          ${EndIf}
          ${IfNot} ${Errors}
            Push "${DSB_RECOVERY_SCRIPT_TMP}"
            Call dsbGetFileSize
            Pop $R6
            ${If} $R6 != 0
              Push $R7
              StrCpy $R6 "${DSB_RECOVERY_SCRIPT_TMP}"
              StrCpy $R7 "${DSB_RECOVERY_SCRIPT}"
              StrCpy $R9 "0"
              System::Call 'kernel32::MoveFileExW(w R6, w R7, i 0x9) i .R9'
              Pop $R7
              ${If} $R9 != ""
              ${AndIf} $R9 != "0"
              ${AndIf} ${FileExists} "${DSB_RECOVERY_SCRIPT}"
                ; Explicitly mark the update incomplete and SnapComplete=0 before
                ; snapshotting; customInstall writes Completed=1 only after verifying
                ; the new installation is intact.
                StrCpy $R9 "0"
                ClearErrors
                WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "Completed" "0"
                WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapComplete" "0"
                WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "InstallDir" "$INSTDIR"
                WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "RollbackDir" "${DSB_ROLLBACK}"
                WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "Executable" "$R7"
                WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "InstallRegKey" "${INSTALL_REGISTRY_KEY}"
                WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "UninstallRegKey" "${UNINSTALL_REGISTRY_KEY}"
                ${If} ${Errors}
                  StrCpy $R9 "1"
                ${EndIf}

                ; Snapshot essential install and uninstall registry metadata before the old
                ; uninstaller removes them. Track write errors across every WriteRegStr;
                ; any failure aborts arming immediately without writing SnapComplete=1 or RunOnce.
                ${If} $R9 == "0"
                  ClearErrors
                  ReadRegStr $R6 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
                  ${If} $R6 != ""
                    ClearErrors
                    WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapUninstallString" "$R6"
                    ${If} ${Errors}
                      StrCpy $R9 "1"
                    ${EndIf}
                    ${If} $R9 == "0"
                      ClearErrors
                      ReadRegStr $R6 HKCU "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"
                      ClearErrors
                      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapQuietUninstallString" "$R6"
                      ${If} ${Errors}
                        StrCpy $R9 "1"
                      ${EndIf}
                    ${EndIf}
                    ${If} $R9 == "0"
                      ClearErrors
                      ReadRegStr $R6 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayName"
                      ClearErrors
                      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapDisplayName" "$R6"
                      ${If} ${Errors}
                        StrCpy $R9 "1"
                      ${EndIf}
                    ${EndIf}
                    ${If} $R9 == "0"
                      ClearErrors
                      ReadRegStr $R6 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
                      ClearErrors
                      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapDisplayVersion" "$R6"
                      ${If} ${Errors}
                        StrCpy $R9 "1"
                      ${EndIf}
                    ${EndIf}
                    ${If} $R9 == "0"
                      ClearErrors
                      ReadRegStr $R6 HKCU "${UNINSTALL_REGISTRY_KEY}" "Publisher"
                      ClearErrors
                      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapPublisher" "$R6"
                      ${If} ${Errors}
                        StrCpy $R9 "1"
                      ${EndIf}
                    ${EndIf}
                    ${If} $R9 == "0"
                      ClearErrors
                      ReadRegStr $R6 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayIcon"
                      ClearErrors
                      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapDisplayIcon" "$R6"
                      ${If} ${Errors}
                        StrCpy $R9 "1"
                      ${EndIf}
                    ${EndIf}
                  ${EndIf}
                ${EndIf}

                ${If} $R9 == "0"
                  ClearErrors
                  ReadRegStr $R6 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
                  ${If} $R6 != ""
                    ClearErrors
                    WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapInstallLocation" "$R6"
                    ${If} ${Errors}
                      StrCpy $R9 "1"
                    ${EndIf}
                  ${Else}
                    ClearErrors
                    ReadRegStr $R6 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapInstallLocation"
                    ${If} $R6 == ""
                      ClearErrors
                      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapInstallLocation" "$INSTDIR"
                      ${If} ${Errors}
                        StrCpy $R9 "1"
                      ${EndIf}
                    ${EndIf}
                  ${EndIf}
                ${EndIf}

                ${If} $R9 == "0"
                  ClearErrors
                  ReadRegStr $R6 HKCU "${INSTALL_REGISTRY_KEY}" "KeepShortcuts"
                  ${If} $R6 != ""
                    ClearErrors
                    WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapKeepShortcuts" "$R6"
                    ${If} ${Errors}
                      StrCpy $R9 "1"
                    ${EndIf}
                  ${EndIf}
                ${EndIf}

                ${If} $R9 == "0"
                  ClearErrors
                  ReadRegStr $R6 HKCU "${INSTALL_REGISTRY_KEY}" "ShortcutName"
                  ${If} $R6 != ""
                    ClearErrors
                    WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapShortcutName" "$R6"
                    ${If} ${Errors}
                      StrCpy $R9 "1"
                    ${EndIf}
                  ${EndIf}
                ${EndIf}

                ${If} $R9 == "0"
                  ClearErrors
                  ReadRegStr $R6 HKCU "${INSTALL_REGISTRY_KEY}" "MenuDirectory"
                  ${If} $R6 != ""
                    ClearErrors
                    WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapMenuDirectory" "$R6"
                    ${If} ${Errors}
                      StrCpy $R9 "1"
                    ${EndIf}
                  ${EndIf}
                ${EndIf}

                ${If} $R9 == "0"
                  ClearErrors
                  WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "SnapComplete" "1"
                  ${IfNot} ${Errors}
                    ClearErrors
                    WriteRegStr HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}" 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${DSB_RECOVERY_SCRIPT}"'
                    ${IfNot} ${Errors}
                      StrCpy $dsbRecoveryArmed "1"
                    ${EndIf}
                  ${EndIf}
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        ${EndIf}
      ${EndIf}
      ${If} $dsbRecoveryArmed != "1"
        Delete "${DSB_RECOVERY_SCRIPT_TMP}"
        ${If} $dsbHadPriorRecovery != "1"
          DeleteRegValue HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"
          DeleteRegKey HKCU "${DSB_RECOVERY_REG_KEY}"
          Delete "${DSB_RECOVERY_SCRIPT}"
        ${EndIf}
      ${EndIf}
      ClearErrors
    ${EndIf}
  ${EndIf}
!macroend

; Remove orphaned NSIS extraction directories left in %TEMP% by earlier
; interrupted DS Bot updates, while skipping the active $PLUGINSDIR, any
; top-level reparse point (junction/symlink), any sibling dir holding an active
; installer.lock, and any non-DS-Bot folder.
!macro dsbCleanupStaleTempDirs
  ClearErrors
  FindFirst $R0 $R1 "$TEMP\ns*.tmp"
  ${DoWhile} $R1 != ""
    StrCpy $R2 "$TEMP\$R1"
    ${If} "$R2" != "$PLUGINSDIR"
      System::Call 'kernel32::GetFileAttributesW(w R2) i .R3'
      ${If} $R3 != -1
        IntOp $R4 $R3 & 0x400
        IntOp $R5 $R3 & 0x10
        ${If} $R4 == 0
        ${AndIf} $R5 != 0
          ${If} ${FileExists} "$R2\${DSB_TEMP_MARKER}"
          ${OrIf} ${FileExists} "$R2\7z-out\${APP_EXECUTABLE_FILENAME}"
          ${OrIf} ${FileExists} "$R2\old-install\${APP_EXECUTABLE_FILENAME}"
          ${OrIf} ${FileExists} "$R2\7z-out\${DSB_LEGACY_EXECUTABLE}"
          ${OrIf} ${FileExists} "$R2\old-install\${DSB_LEGACY_EXECUTABLE}"
            ; Skip sibling temp dirs whose installer.lock is held open by another
            ; live installer/uninstaller process.
            StrCpy $R5 "0"
            ${If} ${FileExists} "$R2\installer.lock"
              StrCpy $R4 "$R2\installer.lock"
              System::Call 'kernel32::GetFileAttributesW(w R4) i .R3'
              ${If} $R3 != -1
                IntOp $R3 $R3 & 0x410
                ${If} $R3 == 0
                  System::Call 'kernel32::CreateFileW(w R4, i 0x40000000, i 0, p 0, i 3, i 0x80, p 0) p .R3'
                  ${If} $R3 == ""
                  ${OrIf} $R3 == "0"
                  ${OrIf} $R3 == "-1"
                    StrCpy $R5 "1"
                  ${Else}
                    System::Call 'kernel32::CloseHandle(p R3)'
                  ${EndIf}
                ${EndIf}
              ${EndIf}
            ${EndIf}
            ${If} $R5 == "0"
              !insertmacro dsbSafeRemoveDir "$R2"
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    FindNext $R0 $R1
  ${Loop}
  ${If} $R0 != ""
    FindClose $R0
  ${EndIf}
  ClearErrors
!macroend

; The old uninstaller may remove $INSTDIR before the new payload is extracted.
; Publish the fallback outside $INSTDIR and $PLUGINSDIR before that can happen.
; For silent auto-updates, if backup publication or RunOnce recovery arming fails,
; abort BEFORE uninstallOldVersion runs so the working old install is never removed
; without a verified rollback and armed recovery.
!macro customInit
  ClearErrors
  CreateDirectory "${DSB_UPDATER_DIR}"
  ; Hold an exclusive handle (dwShareMode=0, FILE_FLAG_DELETE_ON_CLOSE) for the
  ; lifetime of this installer so startup cleanup never deletes active temp dirs.
  StrCpy $dsbInstallerLockHandle "0"
  StrCpy $dsbPluginsLockHandle "0"
  StrCpy $dsbRecoveryArmed "0"
  StrCpy $dsbHadPriorRecovery "0"
  StrCpy $dsbRollbackPreexisted "0"
  StrCpy $dsbRestoreTarget ""
  StrCpy $R0 "${DSB_INSTALLER_LOCK}"
  System::Call 'kernel32::CreateFileW(w R0, i 0x40000000, i 0, p 0, i 2, i 0x04000080, p 0) p .r0'
  StrCpy $dsbInstallerLockHandle $0
  ClearErrors

  ${If} ${Silent}
  ${AndIf} ${isUpdated}
    InitPluginsDir
    ClearErrors
    FileOpen $R9 "$PLUGINSDIR\${DSB_TEMP_MARKER}" w
    ${IfNot} ${Errors}
      FileWrite $R9 "dsbot"
      FileClose $R9
    ${EndIf}
    ClearErrors
    StrCpy $R0 "$PLUGINSDIR\installer.lock"
    System::Call 'kernel32::CreateFileW(w R0, i 0x40000000, i 0, p 0, i 2, i 0x04000080, p 0) p .r0'
    StrCpy $dsbPluginsLockHandle $0
    ClearErrors

    StrCpy $R8 "${APP_EXECUTABLE_FILENAME}"
    ${IfNot} ${FileExists} "$INSTDIR\$R8"
      StrCpy $R8 "${DSB_LEGACY_EXECUTABLE}"
    ${EndIf}

    ; A retry must not replace the fallback with a partially installed version.
    Push "${DSB_ROLLBACK}\resources\app.asar"
    Call dsbGetFileSize
    Pop $R6
    ${If} $R6 != 0
      StrCpy $R7 "${APP_EXECUTABLE_FILENAME}"
      ${IfNot} ${FileExists} "${DSB_ROLLBACK}\$R7"
        StrCpy $R7 "${DSB_LEGACY_EXECUTABLE}"
      ${EndIf}
      Push "${DSB_ROLLBACK}\$R7"
      Call dsbGetFileSize
      Pop $R7
      ${If} $R7 == 0
        StrCpy $R6 "0"
      ${EndIf}
    ${EndIf}
    Push "$INSTDIR\$R8"
    Call dsbGetFileSize
    Pop $R5
    Push "$INSTDIR\resources\app.asar"
    Call dsbGetFileSize
    Pop $R4

    StrCpy $R9 "0"
    ${If} $R6 != 0
      StrCpy $dsbRollbackPreexisted "1"
      StrCpy $R9 "1"
    ${ElseIf} $R5 != 0
    ${AndIf} $R4 != 0
      StrCpy $R9 "1"
      !insertmacro dsbSafeRemoveDir "${DSB_ROLLBACK_STAGING}"
      IfFileExists "${DSB_ROLLBACK_STAGING}" rollbackBackupFailed
      ClearErrors
      CreateDirectory "${DSB_ROLLBACK_STAGING}"
      IfErrors rollbackBackupFailed
      CopyFiles /SILENT "$INSTDIR\*" "${DSB_ROLLBACK_STAGING}"
      IfErrors rollbackBackupFailed
      Push "${DSB_ROLLBACK_STAGING}\$R8"
      Call dsbGetFileSize
      Pop $R3
      Push "${DSB_ROLLBACK_STAGING}\resources\app.asar"
      Call dsbGetFileSize
      Pop $R2
      ${If} $R3 != $R5
      ${OrIf} $R2 != $R4
        Goto rollbackBackupFailed
      ${EndIf}
      !insertmacro dsbSafeRemoveDir "${DSB_ROLLBACK}"
      ClearErrors
      Rename "${DSB_ROLLBACK_STAGING}" "${DSB_ROLLBACK}"
      IfErrors rollbackBackupFailed
    ${Else}
      ; No pre-existing verified rollback exists and old install files could not
      ; be read (e.g. locked/unreadable). If a registered (per-user or per-machine)
      ; or on-disk old install exists, abort BEFORE uninstallOldVersion runs unprotected.
      StrCpy $R2 "0"
      ClearErrors
      ReadRegStr $R3 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
      ${If} $R3 != ""
        StrCpy $R2 "1"
      ${EndIf}
      ${If} $R2 == "0"
        ClearErrors
        ReadRegStr $R3 HKCU "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"
        ${If} $R3 != ""
          StrCpy $R2 "1"
        ${EndIf}
      ${EndIf}
      ${If} $R2 == "0"
        ClearErrors
        ReadRegStr $R3 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
        ${If} $R3 != ""
          StrCpy $R2 "1"
        ${EndIf}
      ${EndIf}
      ${If} $R2 == "0"
        ClearErrors
        ReadRegStr $R3 HKLM "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
        ${If} $R3 != ""
          StrCpy $R2 "1"
        ${EndIf}
      ${EndIf}
      ${If} $R2 == "0"
        ClearErrors
        ReadRegStr $R3 HKLM "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"
        ${If} $R3 != ""
          StrCpy $R2 "1"
        ${EndIf}
      ${EndIf}
      ${If} $R2 == "0"
        ClearErrors
        ReadRegStr $R3 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
        ${If} $R3 != ""
          StrCpy $R2 "1"
        ${EndIf}
      ${EndIf}
      ${If} $R2 == "0"
        ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ${OrIf} ${FileExists} "$INSTDIR\${DSB_LEGACY_EXECUTABLE}"
        ${OrIf} ${FileExists} "$INSTDIR\resources\app.asar"
          StrCpy $R2 "1"
        ${EndIf}
      ${EndIf}
      ClearErrors
      ${If} $R2 == "1"
        Goto rollbackBackupFailed
      ${EndIf}
    ${EndIf}

    ${If} $R9 == "1"
      !insertmacro dsbArmRecovery
      ${If} $dsbRecoveryArmed != "1"
        Goto rollbackBackupFailed
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Goto rollbackBackupDone
  rollbackBackupFailed:
    !insertmacro dsbSafeRemoveDir "${DSB_ROLLBACK_STAGING}"
    ${If} $dsbRollbackPreexisted != "1"
      !insertmacro dsbSafeRemoveDir "${DSB_ROLLBACK}"
    ${EndIf}
    Delete "$PLUGINSDIR\${DSB_TEMP_MARKER}"
    ClearErrors
    ${If} ${Silent}
      DetailPrint "Could not prepare rollback backup or recovery. Aborting silent update."
      Call dsbReleaseInstallerLock
      SetErrorLevel 1
      Abort
    ${EndIf}
    DetailPrint "Could not save a rollback copy. Continuing the update."
  rollbackBackupDone:
    ClearErrors
!macroend

!macro customInstall
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 dsbInstallVerifyFailed
  IfFileExists "$INSTDIR\resources\app.asar" 0 dsbInstallVerifyFailed
  IfFileExists "$INSTDIR\${DSB_INSTALL_MANIFEST}" 0 dsbInstallVerifyFailed
  Push "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  Call dsbGetFileSize
  Pop $R0
  ${If} $R0 == 0
    Goto dsbInstallVerifyFailed
  ${EndIf}
  Push "$INSTDIR\resources\app.asar"
  Call dsbGetFileSize
  Pop $R0
  ${If} $R0 == 0
    Goto dsbInstallVerifyFailed
  ${EndIf}
  Push "$INSTDIR"
  Call dsbVerifyInstallManifest
  Pop $R0
  ${If} $R0 != "1"
    Goto dsbInstallVerifyFailed
  ${EndIf}
  ; Mark completion only AFTER verifying the new install is intact and matches the manifest.
  ; A power cut after this point causes recover.ps1 to retire rollback without
  ; overwriting $INSTDIR.
  WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "Completed" "1"
  IfFileExists "${DSB_ROLLBACK}\resources\app.asar" 0 rollbackCleanupDone
  ClearErrors
  Rename "${DSB_ROLLBACK}" "${DSB_ROLLBACK_STAGING}"
  ${IfNot} ${Errors}
    !insertmacro dsbSafeRemoveDir "${DSB_ROLLBACK_STAGING}"
  ${Else}
    !insertmacro dsbSafeRemoveDir "${DSB_ROLLBACK}"
  ${EndIf}
  rollbackCleanupDone:
    DeleteRegValue HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"
    DeleteRegKey HKCU "${DSB_RECOVERY_REG_KEY}"
    Delete "${DSB_RECOVERY_SCRIPT}"
    Delete "${DSB_RECOVERY_SCRIPT_TMP}"
    !insertmacro dsbCleanupStaleTempDirs
    Call dsbReleaseInstallerLock
    ClearErrors
    Goto dsbCustomInstallDone
  dsbInstallVerifyFailed:
    DetailPrint "Installation verification failed. Restoring previous version."
    Call dsbRestoreRollback
    !insertmacro dsbCleanupStaleTempDirs
    Call dsbReleaseInstallerLock
    SetErrorLevel 1
    Abort
  dsbCustomInstallDone:
!macroend

; The LANG_* symbols exist only after addLangs, which runs just before this
; hook; a LangString for a language the build does not load would create a
; phantom language table (makensis warning 6040, treated as error).
!macro customHeader
  !ifdef LANG_SIMPCHINESE
    LangString dsbInstDirNotWritable ${LANG_SIMPCHINESE} "无法写入「$dsbCheckTarget」。请换一个位置。"
  !endif
  !ifdef LANG_ENGLISH
    LangString dsbInstDirNotWritable ${LANG_ENGLISH} "Cannot write to $dsbCheckTarget. Choose another location."
  !endif
  !ifndef BUILD_UNINSTALLER
    Var /GLOBAL dsbInstallerLockHandle
    Var /GLOBAL dsbPluginsLockHandle
    Var /GLOBAL dsbRecoveryArmed
    Var /GLOBAL dsbHadPriorRecovery
    Var /GLOBAL dsbRollbackPreexisted
    Var /GLOBAL dsbRestoreTarget

    ; Validate that a recovery/rollback target path is a non-empty local drive
    ; subdirectory (never empty, relative, UNC, drive root, or dot-traversal)
    ; and, if it currently exists, is a real directory (not a reparse point /
    ; junction / symlink or regular file). Pops target path; pushes "1" or "0".
    Function dsbValidateTargetDir
      Exch $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5

      StrCpy $R5 "0"
      StrCpy $R1 "$R0"
      ${Do}
        StrCpy $R2 $R1 1 -1
        ${If} $R2 == "\"
        ${OrIf} $R2 == "/"
          StrCpy $R1 $R1 -1
        ${Else}
          ${ExitDo}
        ${EndIf}
      ${Loop}

      StrLen $R2 $R1
      ${If} $R1 != ""
      ${AndIf} $R2 > 3
        StrCpy $R3 $R1 2 1
        StrCpy $R4 $R1 1 0
        ${If} $R3 == ":\"
        ${AndIf} $R4 != " "
        ${AndIf} $R4 != "\"
        ${AndIf} $R4 != "/"
        ${AndIf} $R4 != ":"
          StrCpy $R4 "0"
          StrCpy $R3 3
          ${DoWhile} $R3 < $R2
            StrCpy $R0 $R1 1 $R3
            ${If} $R0 == "\"
            ${OrIf} $R0 == "/"
              IntOp $R3 $R3 + 1
            ${Else}
              StrCpy $R0 $R3
              ${DoWhile} $R0 < $R2
                StrCpy $R4 $R1 1 $R0
                ${If} $R4 == "\"
                ${OrIf} $R4 == "/"
                  ${ExitDo}
                ${EndIf}
                IntOp $R0 $R0 + 1
              ${Loop}
              IntOp $R4 $R0 - $R3
              StrCpy $R4 $R1 $R4 $R3
              ${If} $R4 == "."
              ${OrIf} $R4 == ".."
                StrCpy $R4 "1"
                ${ExitDo}
              ${EndIf}
              StrCpy $R4 "0"
              StrCpy $R3 $R0
            ${EndIf}
          ${Loop}

          ${If} $R4 == "0"
            ClearErrors
            System::Call 'kernel32::GetFileAttributesW(w R1) i .R3 ?e'
            Pop $R4
            ${If} $R3 == -1
              ${If} $R4 == 2
              ${OrIf} $R4 == 3
                StrCpy $R5 "1"
              ${EndIf}
            ${Else}
              IntOp $R4 $R3 & 0x400
              IntOp $R3 $R3 & 0x10
              ${If} $R4 == 0
              ${AndIf} $R3 != 0
                StrCpy $R5 "1"
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}

      StrCpy $R0 $R5
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
      ClearErrors
    FunctionEnd

    ; Return file byte size on the stack, or 0 if missing, empty, or unreadable.
    Function dsbGetFileSize
      Exch $R0
      Push $R1
      Push $R2
      StrCpy $R2 "0"
      ${If} ${FileExists} "$R0"
        ClearErrors
        FileOpen $R1 "$R0" r
        ${IfNot} ${Errors}
          FileSeek $R1 0 END $R2
          FileClose $R1
        ${EndIf}
        ClearErrors
      ${EndIf}
      StrCpy $R0 $R2
      Pop $R2
      Pop $R1
      Exch $R0
    FunctionEnd

    ; Verify every entry in <dir>\resources\dsb-install-manifest.txt exists and matches
    ; its exact expected byte size (format: <size>|<relative-win-path>, one per line).
    ; Also requires both ${APP_EXECUTABLE_FILENAME} and resources\app.asar to be verified
    ; by the manifest. Pops target dir; pushes "1" on success or "0" on failure.
    Function dsbVerifyInstallManifest
      Exch $0
      Push $1
      Push $2
      Push $3
      Push $4
      Push $5
      Push $6
      Push $7
      Push $8
      Push $9
      Push $R0
      Push $R1

      StrCpy $R0 "0"
      StrCpy $8 "0"
      StrCpy $9 "0"

      StrCpy $R1 "$0\${DSB_INSTALL_MANIFEST}"
      ${IfNot} ${FileExists} "$R1"
        Goto dsbManifestDone
      ${EndIf}
      Push "$R1"
      Call dsbGetFileSize
      Pop $7
      ${If} $7 == 0
        Goto dsbManifestDone
      ${EndIf}

      ClearErrors
      FileOpen $1 "$R1" r
      IfErrors dsbManifestDone

      ${Do}
        ClearErrors
        FileRead $1 $2
        ${If} ${Errors}
        ${AndIf} $2 == ""
          ${ExitDo}
        ${EndIf}

        ${Do}
          StrCpy $3 $2 1 -1
          ${If} $3 == "$\r"
          ${OrIf} $3 == "$\n"
            StrCpy $2 $2 -1
          ${Else}
            ${ExitDo}
          ${EndIf}
        ${Loop}

        ${If} $2 == ""
          ${Continue}
        ${EndIf}

        StrLen $R1 $2
        StrCpy $4 0
        ${DoWhile} $4 < $R1
          StrCpy $3 $2 1 $4
          ${If} $3 == "|"
            ${ExitDo}
          ${EndIf}
          IntOp $4 $4 + 1
        ${Loop}

        ${If} $4 == 0
        ${OrIf} $4 >= $R1
          FileClose $1
          Goto dsbManifestDone
        ${EndIf}

        StrCpy $5 $2 $4
        IntOp $4 $4 + 1
        StrCpy $6 $2 "" $4
        ${If} $5 == ""
        ${OrIf} $5 == "0"
        ${OrIf} $6 == ""
          FileClose $1
          Goto dsbManifestDone
        ${EndIf}

        ${IfNot} ${FileExists} "$0\$6"
          FileClose $1
          Goto dsbManifestDone
        ${EndIf}
        Push "$0\$6"
        Call dsbGetFileSize
        Pop $7
        ${If} $7 == 0
        ${OrIf} $7 != $5
          FileClose $1
          Goto dsbManifestDone
        ${EndIf}

        ${If} $6 == "${APP_EXECUTABLE_FILENAME}"
          StrCpy $8 "1"
        ${ElseIf} $6 == "resources\app.asar"
          StrCpy $9 "1"
        ${EndIf}
      ${Loop}

      FileClose $1
      ${If} $8 == "1"
      ${AndIf} $9 == "1"
        StrCpy $R0 "1"
      ${EndIf}

      dsbManifestDone:
      ClearErrors
      StrCpy $0 $R0
      Pop $R1
      Pop $R0
      Pop $9
      Pop $8
      Pop $7
      Pop $6
      Pop $5
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Exch $0
    FunctionEnd

    ; Reparse-point-safe recursive directory removal. Checks FILE_ATTRIBUTE_REPARSE_POINT
    ; (0x400) before recursing so NTFS junctions and symlinks are unlinked without
    ; ever enumerating or deleting their targets.
    Function dsbSafeRemoveDir
      Exch $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5

      ClearErrors
      System::Call 'kernel32::GetFileAttributesW(w R0) i .R1'
      ${If} $R1 != -1
        IntOp $R2 $R1 & 0x400
        ${If} $R2 != 0
          IntOp $R2 $R1 & 0x10
          ${If} $R2 != 0
            RMDir "$R0"
          ${Else}
            Delete "$R0"
          ${EndIf}
        ${Else}
          IntOp $R2 $R1 & 0x10
          ${If} $R2 == 0
            SetFileAttributes "$R0" NORMAL
            Delete "$R0"
          ${Else}
            ClearErrors
            FindFirst $R3 $R4 "$R0\*"
            ${DoWhile} $R4 != ""
              ${If} $R4 != "."
              ${AndIf} $R4 != ".."
                StrCpy $R5 "$R0\$R4"
                Push $R5
                Call dsbSafeRemoveDir
              ${EndIf}
              FindNext $R3 $R4
            ${Loop}
            ${If} $R3 != ""
              FindClose $R3
            ${EndIf}
            SetFileAttributes "$R0" NORMAL
            RMDir "$R0"
          ${EndIf}
        ${EndIf}
      ${EndIf}

      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      ClearErrors
    FunctionEnd

    ; Clear all children of a real (non-reparse) directory without removing the
    ; directory itself. Never enumerates inside a reparse point.
    ; Pops target path; pushes "1" if target is absent or a real directory that is
    ; verified empty after clearing, or "0" if target is a reparse point, non-directory,
    ; inaccessible, or still has remaining children after clearing.
    Function dsbSafeClearDir
      Exch $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R5
      Push $R6
      Push $R7
      Push $R8
      Push $R9

      StrCpy $R6 "0"
      ClearErrors
      System::Call 'kernel32::GetFileAttributesW(w R0) i .R1 ?e'
      Pop $R2
      ${If} $R1 == -1
        ${If} $R2 == 2
        ${OrIf} $R2 == 3
          StrCpy $R6 "1"
        ${EndIf}
      ${Else}
        IntOp $R2 $R1 & 0x400
        IntOp $R5 $R1 & 0x10
        ${If} $R2 == 0
        ${AndIf} $R5 != 0
          ClearErrors
          FindFirst $R3 $R4 "$R0\*"
          ${IfNot} ${Errors}
          ${AndIf} $R3 != ""
            ${DoWhile} $R4 != ""
              ${If} $R4 != "."
              ${AndIf} $R4 != ".."
                StrCpy $R5 "$R0\$R4"
                Push $R5
                Call dsbSafeRemoveDir
              ${EndIf}
              FindNext $R3 $R4
            ${Loop}
            FindClose $R3
          ${EndIf}

          ; Confirm the directory is readable and has zero remaining entries using
          ; Win32 FindFirstFileW / FindNextFileW with ?e so mid-enumeration I/O
          ; errors are distinguished from genuine ERROR_NO_MORE_FILES (18).
          ; Only succeed ("1") after seeing "." with 0 non-dot entries and EOF=18.
          System::Alloc 592
          Pop $R7
          ${If} $R7 != ""
          ${AndIf} $R7 != "0"
            StrCpy $R8 "$R0\*"
            StrCpy $R3 "-1"
            System::Call 'kernel32::FindFirstFileW(w R8, p R7) p .R3 ?e'
            Pop $R9
            ${If} $R3 != ""
            ${AndIf} $R3 != "0"
            ${AndIf} $R3 != "-1"
              StrCpy $R5 "0"
              StrCpy $R2 "0"
              StrCpy $R9 "0"
              ${Do}
                StrCpy $R4 ""
                System::Call '*$R7(i, i, i, i, i, i, i, i, i, i, i, &w260.R4)'
                ${If} $R4 == "."
                  StrCpy $R5 "1"
                ${ElseIf} $R4 != ".."
                  StrCpy $R2 "1"
                  ${ExitDo}
                ${EndIf}
                StrCpy $R1 "0"
                System::Call 'kernel32::FindNextFileW(p R3, p R7) i .R1 ?e'
                Pop $R8
                ${If} $R1 == 0
                ${OrIf} $R1 == ""
                  ${If} $R1 == 0
                  ${AndIf} $R8 == 18
                    StrCpy $R9 "1"
                  ${EndIf}
                  ${ExitDo}
                ${EndIf}
              ${Loop}
              System::Call 'kernel32::FindClose(p R3)'
              ${If} $R5 == "1"
              ${AndIf} $R2 == "0"
              ${AndIf} $R9 == "1"
                StrCpy $R6 "1"
              ${EndIf}
            ${EndIf}
            System::Free $R7
          ${EndIf}
        ${EndIf}
      ${EndIf}

      StrCpy $R0 $R6
      Pop $R9
      Pop $R8
      Pop $R7
      Pop $R6
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
      ClearErrors
    FunctionEnd

    ; Release the active installer lock handles (FILE_FLAG_DELETE_ON_CLOSE removes the files).
    Function dsbReleaseInstallerLock
      ${If} $dsbInstallerLockHandle != ""
      ${AndIf} $dsbInstallerLockHandle != "0"
      ${AndIf} $dsbInstallerLockHandle != "-1"
        Push $R0
        StrCpy $R0 $dsbInstallerLockHandle
        System::Call 'kernel32::CloseHandle(p R0)'
        Pop $R0
        StrCpy $dsbInstallerLockHandle "0"
      ${EndIf}
      ${If} $dsbPluginsLockHandle != ""
      ${AndIf} $dsbPluginsLockHandle != "0"
      ${AndIf} $dsbPluginsLockHandle != "-1"
        Push $R0
        StrCpy $R0 $dsbPluginsLockHandle
        System::Call 'kernel32::CloseHandle(p R0)'
        Pop $R0
        StrCpy $dsbPluginsLockHandle "0"
      ${EndIf}
      ClearErrors
    FunctionEnd

    ; Restore snapshotted install and uninstall registry metadata from UpdateRecovery.
    ; Pushes "1" if all registry writes succeeded, or "0" on error.
    Function dsbRestoreRegistry
      Push $R0
      Push $R1
      StrCpy $R1 "1"

      ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapInstallLocation"
      ${If} $R0 == ""
        StrCpy $R0 "$dsbRestoreTarget"
      ${EndIf}
      ${If} $R0 == ""
        StrCpy $R0 "$INSTDIR"
      ${EndIf}
      ClearErrors
      WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation" "$R0"
      ${If} ${Errors}
        StrCpy $R1 "0"
      ${EndIf}
      ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapKeepShortcuts"
      ${If} $R0 != ""
        ClearErrors
        WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "KeepShortcuts" "$R0"
        ${If} ${Errors}
          StrCpy $R1 "0"
        ${EndIf}
      ${EndIf}
      ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapShortcutName"
      ${If} $R0 != ""
        ClearErrors
        WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "ShortcutName" "$R0"
        ${If} ${Errors}
          StrCpy $R1 "0"
        ${EndIf}
      ${EndIf}
      ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapMenuDirectory"
      ${If} $R0 != ""
        ClearErrors
        WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "MenuDirectory" "$R0"
        ${If} ${Errors}
          StrCpy $R1 "0"
        ${EndIf}
      ${EndIf}

      ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapUninstallString"
      ${If} $R0 != ""
        ClearErrors
        WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString" "$R0"
        ${If} ${Errors}
          StrCpy $R1 "0"
        ${EndIf}
        ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapQuietUninstallString"
        ${If} $R0 != ""
          ClearErrors
          WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString" "$R0"
          ${If} ${Errors}
            StrCpy $R1 "0"
          ${EndIf}
        ${EndIf}
        ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapDisplayName"
        ${If} $R0 != ""
          ClearErrors
          WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayName" "$R0"
          ${If} ${Errors}
            StrCpy $R1 "0"
          ${EndIf}
        ${EndIf}
        ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapDisplayVersion"
        ${If} $R0 != ""
          ClearErrors
          WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion" "$R0"
          ${If} ${Errors}
            StrCpy $R1 "0"
          ${EndIf}
        ${EndIf}
        ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapPublisher"
        ${If} $R0 != ""
          ClearErrors
          WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" "Publisher" "$R0"
          ${If} ${Errors}
            StrCpy $R1 "0"
          ${EndIf}
        ${EndIf}
        ReadRegStr $R0 HKCU "${DSB_RECOVERY_REG_KEY}" "SnapDisplayIcon"
        ${If} $R0 != ""
          ClearErrors
          WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayIcon" "$R0"
          ${If} ${Errors}
            StrCpy $R1 "0"
          ${EndIf}
        ${EndIf}
        ClearErrors
        WriteRegDWORD HKCU "${UNINSTALL_REGISTRY_KEY}" "NoModify" 1
        WriteRegDWORD HKCU "${UNINSTALL_REGISTRY_KEY}" "NoRepair" 1
        ${If} ${Errors}
          StrCpy $R1 "0"
        ${EndIf}
      ${EndIf}

      StrCpy $R0 $R1
      Pop $R1
      Exch $R0
      ClearErrors
    FunctionEnd

    ; Unconditionally clear partial target install files (reparse-safe) and restore
    ; ${DSB_ROLLBACK} along with snapshotted install/uninstall registry metadata to
    ; the validated UpdateRecovery\InstallDir target (falling back to $INSTDIR only
    ; if empty), matching recover.ps1. If the target is invalid, a reparse point, or
    ; cannot be cleared completely, aborts without copying or retiring ${DSB_ROLLBACK}.
    Function dsbRestoreRollback
      Push $R4
      Push $R5
      Push $R6
      Push $R7
      Push $R8

      Push "${DSB_ROLLBACK}\resources\app.asar"
      Call dsbGetFileSize
      Pop $R7
      ${If} $R7 != 0
        StrCpy $R8 "${APP_EXECUTABLE_FILENAME}"
        ${IfNot} ${FileExists} "${DSB_ROLLBACK}\$R8"
          StrCpy $R8 "${DSB_LEGACY_EXECUTABLE}"
        ${EndIf}
        Push "${DSB_ROLLBACK}\$R8"
        Call dsbGetFileSize
        Pop $R6
        ${If} $R6 != 0
          ClearErrors
          ReadRegStr $dsbRestoreTarget HKCU "${DSB_RECOVERY_REG_KEY}" "InstallDir"
          ${If} $dsbRestoreTarget == ""
            StrCpy $dsbRestoreTarget "$INSTDIR"
          ${EndIf}
          ${Do}
            StrCpy $R4 $dsbRestoreTarget 1 -1
            ${If} $R4 == "\"
            ${OrIf} $R4 == "/"
              StrCpy $dsbRestoreTarget $dsbRestoreTarget -1
            ${Else}
              ${ExitDo}
            ${EndIf}
          ${Loop}
          Push "$dsbRestoreTarget"
          Call dsbValidateTargetDir
          Pop $R4
          ${If} $R4 == "1"
            StrCpy $INSTDIR "$dsbRestoreTarget"
            SetOutPath "$TEMP"
            !insertmacro dsbSafeClearDir "$dsbRestoreTarget"
            Pop $R4
            ${If} $R4 == "1"
              ClearErrors
              CreateDirectory "$dsbRestoreTarget"
              ${IfNot} ${Errors}
                StrCpy $R5 "$dsbRestoreTarget"
                System::Call 'kernel32::GetFileAttributesW(w R5) i .R4'
                ${If} $R4 != -1
                  IntOp $R5 $R4 & 0x400
                  IntOp $R4 $R4 & 0x10
                  ${If} $R5 == 0
                  ${AndIf} $R4 != 0
                    ClearErrors
                    CopyFiles /SILENT "${DSB_ROLLBACK}\*" "$dsbRestoreTarget"
                    ${IfNot} ${Errors}
                      Push "$dsbRestoreTarget\$R8"
                      Call dsbGetFileSize
                      Pop $R4
                      Push "$dsbRestoreTarget\resources\app.asar"
                      Call dsbGetFileSize
                      Pop $R5
                      ${If} $R4 == $R6
                      ${AndIf} $R5 == $R7
                        StrCpy $R4 "1"
                        ${If} ${FileExists} "${DSB_ROLLBACK}\${DSB_INSTALL_MANIFEST}"
                          Push "$dsbRestoreTarget"
                          Call dsbVerifyInstallManifest
                          Pop $R4
                        ${EndIf}
                        ${If} $R4 == "1"
                          Call dsbRestoreRegistry
                          Pop $R4
                          ${If} $R4 == "1"
                            WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "Completed" "1"
                            ClearErrors
                            Rename "${DSB_ROLLBACK}" "${DSB_ROLLBACK_STAGING}"
                            ${IfNot} ${Errors}
                              !insertmacro dsbSafeRemoveDir "${DSB_ROLLBACK_STAGING}"
                            ${Else}
                              !insertmacro dsbSafeRemoveDir "${DSB_ROLLBACK}"
                            ${EndIf}
                            DeleteRegValue HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"
                            DeleteRegKey HKCU "${DSB_RECOVERY_REG_KEY}"
                            Delete "${DSB_RECOVERY_SCRIPT}"
                            Delete "${DSB_RECOVERY_SCRIPT_TMP}"
                          ${EndIf}
                        ${EndIf}
                      ${EndIf}
                    ${EndIf}
                  ${EndIf}
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}

      Pop $R8
      Pop $R7
      Pop $R6
      Pop $R5
      Pop $R4
      ClearErrors
    FunctionEnd

    ; If an in-flight silent update aborts cleanly, restore the rollback copy
    ; unconditionally instead of leaving $INSTDIR empty or half-written until login.
    Function .onInstFailed
      ${If} ${Silent}
      ${AndIf} ${isUpdated}
        Call dsbRestoreRollback
        !insertmacro dsbCleanupStaleTempDirs
      ${EndIf}
      Call dsbReleaseInstallerLock
      ClearErrors
    FunctionEnd
  !endif
!macroend

; #626: the installer never asks for administrator rights, so a folder the user
; cannot write to only fails halfway through the install, with a misleading
; error. A content-less page between the directory page and the install checks
; that the chosen folder can be created and written to, and sends the user back
; to the directory page when it cannot.
!macro customPageAfterChangeDir
  !ifdef allowToChangeInstallationDirectory
    Var /GLOBAL dsbCheckTarget

    ; The builder's default instFilesPre appends APP_FILENAME when the chosen path
    ; lacks the new product name. An upgrade must keep the registered folder instead.
    !define /redef MUI_PAGE_CUSTOMFUNCTION_PRE dsbInstFilesPre

    Function dsbResolveInstDir
      StrCpy $dsbCheckTarget $INSTDIR
      ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $0 != ""
      ${AndIf} $0 == $INSTDIR
        Return
      ${EndIf}
      Push $INSTDIR
      Call instFilesPre
      StrCpy $dsbCheckTarget $INSTDIR
      Pop $INSTDIR
    FunctionEnd

    Function dsbInstFilesPre
      Call dsbResolveInstDir
      StrCpy $INSTDIR $dsbCheckTarget
    FunctionEnd

    Page custom dsbCheckInstDir

    Function dsbCheckInstDir
      ${if} ${isUpdated}
        Abort
      ${endif}

      ; Probe the same destination that the install page will use.
      Call dsbResolveInstDir

      ; $R1: the nearest ancestor that exists. Folders this check creates are
      ; removed again below, and only as far up as this ancestor.
      StrCpy $R1 $dsbCheckTarget
      ${Do}
        ${If} ${FileExists} "$R1"
          ${ExitDo}
        ${EndIf}
        ${StdUtils.GetParentPath} $R2 "$R1"
        ${If} $R2 == ""
        ${OrIf} $R2 == $R1
          ${ExitDo}
        ${EndIf}
        StrCpy $R1 $R2
      ${Loop}

      ; what the install does right after this: create the folder, write files
      StrCpy $R3 0
      ${IfNot} ${FileExists} "$dsbCheckTarget"
        ClearErrors
        CreateDirectory "$dsbCheckTarget"
        ${If} ${Errors}
          StrCpy $R3 1
        ${EndIf}
      ${EndIf}
      ${If} $R3 == 0
        ClearErrors
        GetTempFileName $R2 "$dsbCheckTarget"
        ${If} ${Errors}
        ${OrIf} $R2 == ""
          StrCpy $R3 1
        ${Else}
          ; updates replace files, so a folder must also allow deleting them
          ClearErrors
          Delete "$R2"
          ${If} ${Errors}
            StrCpy $R3 1
          ${EndIf}
        ${EndIf}
      ${EndIf}

      StrCpy $R4 $dsbCheckTarget
      ${DoWhile} $R4 != $R1
        RMDir "$R4"
        ${StdUtils.GetParentPath} $R2 "$R4"
        ${If} $R2 == ""
        ${OrIf} $R2 == $R4
          ${ExitDo}
        ${EndIf}
        StrCpy $R4 $R2
      ${Loop}

      ${If} $R3 != 0
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(dsbInstDirNotWritable)"
        SendMessage $HWNDPARENT 0x408 -1 0
      ${EndIf}
      Abort
    FunctionEnd
  !endif
!macroend
