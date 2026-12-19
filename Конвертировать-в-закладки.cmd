<# :
@echo off
setlocal
chcp 65001 >nul
title ViBoo - конвертация ссылок в закладки
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$VIBOO_JSON='%~1'; iex ([IO.File]::ReadAllText('%~f0',[Text.Encoding]::UTF8))"
set "RC=%ERRORLEVEL%"
echo.
if not "%RC%"=="0" (
    echo Конвертация не завершена. Прочитайте сообщение выше.
) else (
    echo Конвертация завершена.
)
echo.
pause
exit /b %RC%
#>
$ErrorActionPreference = 'Stop'
try {
    if (-not $VIBOO_JSON) { $VIBOO_JSON = Read-Host 'Перетащите JSON-файл на этот файл или вставьте путь сюда' }
    if (-not $VIBOO_JSON) { Write-Host 'Путь пустой.' -ForegroundColor Red; exit 1 }
    $JsonPath = $VIBOO_JSON.Trim('"').Trim()

    if (-not (Test-Path $JsonPath)) {
        Write-Host "Файл не найден: $JsonPath" -ForegroundColor Red
        exit 1
    }

    $data = Get-Content -Raw -Encoding UTF8 $JsonPath | ConvertFrom-Json

    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('<!DOCTYPE NETSCAPE-Bookmark-file-1>')
    $lines.Add('<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">')
    $lines.Add('<TITLE>Bookmarks</TITLE>')
    $lines.Add('<H1>Bookmarks</H1>')
    $lines.Add('')
    $lines.Add('<DL><p>')

    $count = 0
    foreach ($group in $data.groups) {
        $lines.Add('    <DT><H3>' + [System.Net.WebUtility]::HtmlEncode($group.name) + '</H3>')
        $lines.Add('    <DL><p>')
        foreach ($item in $group.items) {
            $lines.Add('        <DT><A HREF="' + [System.Net.WebUtility]::HtmlEncode($item.url) + '">' + [System.Net.WebUtility]::HtmlEncode($item.title) + '</A>')
            $count++
        }
        $lines.Add('    </DL><p>')
    }
    $lines.Add('</DL>')

    $outPath = [System.IO.Path]::GetDirectoryName($JsonPath) + '\' + [System.IO.Path]::GetFileNameWithoutExtension($JsonPath) + ' - zakladki.html'
    [System.IO.File]::WriteAllLines($outPath, $lines, (New-Object System.Text.UTF8Encoding $true))

    Write-Host ""
    Write-Host "Готово! Добавлено ссылок: $count" -ForegroundColor Green
    Write-Host "Файл сохранён рядом с JSON:" -ForegroundColor Green
    Write-Host $outPath
    Write-Host ""
    Write-Host "Импорт в браузер: Закладки -> Импорт закладок из HTML"
    exit 0
} catch {
    Write-Host ""
    Write-Host "Ошибка: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}