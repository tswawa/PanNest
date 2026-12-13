@echo off
setlocal
cd /d "%~dp0"
set "DUAL_DRIVE_HOME=%CD%"
set "TEMP=%CD%\tmp"
set "TMP=%CD%\tmp"
set "ELECTRON_RUN_AS_NODE="
if not exist "%TEMP%" mkdir "%TEMP%"
if exist "release\win-unpacked\PanNest.exe" (
  start "" "release\win-unpacked\PanNest.exe"
  exit /b
)
call npm --prefix app run desktop
