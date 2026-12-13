@echo off
setlocal
cd /d "%~dp0"

where ego-browser >nul 2>&1
if errorlevel 1 (
  echo.
  echo  [ERROR] ego-browser not found in PATH.
  echo.
  echo  This script drives the ego browser to click X's own "Block" menu.
  echo  Install ego browser first, then make sure "ego-browser" runs
  echo  from a terminal. Alternatively edit this file and put the full
  echo  path to ego-browser.exe in an EGO variable.
  echo.
  pause
  exit /b 1
)

echo.
echo  X verified-author blocker - DRY RUN
echo  Nothing will be blocked. This only reports who WOULD be blocked.
echo  No post text is read. Report: last-run.json
echo.

set "HERE=%~dp0"
set "HERE=%HERE:\=/%"
ego-browser nodejs -e "await import('file:///%HERE%block.mjs')"

echo.
echo  Finished. Open last-run.json for the full report.
pause
