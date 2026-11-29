@echo off
REM Runs the CaddX server and restarts it automatically if it ever stops.
cd /d "%~dp0.."
:serverloop
node server.js
echo CaddX server stopped. Restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto serverloop
