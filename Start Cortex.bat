@echo off
cd /d "%~dp0"
set "APP=node_modules\electron\dist\electron.exe"
set "STAMP=node_modules\.cortex-installed"
if not exist "%APP%" goto :install
rem Cortex was updated and needs other parts than those installed here.
fc /b package-lock.json "%STAMP%" >nul 2>nul || goto :install
goto :start

:install
where node >nul 2>nul || goto :nonode
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)" || goto :nonode
echo Installing what Cortex needs. This can take a few minutes...
call npm install || goto :failed
call node node_modules\electron\install.js || goto :failed
copy /y package-lock.json "%STAMP%" >nul

:start
start "" "%APP%" .
exit /b

:nonode
echo Cortex needs Node.js 22.12 or newer. Get it from https://nodejs.org (LTS), then start Cortex again.
if exist "%APP%" goto :old
pause
exit /b 1

:failed
echo Install failed. See the messages above.
if exist "%APP%" goto :old
pause
exit /b 1

:old
echo Starting Cortex with the parts that are already here.
pause
goto :start
