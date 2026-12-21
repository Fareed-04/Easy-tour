@echo off
title Easy Tour
cd /d "%~dp0"

rem ---- find Python -------------------------------------------------------
set "PY="
py -3 --version >nul 2>nul && set "PY=py -3"
if not defined PY python --version >nul 2>nul && set "PY=python"
if not defined PY (
  echo.
  echo  Easy Tour needs Python, which is not installed on this computer yet.
  echo.
  echo  1. The Python download page will open now.
  echo  2. Download and run the installer.
  echo  3. On the first screen, tick "Add python.exe to PATH", then click Install Now.
  echo  4. Double-click "Start Easy Tour" again.
  echo.
  start "" "https://www.python.org/downloads/"
  pause
  exit /b 1
)

rem ---- first start: private Python environment ---------------------------
if not exist ".venv\Scripts\python.exe" (
  echo.
  echo  First start: setting up Easy Tour. This takes a few minutes, only once.
  echo.
  %PY% -m venv .venv || goto fail
)
".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q -r requirements.txt || goto fail
rem optional: the small offline AI that fills gaps. The DirectML build uses any
rem graphics card (NVIDIA, AMD or Intel) and falls back to the processor.
".venv\Scripts\python.exe" -c "import onnxruntime" >nul 2>nul || (
  ".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q onnxruntime-directml >nul 2>nul || ".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q onnxruntime >nul 2>nul
)

rem ---- run ------------------------------------------------------------------
".venv\Scripts\python.exe" -m easytour
goto end

:fail
echo.
echo  Something went wrong while setting up Easy Tour. Check your internet
echo  connection and try again. If it keeps failing, delete the ".venv" folder
echo  next to this file and start again.
:end
pause
