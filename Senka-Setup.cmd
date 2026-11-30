@echo off
rem ---------------------------------------------------------------------------
rem  Senka setup -- double-click to install or update all of Senka.
rem
rem  This file works on its own: send it to a colleague and they double-click
rem  it. It makes sure Git exists, clones (or updates) Senka into
rem  %USERPROFILE%\senka, and hands over to scripts\install.ps1 for everything
rem  else: Node, the subscription CLIs, the Senka window and its shortcuts, the
rem  VS Code panel, and the start at sign-in.
rem
rem  Senka comes from the public repository Disturbed-Innovations-Group/senka-app:
rem  no GitHub account and no sign-in are needed. A copy installed earlier from
rem  the private repository keeps updating from there.
rem
rem  Run again at any time to update: it pulls, it never resets.
rem  Arguments are passed through to install.ps1, e.g. -SkipApp.
rem ---------------------------------------------------------------------------
setlocal EnableExtensions
title Senka setup

rem SENKA_DIR may be set beforehand to install somewhere else.
if not defined SENKA_DIR set "SENKA_DIR=%USERPROFILE%\senka"
set "SENKA_REPO=https://github.com/Disturbed-Innovations-Group/senka-app.git"

echo.
echo   Senka setup
echo.

rem --- Git: on PATH, in its usual place, or installed now ---------------------
set "GIT_EXE="
where git >nul 2>nul && set "GIT_EXE=git"
if not defined GIT_EXE if exist "%ProgramFiles%\Git\cmd\git.exe" set "GIT_EXE=%ProgramFiles%\Git\cmd\git.exe"
if not defined GIT_EXE if exist "%LOCALAPPDATA%\Programs\Git\cmd\git.exe" set "GIT_EXE=%LOCALAPPDATA%\Programs\Git\cmd\git.exe"
if defined GIT_EXE goto :have_git

where winget >nul 2>nul
if errorlevel 1 goto :no_winget
echo   .. installing Git (Windows may ask for permission)
winget install --id Git.Git -e --silent --accept-source-agreements --accept-package-agreements
rem A program installed a moment ago is not on this window's PATH yet. winget
rem installs Git for all users or, without admin, for this user only.
if exist "%ProgramFiles%\Git\cmd\git.exe" set "GIT_EXE=%ProgramFiles%\Git\cmd\git.exe"
if not defined GIT_EXE if exist "%LOCALAPPDATA%\Programs\Git\cmd\git.exe" set "GIT_EXE=%LOCALAPPDATA%\Programs\Git\cmd\git.exe"
if not defined GIT_EXE goto :no_git

:have_git
rem --- the clone ---------------------------------------------------------------
if exist "%SENKA_DIR%\.git" goto :update
if exist "%SENKA_DIR%" goto :dir_taken

echo   .. downloading Senka into %SENKA_DIR%
"%GIT_EXE%" clone "%SENKA_REPO%" "%SENKA_DIR%"
if errorlevel 1 goto :no_clone
goto :install

:update
rem Pulled here too, so the install script that runs is the newest one. A pull
rem that cannot fast-forward is reported by install.ps1, which pulls again.
echo   .. updating %SENKA_DIR%
rem npm install rewrites the lockfiles, and a rewritten one blocks the pull.
rem Only these three, put back to what was committed (install.ps1 does the same).
"%GIT_EXE%" -C "%SENKA_DIR%" checkout -- package-lock.json app/package-lock.json extension/package-lock.json 2>nul
"%GIT_EXE%" -C "%SENKA_DIR%" pull --ff-only

:install
powershell -NoProfile -ExecutionPolicy Bypass -File "%SENKA_DIR%\scripts\install.ps1" -Dir "%SENKA_DIR%" %*
set "RESULT=%ERRORLEVEL%"
echo.
if not "%RESULT%"=="0" echo   Setup stopped. Read the red line above; nothing you had was removed.
pause
exit /b %RESULT%

:no_winget
echo   X Git is not installed, and winget is not available to install it.
echo     Install Git from https://git-scm.com/download/win and run this again.
goto :fail

:no_git
echo   X Git did not install.
echo     Install Git from https://git-scm.com/download/win and run this again.
goto :fail

:dir_taken
echo   X %SENKA_DIR% exists and is not a Senka copy.
echo     Move that folder away and run this again.
goto :fail

:no_clone
rem No internet looks the same as any other failed clone: say which it is.
curl -s -o nul -m 15 https://github.com
if errorlevel 1 goto :offline
echo   X Senka could not be downloaded from %SENKA_REPO%.
echo     Read the line above, then run this again.
goto :fail

:offline
echo   X Senka could not be downloaded: github.com does not answer from this PC.
echo     Check the internet connection (or a VPN / firewall), then run this again.
goto :fail

:fail
echo.
pause
exit /b 1
