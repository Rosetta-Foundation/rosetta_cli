@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0Workspace" || exit /b 1
for %%V in (ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY CLAUDE_CODE_OAUTH_TOKEN) do if defined %%V (
  echo External authentication or billing settings detected. Review START.md before continuing.
  pause
  exit /b 1
)
set "ROSETTA_WORKSPACE=%CD%"
set "ROSETTA_HANDOFF_READER="
set "PATH=%LOCALAPPDATA%\Microsoft\WinGet\Links;%USERPROFILE%\.local\bin;%PATH%"
echo Check your account with /status and /usage before sending any work.
"%~dp0runtime\node.exe" "%~dp0runtime\rosetta.cjs" chat --host claude
if errorlevel 1 (
  pause
  exit /b 1
)
