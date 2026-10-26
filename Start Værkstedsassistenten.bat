@echo off
if "%~1"=="HIDDEN" goto :MAIN

:: Relancerer sig selv helt skjult - intet terminalvindue, kun dashboardet
set "VBS=%TEMP%\vaerksted_start.vbs"
> "%VBS%" echo Set s = CreateObject("WScript.Shell")
>> "%VBS%" echo s.Run """" ^& WScript.Arguments(0) ^& """ HIDDEN", 0, False
cscript //nologo "%VBS%" "%~f0"
del "%VBS%" >nul 2>&1
exit /b

:MAIN
cd /d "%~dp0"
echo Start: %date% %time% > log.txt

where node >nul 2>&1
if %errorlevel% neq 0 (
    echo Installerer Node.js... >> log.txt
    winget install OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements >> log.txt 2>&1
    set "PATH=%PATH%;%ProgramFiles%\nodejs;%APPDATA%\npm"
    where node >nul 2>&1
    if %errorlevel% neq 0 exit /b 1
)

if not exist "%~dp0node_modules\.bin\playwright" (
    echo Installerer npm-pakker... >> log.txt
    call npm install --prefix "%~dp0" --silent >> log.txt 2>&1
)

node server.js >> log.txt 2>&1
