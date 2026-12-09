@echo off
rem ---------------------------------------------------------------------------
rem  macOSify - undo the theme
rem
rem  Double-click to put Windows back the way it was: packages that were
rem  installed are removed, every tracked registry value is written back to the
rem  value it had before, the original wallpaper returns and the desktop
rem  shortcut is deleted. Everything it needs is in state.json, so this works
rem  even after a reboot.
rem ---------------------------------------------------------------------------

setlocal
rem 65001 = UTF-8, so Russian output is not mojibake in cmd.exe
chcp 65001 >nul
cd /d "%~dp0"

set "SCRIPT=%~dp0MacOSify.ps1"
if not exist "%SCRIPT%" (
    echo.
    echo   MacOSify.ps1 was not found next to this file.
    echo.
    pause
    exit /b 1
)

set "PS=powershell.exe"
where pwsh.exe >nul 2>&1 && set "PS=pwsh.exe"

"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -Restore -KeepOpen %*

set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" (
    echo.
    echo   Restore exited with code %CODE%. Nothing else was changed.
)

endlocal & exit /b %CODE%
