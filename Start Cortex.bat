@echo off
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo First start: installing Cortex...
  call npm install || goto :failed
  call node node_modules\electron\install.js || goto :failed
)
start "" "node_modules\electron\dist\electron.exe" .
exit /b
:failed
echo Install failed. See the messages above.
pause
