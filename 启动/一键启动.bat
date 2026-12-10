@echo off
setlocal
chcp 65001 >nul
title Tick Stock Panel

powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
set "LAUNCH_EXIT_CODE=%errorlevel%"

if not "%LAUNCH_EXIT_CODE%"=="0" (
    echo.
    echo Startup failed. Please check the messages above and the usage guide.
)

echo.
pause
exit /b %LAUNCH_EXIT_CODE%
