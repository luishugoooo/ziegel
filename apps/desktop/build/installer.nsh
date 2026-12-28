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
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("ZIEGEL_CLI_BIN_DIR", "$INSTDIR\resources\bin").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("ZIEGEL_CLI_PATH_SCOPE", "$R9").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("ZIEGEL_CLI_PATH_ACTION", "${action}").r0'
  ; Read and write the registry key directly with DoNotExpandEnvironmentNames and
  ; RegistryValueKind::ExpandString so REG_EXPAND_SZ entries like %SystemRoot% are
  ; preserved without expansion or downgrading to REG_SZ.
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$target = $$env:ZIEGEL_CLI_BIN_DIR.TrimEnd('\'); $$scope = $$env:ZIEGEL_CLI_PATH_SCOPE; $$action = $$env:ZIEGEL_CLI_PATH_ACTION; if ($$scope -eq 'Machine') { $$hive = [Microsoft.Win32.Registry]::LocalMachine; $$subKey = 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment' } else { $$hive = [Microsoft.Win32.Registry]::CurrentUser; $$subKey = 'Environment' }; $$key = $$hive.OpenSubKey($$subKey, $$true); if (-not $$key -and $$scope -eq 'User' -and $$action -eq 'add') { $$key = $$hive.CreateSubKey($$subKey) }; if (-not $$key) { exit 0 }; try { $$current = [string]$$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$parts = @(); if ($$current) { $$parts = $$current -split ';' | Where-Object { $$_ -and $$_.Trim() -ne '' } }; $$filtered = @(); foreach ($$p in $$parts) { if ($$p.Trim().TrimEnd('\') -ine $$target) { $$filtered += $$p } }; if ($$action -eq 'add') { $$next = @($$filtered + $$target) -join ';' } else { $$next = $$filtered -join ';' }; if ($$next -cne $$current) { $$key.SetValue('Path', $$next, [Microsoft.Win32.RegistryValueKind]::ExpandString) } } finally { $$key.Close() }"`
  Pop $0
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
