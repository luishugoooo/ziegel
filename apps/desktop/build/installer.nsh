!macro ziegelUpdatePath action
  ${if} $installMode == "all"
    StrCpy $R9 "Machine"
  ${else}
    StrCpy $R9 "User"
  ${endIf}
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("ZIEGEL_CLI_BIN_DIR", "$INSTDIR\resources\bin").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("ZIEGEL_CLI_PATH_SCOPE", "$R9").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("ZIEGEL_CLI_PATH_ACTION", "${action}").r0'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$target = $$env:ZIEGEL_CLI_BIN_DIR.TrimEnd('\'); $$scope = $$env:ZIEGEL_CLI_PATH_SCOPE; $$action = $$env:ZIEGEL_CLI_PATH_ACTION; $$current = [Environment]::GetEnvironmentVariable('Path', $$scope); $$parts = @(); if ($$current) { $$parts = $$current -split ';' | Where-Object { $$_ -and $$_.Trim() -ne '' } }; $$filtered = @(); foreach ($$p in $$parts) { if ($$p.Trim().TrimEnd('\') -ine $$target) { $$filtered += $$p } }; if ($$action -eq 'add') { $$next = @($$filtered + $$target) -join ';' } else { $$next = $$filtered -join ';' }; if ($$next -ne $$current) { [Environment]::SetEnvironmentVariable('Path', $$next, $$scope) }"`
!macroend

!macro customInstall
  !insertmacro ziegelUpdatePath "add"
!macroend

!macro customUnInstall
  !insertmacro ziegelUpdatePath "remove"
!macroend
