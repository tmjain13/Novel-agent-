@echo off
setlocal

REM Novel Agent - Lightweight Local Execution Companion Launcher (Windows)
REM Binds strictly to 127.0.0.1 loopback. Press Ctrl+C to stop cleanly.

set "SCRIPT_DIR=%~dp0"
set "ROOT_DIR=%SCRIPT_DIR%..\.."

where node >nul 2>&1
if errorlevel 1 (
  echo Error: Node.js 20+ is required. Install it from https://nodejs.org/
  exit /b 1
)

for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set "NODE_MAJOR=%%v"
if %NODE_MAJOR% LSS 20 (
  echo Error: Node.js 20 or newer is required.
  exit /b 1
)

echo Starting Novel Agent Local Companion from: %ROOT_DIR%
echo Loopback only (127.0.0.1). Never exposed to your network.
pushd "%ROOT_DIR%"
call npx tsx companion/src/index.ts
set "EXIT_CODE=%ERRORLEVEL%"
popd
exit /b %EXIT_CODE%
