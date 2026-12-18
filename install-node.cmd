@echo off
setlocal
chcp 65001 >nul
title ViBoo - установка Node.js
cd /d "%~dp0"

echo.
echo Проверяю Node.js...
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-node.ps1" %*
set "RC=%ERRORLEVEL%"
echo.
if not "%RC%"=="0" (
    echo Установка Node.js не удалась. Прочитайте сообщение выше.
    echo Можно установить Node.js LTS вручную с https://nodejs.org/ru, затем запустить run.cmd.
) else (
    echo Готово. Теперь запустите run.cmd.
)
echo.
pause
exit /b %RC%
