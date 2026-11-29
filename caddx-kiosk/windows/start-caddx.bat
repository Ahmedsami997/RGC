@echo off
REM ==================================================================
REM  CaddX kiosk launcher for Windows
REM  - starts the CaddX server (auto-restarts if it stops)
REM  - opens Microsoft Edge (or Chrome) full-screen in kiosk mode
REM  - camera, microphone and sound are allowed automatically
REM ==================================================================
setlocal
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)

if not exist ".env" (
  echo The .env file is missing. Copy .env.example to .env and put your ANTHROPIC_API_KEY in it.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing CaddX for the first time...
  call npm install --omit=dev
  if errorlevel 1 (
    echo npm install failed. Check the internet connection and try again.
    pause
    exit /b 1
  )
)

REM Start the server in its own minimized window (it restarts itself if it crashes)
start "CaddX Server" /min cmd /c windows\run-server.bat

REM Wait until the server answers (max ~30 seconds)
powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 60 -and -not $ok;$i++){ try{ Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8787/api/health -TimeoutSec 1 | Out-Null; $ok=$true } catch { Start-Sleep -Milliseconds 500 } }; if(-not $ok){ exit 1 }"
if errorlevel 1 (
  echo The CaddX server did not start. Open the "CaddX Server" window to see the error.
  pause
  exit /b 1
)

set "URL=http://localhost:8787/?kiosk=1"
set "PROFILE=%LOCALAPPDATA%\CaddX\BrowserProfile"
set "FLAGS=--kiosk %URL% --edge-kiosk-type=fullscreen --no-first-run --no-default-browser-check --autoplay-policy=no-user-gesture-required --use-fake-ui-for-media-stream --disable-features=Translate --overscroll-history-navigation=0 --disable-pinch --user-data-dir="%PROFILE%""

set "BROWSER="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER (
  echo Microsoft Edge or Google Chrome was not found.
  pause
  exit /b 1
)

REM Keep the kiosk browser open: if it is closed, reopen it after 3 seconds.
:browserloop
"%BROWSER%" %FLAGS%
timeout /t 3 /nobreak >nul
goto browserloop
