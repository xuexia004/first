@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
    echo Set up the Python virtual environment first. See README.md.
    pause
    exit /b 1
)
if not exist "dist\index.html" (
    call npm.cmd run build
    if errorlevel 1 exit /b 1
)
".venv\Scripts\python.exe" -m backend.app --host 127.0.0.1 --port 3000 --deepseek
if errorlevel 1 pause
