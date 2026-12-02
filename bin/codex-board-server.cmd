@echo off
setlocal
set "NODE_BIN=node"
where node >nul 2>&1
if not errorlevel 1 goto run
if exist "%ProgramFiles%\nodejs\node.exe" (
  set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
  goto run
)
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" (
  set "NODE_BIN=%LOCALAPPDATA%\Programs\nodejs\node.exe"
  goto run
)
if exist "%NVM_SYMLINK%\node.exe" (
  set "NODE_BIN=%NVM_SYMLINK%\node.exe"
  goto run
)
echo Error: Node.js 20 or newer was not found. Install Node.js or add it to PATH. 1>&2
exit /b 1
:run
"%NODE_BIN%" "%~dp0codex-board-server.mjs" %*
exit /b %errorlevel%
