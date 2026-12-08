@echo off
setlocal
cd /d "%~dp0"
set "RUN_MODE=%~1"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js chua duoc cai dat. Hay cai Node.js 22 tro len.
  if /i not "%RUN_MODE%"=="--hidden" pause
  exit /b 1
)
where npm >nul 2>&1
if errorlevel 1 (
  echo Khong tim thay npm. Hay cai lai Node.js kem npm.
  if /i not "%RUN_MODE%"=="--hidden" pause
  exit /b 1
)

if not exist "node_modules\ws\package.json" goto INSTALL_DEPS
if not exist "node_modules\@napi-rs\canvas\package.json" goto INSTALL_DEPS
if not exist "node_modules\pdfjs-dist\package.json" goto INSTALL_DEPS
goto START_AGENT

:INSTALL_DEPS
echo Dang cai cac thu vien can thiet cho Print Agent...
if /i "%RUN_MODE%"=="--hidden" (
  call npm install --omit=dev --no-audit --no-fund > "%~dp0agent-setup.log" 2>&1
) else (
  call npm install --omit=dev --no-audit --no-fund
)
if errorlevel 1 (
  echo Cai dependencies that bai. Kiem tra agent-setup.log hoac ket noi Internet.
  if /i not "%RUN_MODE%"=="--hidden" pause
  exit /b 1
)

:START_AGENT
if /i "%RUN_MODE%"=="--hidden" (
  node agent.js >> "%~dp0agent.log" 2>&1
) else (
  node agent.js
  if errorlevel 1 (
    echo Print Agent da dung do gap loi. Kiem tra agent.log neu can.
    pause
  )
)
