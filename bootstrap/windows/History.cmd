@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0Workspace" || exit /b 1
set "ROSETTA_WORKSPACE=%CD%"
"%~dp0runtime\node.exe" "%~dp0runtime\rosetta.cjs" archive
set "result=%ERRORLEVEL%"
pause
exit /b %result%
