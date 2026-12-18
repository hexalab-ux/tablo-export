@echo off
setlocal
chcp 65001 >nul
title ViBoo - экспорт Яндекс Табло
cd /d "%~dp0"

set "NODE_EXE="
set "LOCAL_NODE=%LOCALAPPDATA%\ViBoo\yandex-tablo-node\node.exe"
if exist "%LOCAL_NODE%" (
    "%LOCAL_NODE%" --version >nul 2>nul
    if not errorlevel 1 set "NODE_EXE=%LOCAL_NODE%"
)
if not defined NODE_EXE (
    where node >nul 2>nul
    if not errorlevel 1 set "NODE_EXE=node"
)

if not defined NODE_EXE (
    echo.
    echo Node.js не найден.
    echo.
    if exist "%~dp0install-node.cmd" (
        echo Сначала дважды щёлкните install-node.cmd — он установит Node.js локально для этого набора.
        echo Права администратора не нужны, но понадобится интернет.
        echo После установки снова запустите run.cmd.
    ) else (
        echo Установите Node.js LTS с https://nodejs.org/ru
        echo При установке оставьте галочку "Add to PATH", затем запустите run.cmd снова.
    )
    echo.
    pause
    exit /b 1
)

"%NODE_EXE%" "%~dp0yandex-tablo-export.js" %*
set "RC=%ERRORLEVEL%"
echo.
if not "%RC%"=="0" (
    echo Экспорт не завершён. Прочитайте сообщение выше.
    echo Если не получилось, напишите автору ViBoo текст ошибки.
    echo Не отправляйте папку профиля браузера и сами файлы закладок.
) else (
    echo Экспорт завершён.
)
echo.
pause
exit /b %RC%
