ShowInstDetails nevershow
!define MUI_CUSTOMFUNCTION_GUIINIT CampOneClick
Var CampLaunch

; Hooks precede MUI_LANGUAGE, so use the Windows IDs for English and Simplified Chinese.
LangString CampNewer 1033 "A newer version of Rockfox Camp is already installed."
LangString CampNewer 2052 "已安装更高版本的 Rockfox Camp，未降级。"
LangString CampStartFailed 1033 "Rockfox Camp is installed but could not open. Open it from the Start menu."
LangString CampStartFailed 2052 "Rockfox Camp 已安装，但未能自动打开。请从开始菜单打开。"

; Tauri declares its installer variables after including this file, before this hook.
!macro NSIS_HOOK_PREFINISHPAGE
  Function CampOneClick
    ; Explicit /P and /UPDATE callers own their restart policy. Tauri handles /R and /ARGS.
    ${If} $PassiveMode != 1
    ${AndIf} $UpdateMode != 1
      ${GetOptions} $InstallerArgs "/R" $0
      ${If} ${Errors}
        StrCpy $CampLaunch 1
      ${EndIf}
    ${EndIf}
    StrCpy $PassiveMode 1

    ; Reinstall in place, without invoking the old uninstaller or recreating removed shortcuts.
    ${If} $PreviousInstallDir != ""
    ${OrIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      StrCpy $UpdateMode 1
    ${EndIf}
    ClearErrors
  FunctionEnd

  Function CampProgress
    ShowWindow $mui.Button.Back ${SW_HIDE}
    ShowWindow $mui.Button.Next ${SW_HIDE}
    ShowWindow $mui.Button.Cancel ${SW_HIDE}

    ; Fit the window to the native progress bar at the current DPI and keep it centered.
    System::Call 'user32::GetWindowRect(p $HWNDPARENT, @r0) i.r1'
    ${IfThen} $1 = 0 ${|} Return ${|}
    System::Call '*$0(i.r1, i.r2, i.r3, i.r4)'
    System::Call 'user32::GetWindowRect(p $mui.InstFilesPage.ProgressBar, @r0) i.r5'
    ${IfThen} $5 = 0 ${|} Return ${|}
    System::Call '*$0(i.r5, i, i, i.r6)'
    IntOp $5 $5 - $1
    IntOp $6 $6 - $2
    IntOp $6 $6 + $5
    IntOp $3 $3 - $1
    IntOp $4 $4 + $2
    IntOp $4 $4 - $6
    IntOp $4 $4 / 2
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, ir1, ir4, ir3, ir6, i 0x14)'
  FunctionEnd
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Tauri's .onInit downgrade check runs before GUI initialization for a double-click.
  ${If} $VersionCompareResult = -1
    Abort "$(CampNewer)"
  ${EndIf}
  ${IfNot} ${Silent}
    Call CampProgress
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $CampLaunch = 1
    Call RunMainBinary
    Pop $0
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(CampStartFailed)"
    ${EndIf}
  ${EndIf}
!macroend
