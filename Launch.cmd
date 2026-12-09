@echo off
rem ---------------------------------------------------------------------------
rem  macOSify - one-click launcher
rem
rem  Double-click this file to open the app. It asks for administrator rights
rem  (the theme writes to HKEY_CURRENT_USER and installs packages with winget),
rem  then runs MacOSify.ps1 from this folder.
rem
rem  Drag-and-drop: you can also run  Launch.cmd -Apply -Only core,taskbar
rem  from a terminal to apply a subset of modules without the GUI.
rem ---------------------------------------------------------------------------

setlocal
rem 65001 = UTF-8, so Russian output is not mojibake in cmd.exe
chcp 65001 >nul
cd /d "%~dp0"

set "SCRIPT=%~dp0MacOSify.ps1"
if not exist "%SCRIPT%" (
    echo.
    echo   MacOSify.ps1 was not found next to this file.
    echo   Keep Launch.cmd, MacOSify.ps1 and the assets folder together.
    echo.
    pause
    exit /b 1
)

set "PS=powershell.exe"
where pwsh.exe >nul 2>&1 && set "PS=pwsh.exe"

rem -NoProfile keeps the session clean; -ExecutionPolicy Bypass avoids the
rem "scripts are disabled on this system" dialog for this one run only.
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -KeepOpen %*

set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" (
    echo.
    echo   macOSify exited with code %CODE%.
    rem 2 means one or more modules failed; 1 means it could not start at all.
    if "%CODE%"=="2" echo   Some modules failed - see the log above.
)

endlocal & exit /b %CODE%
