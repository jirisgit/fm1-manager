@echo off
rem Starts the FM-1 suite and opens it in Chrome (or Edge, if Chrome is missing).
setlocal
title FM-1 suite
cd /d "%~dp0"
if not defined PORT set "PORT=4316"

rem Already running? Then only open the browser.
curl.exe -s -m 3 "http://localhost:%PORT%/" 2>nul | findstr /c:"FM-1 suite" >nul
if not errorlevel 1 (
  echo The suite is already running. Opening it.
  start "" chrome "http://localhost:%PORT%" 2>nul || start "" msedge "http://localhost:%PORT%"
  exit /b 0
)

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install version 20 or later from https://nodejs.org and try again.
  pause
  exit /b 1
)

echo Keep this window open while you use the suite. Close it to stop.
echo.
node server.mjs --open
echo.
echo The suite has stopped.
pause
