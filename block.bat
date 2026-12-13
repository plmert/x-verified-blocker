@echo off
setlocal
cd /d "%~dp0"

where ego-browser >nul 2>&1
if errorlevel 1 (
  echo.
  echo  [ERROR] ego-browser not found in PATH.
  echo  Install ego browser first, or edit this file to point at ego-browser.exe.
  echo.
  pause
  exit /b 1
)

echo.
echo  X verified-author blocker - REAL BLOCK MODE
echo.
echo  This WILL block the verified accounts found on your timeline,
echo  using your own logged-in X session. Blocks must be undone one by
echo  one by hand - X has no "clear block list" button.
echo.
echo  Accounts you follow are skipped. Already-blocked are skipped.
echo  No post text is read.
echo.

set "OK="
set /p OK=Type YES to continue: 
if /i not "%OK%"=="YES" (
  echo.
  echo  Aborted. Nothing was blocked.
  pause
  exit /b 1
)

set "EGO_APPLY=1"

echo.
echo  Running...
echo.

set "HERE=%~dp0"
set "HERE=%HERE:\=/%"
ego-browser nodejs -e "await import('file:///%HERE%block.mjs')"

echo.
echo  Finished. Open last-run.json for the full report.
pause
