@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" %*
set "result=%errorlevel%"
setlocal EnableDelayedExpansion
if not defined PROJECT_BRIDGE_NO_PAUSE if not "!cmdcmdline: /c =!"=="!cmdcmdline!" pause
exit /b %result%
