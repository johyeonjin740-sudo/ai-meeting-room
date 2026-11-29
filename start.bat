@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or later is required.
  echo Install it from https://nodejs.org/
  pause
  exit /b 1
)
start "" http://localhost:8787
node server.js
pause
