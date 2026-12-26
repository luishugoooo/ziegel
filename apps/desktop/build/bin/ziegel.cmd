@echo off
setlocal
set "RESOURCES_DIR=%~dp0.."
set "APP_BIN=%~dp0..\..\Ziegel.exe"

set "FIRST_ARG=%~1"
if /i "%FIRST_ARG:~0,9%"=="ziegel://" (
  start "" "%APP_BIN%" %*
  exit /b %ERRORLEVEL%
)
if /i "%FIRST_ARG%"=="--gui" (
  start "" "%APP_BIN%"
  exit /b %ERRORLEVEL%
)

set "CLI_ENTRY=%RESOURCES_DIR%\app.asar\out\main\cli.js"
if not exist "%RESOURCES_DIR%\app.asar" (
  if exist "%RESOURCES_DIR%\app\out\main\cli.js" (
    set "CLI_ENTRY=%RESOURCES_DIR%\app\out\main\cli.js"
  )
)

set "ELECTRON_RUN_AS_NODE=1"
"%APP_BIN%" "%CLI_ENTRY%" %*
exit /b %ERRORLEVEL%
