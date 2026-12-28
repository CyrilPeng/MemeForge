@echo off
setlocal EnableExtensions

rem Meme Forge development launcher. Keep this window open for logs.
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [Meme Forge] Node.js was not found in PATH.
  echo Install Node.js 22.13 or newer, then run this file again.
  pause
  exit /b 1
)
where npm >nul 2>&1
if errorlevel 1 (
  echo [Meme Forge] npm was not found in PATH.
  echo Install Node.js 22.13 or newer, then run this file again.
  pause
  exit /b 1
)

if not exist "node_modules\.bin\vite.cmd" (
  echo [Meme Forge] Dependencies are missing.
  echo Run npm ci in this folder once, then run this file again.
  pause
  exit /b 1
)

set "PORT_CONFLICT="
for %%P in (5173 8787) do (
  netstat -ano -p tcp | findstr /R /C:":%%P .*LISTENING" >nul
  if not errorlevel 1 (
    echo [Meme Forge] Port %%P is already in use.
    set "PORT_CONFLICT=1"
  )
)
if defined PORT_CONFLICT (
  echo Stop the process using the port, or close the other Meme Forge workspace.
  pause
  exit /b 2
)

echo [Meme Forge] Starting the development workspace...
echo [Meme Forge] Frontend: http://127.0.0.1:5173/
echo [Meme Forge] API:      http://127.0.0.1:8787/
echo [Meme Forge] Press Ctrl+C to stop both services.
echo.
call npm run dev
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [Meme Forge] Development workspace stopped with exit code %EXIT_CODE%.
  pause
)
exit /b %EXIT_CODE%
