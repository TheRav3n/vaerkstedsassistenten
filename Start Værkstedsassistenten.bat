@echo off
title Værkstedsassistenten
cd /d "%~dp0"

:: ================================================
::  Tjek Node.js
:: ================================================
where node >nul 2>&1
if %errorlevel% neq 0 (
    echo  Node.js mangler - installerer via winget...
    winget install OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
    if %errorlevel% neq 0 (
        echo.
        echo  Automatisk installation fejlede.
        echo  Installer Node.js manuelt fra https://nodejs.org og kør igen.
        pause
        exit /b 1
    )
    set "PATH=%PATH%;%ProgramFiles%\nodejs;%APPDATA%\npm"
    where node >nul 2>&1
    if %errorlevel% neq 0 (
        echo.
        echo  Node.js installeret - luk og aaben bat-filen igen for at fortsaette.
        pause
        exit /b 0
    )
    echo  Node.js installeret!
    echo.
)

:: ================================================
::  Tjek npm pakker
:: ================================================
if not exist "%~dp0node_modules\.bin\playwright" (
    echo  Installerer npm pakker...
    call npm install --prefix "%~dp0" --silent
    if %errorlevel% neq 0 (
        echo  npm install fejlede - tjek internetforbindelsen.
        pause
        exit /b 1
    )
    echo  Pakker installeret!
    echo.
)


:: ================================================
::  Start dashboard
:: ================================================
echo ================================================
echo   Værkstedsassistenten starter...
echo   Dashboard åbner i din browser om lidt.
echo ================================================
echo.

node server.js
pause
