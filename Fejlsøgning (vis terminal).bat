@echo off
title Værkstedsassistenten - Fejlsøgning
cd /d "%~dp0"
echo ================================================
echo   Kører med synlig terminal til fejlsøgning
echo ================================================
echo.
node server.js
pause
