; Install for the current user only: the installer skips the page that asks
; "for all users or only for me" and never asks for administrator rights.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!define DSB_UPDATER_DIR "$LOCALAPPDATA\dsbot-updater"
!define DSB_ROLLBACK "${DSB_UPDATER_DIR}\rollback"
!define DSB_ROLLBACK_STAGING "${DSB_UPDATER_DIR}\rollback-staging"
!define DSB_RECOVERY_SCRIPT "${DSB_UPDATER_DIR}\recover.ps1"
!define DSB_RECOVERY_REG_KEY "Software\DSBot\UpdateRecovery"
!define DSB_RUNONCE_KEY "Software\Microsoft\Windows\CurrentVersion\RunOnce"
!define DSB_RUNONCE_VALUE "DSBotUpdateRecovery"
!define DSB_LEGACY_EXECUTABLE "DeepSeek Bot.exe"
!define DSB_TEMP_MARKER ".dsbot-installer"

; Register a best-effort RunOnce recovery script after a valid rollback copy is
; published. If a reboot or power cut kills the silent update after the old
; uninstaller empties $INSTDIR, Windows runs this at next login before startup
; shortcuts so the previous working copy is restored automatically (#2428).
!macro dsbArmRecovery
  ${If} ${FileExists} "${DSB_ROLLBACK}\resources\app.asar"
    StrCpy $R7 "${APP_EXECUTABLE_FILENAME}"
    ${IfNot} ${FileExists} "${DSB_ROLLBACK}\$R7"
      StrCpy $R7 "${DSB_LEGACY_EXECUTABLE}"
    ${EndIf}
    ${If} ${FileExists} "${DSB_ROLLBACK}\$R7"
      ClearErrors
      CreateDirectory "${DSB_UPDATER_DIR}"
      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "InstallDir" "$INSTDIR"
      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "RollbackDir" "${DSB_ROLLBACK}"
      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "Executable" "$R7"
      WriteRegStr HKCU "${DSB_RECOVERY_REG_KEY}" "InstallRegKey" "${INSTALL_REGISTRY_KEY}"
      FileOpen $R9 "${DSB_RECOVERY_SCRIPT}" w
      ${IfNot} ${Errors}
        FileWrite $R9 `$$ErrorActionPreference = 'Stop'$\r$\n`
        FileWrite $R9 `$$regPath = 'HKCU:\${DSB_RECOVERY_REG_KEY}'$\r$\n`
        FileWrite $R9 `if (-not (Test-Path $$regPath)) { exit 0 }$\r$\n`
        FileWrite $R9 `$$cfg = Get-ItemProperty -Path $$regPath$\r$\n`
        FileWrite $R9 `$$inst = $$cfg.InstallDir$\r$\n`
        FileWrite $R9 `$$rb = $$cfg.RollbackDir$\r$\n`
        FileWrite $R9 `$$exe = $$cfg.Executable$\r$\n`
        FileWrite $R9 `$$instReg = $$cfg.InstallRegKey$\r$\n`
        FileWrite $R9 `if ([string]::IsNullOrWhiteSpace($$inst) -or [string]::IsNullOrWhiteSpace($$rb) -or [string]::IsNullOrWhiteSpace($$exe)) { exit 0 }$\r$\n`
        FileWrite $R9 `$$asar = Join-Path 'resources' 'app.asar'$\r$\n`
        FileWrite $R9 `$$hasExe = (Test-Path (Join-Path $$inst '${APP_EXECUTABLE_FILENAME}')) -or (Test-Path (Join-Path $$inst $$exe))$\r$\n`
        FileWrite $R9 `$$ok = $$hasExe -and (Test-Path (Join-Path $$inst $$asar))$\r$\n`
        FileWrite $R9 `if (-not $$ok) {$\r$\n`
        FileWrite $R9 `  if ((Test-Path (Join-Path $$rb $$exe)) -and (Test-Path (Join-Path $$rb $$asar))) {$\r$\n`
        FileWrite $R9 `    New-Item -ItemType Directory -Path $$inst -Force | Out-Null$\r$\n`
        FileWrite $R9 `    Get-ChildItem -LiteralPath $$rb -Force | ForEach-Object { Copy-Item -LiteralPath $$_.FullName -Destination $$inst -Recurse -Force }$\r$\n`
        FileWrite $R9 `    $$ok = (Test-Path (Join-Path $$inst $$exe)) -and (Test-Path (Join-Path $$inst $$asar))$\r$\n`
        FileWrite $R9 `    if ($$ok -and -not [string]::IsNullOrWhiteSpace($$instReg)) {$\r$\n`
        FileWrite $R9 `      $$keyPath = 'HKCU:\' + $$instReg$\r$\n`
        FileWrite $R9 `      if (-not (Test-Path $$keyPath)) { New-Item -Path $$keyPath -Force | Out-Null }$\r$\n`
        FileWrite $R9 `      Set-ItemProperty -Path $$keyPath -Name 'InstallLocation' -Value $$inst -ErrorAction SilentlyContinue$\r$\n`
        FileWrite $R9 `    }$\r$\n`
        FileWrite $R9 `  }$\r$\n`
        FileWrite $R9 `}$\r$\n`
        FileWrite $R9 `if ($$ok) {$\r$\n`
        FileWrite $R9 `  Remove-Item -LiteralPath $$rb -Recurse -Force -ErrorAction SilentlyContinue$\r$\n`
        FileWrite $R9 `  Remove-Item -Path $$regPath -Recurse -Force -ErrorAction SilentlyContinue$\r$\n`
        FileWrite $R9 `  Remove-Item -LiteralPath $$PSCommandPath -Force -ErrorAction SilentlyContinue$\r$\n`
        FileWrite $R9 `}$\r$\n`
        FileClose $R9
      ${EndIf}
      ${IfNot} ${Errors}
      ${AndIf} ${FileExists} "${DSB_RECOVERY_SCRIPT}"
        WriteRegStr HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}" 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${DSB_RECOVERY_SCRIPT}"'
      ${Else}
        DeleteRegValue HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"
        DeleteRegKey HKCU "${DSB_RECOVERY_REG_KEY}"
        Delete "${DSB_RECOVERY_SCRIPT}"
      ${EndIf}
      ClearErrors
    ${EndIf}
  ${EndIf}
!macroend

; Remove orphaned NSIS extraction directories left in %TEMP% by earlier
; interrupted DS Bot updates, while skipping the active $PLUGINSDIR and any
; non-DS-Bot installer temp folder.
!macro dsbCleanupStaleTempDirs
  ClearErrors
  FindFirst $R0 $R1 "$TEMP\ns*.tmp"
  ${DoWhile} $R1 != ""
    StrCpy $R2 "$TEMP\$R1"
    ${If} "$R2" != "$PLUGINSDIR"
      ${If} ${FileExists} "$R2\${DSB_TEMP_MARKER}"
      ${OrIf} ${FileExists} "$R2\7z-out\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} ${FileExists} "$R2\old-install\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} ${FileExists} "$R2\7z-out\${DSB_LEGACY_EXECUTABLE}"
      ${OrIf} ${FileExists} "$R2\old-install\${DSB_LEGACY_EXECUTABLE}"
        RMDir /r "$R2"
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
!macro customInit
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

    StrCpy $R8 "${APP_EXECUTABLE_FILENAME}"
    ${IfNot} ${FileExists} "$INSTDIR\$R8"
      StrCpy $R8 "${DSB_LEGACY_EXECUTABLE}"
    ${EndIf}

    ; A retry must not replace the fallback with a partially installed version.
    ${IfNot} ${FileExists} "${DSB_ROLLBACK}\resources\app.asar"
    ${AndIf} ${FileExists} "$INSTDIR\$R8"
    ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
      RMDir /r "${DSB_ROLLBACK_STAGING}"
      IfFileExists "${DSB_ROLLBACK_STAGING}" rollbackBackupFailed
      ClearErrors
      CreateDirectory "${DSB_ROLLBACK_STAGING}"
      IfErrors rollbackBackupFailed
      CopyFiles /SILENT "$INSTDIR\*" "${DSB_ROLLBACK_STAGING}"
      IfErrors rollbackBackupFailed
      IfFileExists "${DSB_ROLLBACK_STAGING}\$R8" 0 rollbackBackupFailed
      IfFileExists "${DSB_ROLLBACK_STAGING}\resources\app.asar" 0 rollbackBackupFailed
      RMDir /r "${DSB_ROLLBACK}"
      ClearErrors
      Rename "${DSB_ROLLBACK_STAGING}" "${DSB_ROLLBACK}"
      IfErrors rollbackBackupFailed
    ${EndIf}
    !insertmacro dsbArmRecovery
  ${EndIf}
  Goto rollbackBackupDone
  rollbackBackupFailed:
    DetailPrint "Could not save a rollback copy. Continuing the update."
    RMDir /r "${DSB_ROLLBACK_STAGING}"
  rollbackBackupDone:
    ClearErrors
!macroend

!macro customInstall
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 dsbInstallVerifyFailed
  IfFileExists "$INSTDIR\resources\app.asar" 0 dsbInstallVerifyFailed
  DeleteRegValue HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"
  DeleteRegKey HKCU "${DSB_RECOVERY_REG_KEY}"
  Delete "${DSB_RECOVERY_SCRIPT}"
  IfFileExists "${DSB_ROLLBACK}\resources\app.asar" 0 rollbackCleanupDone
  ClearErrors
  Rename "${DSB_ROLLBACK}" "${DSB_ROLLBACK_STAGING}"
  IfErrors rollbackCleanupDone
  RMDir /r "${DSB_ROLLBACK_STAGING}"
  rollbackCleanupDone:
    !insertmacro dsbCleanupStaleTempDirs
  dsbInstallVerifyFailed:
    ClearErrors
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
    ; If an in-flight silent update aborts cleanly, restore the rollback copy
    ; immediately instead of leaving $INSTDIR empty until the next login.
    Function .onInstFailed
      ${If} ${Silent}
      ${AndIf} ${isUpdated}
        ${If} ${FileExists} "${DSB_ROLLBACK}\resources\app.asar"
          StrCpy $R8 "${APP_EXECUTABLE_FILENAME}"
          ${IfNot} ${FileExists} "${DSB_ROLLBACK}\$R8"
            StrCpy $R8 "${DSB_LEGACY_EXECUTABLE}"
          ${EndIf}
          ${If} ${FileExists} "${DSB_ROLLBACK}\$R8"
            ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
            ${OrIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
              CreateDirectory "$INSTDIR"
              ClearErrors
              CopyFiles /SILENT "${DSB_ROLLBACK}\*" "$INSTDIR"
              ${IfNot} ${Errors}
              ${AndIf} ${FileExists} "$INSTDIR\$R8"
              ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
                DeleteRegValue HKCU "${DSB_RUNONCE_KEY}" "${DSB_RUNONCE_VALUE}"
                DeleteRegKey HKCU "${DSB_RECOVERY_REG_KEY}"
                Delete "${DSB_RECOVERY_SCRIPT}"
                ClearErrors
                Rename "${DSB_ROLLBACK}" "${DSB_ROLLBACK_STAGING}"
                ${IfNot} ${Errors}
                  RMDir /r "${DSB_ROLLBACK_STAGING}"
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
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
