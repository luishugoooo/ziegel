!ifndef BUILD_UNINSTALLER
  Var ZiegelAddToPathDialog
  Var ZiegelAddToPathCheckbox
  Var ZiegelAddToPathEnabled

  !macro customInit
    StrCpy $ZiegelAddToPathEnabled "1"
    ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "AddToPath"
    ${If} $0 == "0"
      StrCpy $ZiegelAddToPathEnabled "0"
    ${EndIf}
  !macroend

  !macro customPageAfterChangeDir
    !include "nsDialogs.nsh"

    Page custom ziegelCliOptionsCreate ziegelCliOptionsLeave

    Function ziegelCliOptionsCreate
      ${if} ${isUpdated}
        Abort
      ${endif}

      !insertmacro MUI_HEADER_TEXT "Command-line interface" "Choose whether to add the ziegel CLI to your PATH."
      nsDialogs::Create 1018
      Pop $ZiegelAddToPathDialog
      ${If} $ZiegelAddToPathDialog == error
        Abort
      ${EndIf}

      ${NSD_CreateCheckbox} 0u 10u 100% 12u "Add ziegel command-line tool to PATH"
      Pop $ZiegelAddToPathCheckbox
      ${If} $ZiegelAddToPathEnabled == "1"
        ${NSD_Check} $ZiegelAddToPathCheckbox
      ${Else}
        ${NSD_Uncheck} $ZiegelAddToPathCheckbox
      ${EndIf}

      nsDialogs::Show
    FunctionEnd

    Function ziegelCliOptionsLeave
      ${NSD_GetState} $ZiegelAddToPathCheckbox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $ZiegelAddToPathEnabled "1"
      ${Else}
        StrCpy $ZiegelAddToPathEnabled "0"
      ${EndIf}
    FunctionEnd
  !macroend
!endif

!macro ziegelUpdatePath action
  ${if} $installMode == "all"
    StrCpy $R9 "Machine"
  ${else}
    StrCpy $R9 "User"
  ${endIf}
  InitPluginsDir
  File /oname=$PLUGINSDIR\update-path.ps1 "${BUILD_RESOURCES_DIR}\update-path.ps1"
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\update-path.ps1" -Scope $R9 -Action ${action} -Target "$INSTDIR\resources\bin"`
  Pop $0
  ${If} $0 != 0
    DetailPrint "Could not update PATH ($0)"
  ${EndIf}
  ; Broadcast WM_SETTINGCHANGE ("Environment") so new shells pick up the change.
  System::Call 'user32::SendMessageTimeoutW(p 0xFFFF, i 0x001A, p 0, w "Environment", i 0x0002, i 5000, *p .r1)'
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "AddToPath" "$ZiegelAddToPathEnabled"
  ${If} $ZiegelAddToPathEnabled == "1"
    !insertmacro ziegelUpdatePath "add"
  ${Else}
    !insertmacro ziegelUpdatePath "remove"
  ${EndIf}
!macroend

!macro customUnInstall
  !insertmacro ziegelUpdatePath "remove"
!macroend
