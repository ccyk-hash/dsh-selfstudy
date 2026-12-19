@echo off
setlocal
cd /d "%~dp0.."
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js 24+ not found in PATH.
  pause
  endlocal & exit /b 1
)
node scripts\serve-standalone.mjs --open
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" pause
endlocal & exit /b %EXIT_CODE%
