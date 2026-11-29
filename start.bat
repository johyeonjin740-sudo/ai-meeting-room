@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.12 or later is required.
  echo Install it from https://nodejs.org/
  pause
  exit /b 1
)

node -e "const v=process.versions.node.split('.').map(Number); if(v[0]<22||(v[0]===22&&v[1]<12)) process.exit(1)"
if errorlevel 1 (
  echo Node.js 22.12 or later is required for the official ChatGPT sign-in SDK.
  node -v
  pause
  exit /b 1
)

if not exist "vendor\sign-in-with-chatgpt-devkit\packages\local\package.json" (
  echo Initializing the official OpenAI ChatGPT sign-in SDK...
  git submodule update --init --recursive
  if errorlevel 1 (
    echo Could not download the pinned SDK submodule.
    pause
    exit /b 1
  )
)

if not exist "node_modules\\openai\\package.json" (
  echo Installing AI Meeting Room dependencies...
  call npm.cmd install
  if errorlevel 1 (
    echo Dependency installation failed.
    pause
    exit /b 1
  )
)

start "" http://localhost:8787
call npm.cmd start
pause
