@echo off
setlocal EnableExtensions DisableDelayedExpansion
node.exe -e "var v=process.versions.node.split('.'); process.exit(+v[0] > 24 || (+v[0] === 24 && +v[1] >= 12) ? 0 : 1)" >nul 2>&1
if errorlevel 1 goto need_node
if not exist "%~dp0scripts\start-workspace.ts" goto missing
if not "%~1"=="" goto custom
node.exe "%~dp0scripts\start-workspace.ts"
if "%errorlevel%"=="10" goto running
if errorlevel 1 goto failed
exit /b 0

:running
pause
exit /b 0

:need_node
echo Please install Node.js 24.12.0 or later with npm, then try again.
goto failed

:missing
echo Missing scripts\start-workspace.ts. Extract the complete Agent Workspace package.
goto failed

:custom
echo For a custom project, use npm.cmd start -- "project path" in the workspace folder.

:failed
pause
exit /b 1
