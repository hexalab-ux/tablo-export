<#
    ViBoo — установка Node.js для экспорта Яндекс Табло.

    Скачивает официальный Node.js LTS (zip для Windows) с nodejs.org,
    сверяет SHA-256 с SHASUMS256.txt и кладёт локальную копию в
    %LOCALAPPDATA%\ViBoo\yandex-tablo-node.

    Права администратора не нужны. Системный Node.js и PATH не изменяются.
    Если подходящий Node.js уже установлен, скрипт ничего не скачивает.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = '',
    [string]$DistBaseUrl = 'https://nodejs.org/dist',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$MinMajor = 18

try {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch { }

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
}

function Get-NodeInfo {
    param([string]$Exe)
    if (-not $Exe) { return $null }
    try {
        $out = & $Exe --version 2>$null
        $v = ($out | Out-String).Trim()
        if ($v -match '^v(\d+)\.(\d+)\.(\d+)') {
            return [pscustomobject]@{ Version = $v; Major = [int]$Matches[1] }
        }
    } catch { }
    return $null
}

function Get-SystemNodeInfo {
    try {
        $cmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cmd -and $cmd.Source) { return Get-NodeInfo -Exe $cmd.Source }
    } catch { }
    return $null
}

function Get-TextContent {
    param($Response)
    if ($Response.Content -is [byte[]]) {
        return [System.Text.Encoding]::UTF8.GetString($Response.Content)
    }
    return [string]$Response.Content
}

# Куда ставим локальную копию.
if ($InstallDir) {
    $target = [System.IO.Path]::GetFullPath($InstallDir)
} else {
    $localAppData = $env:LOCALAPPDATA
    if (-not $localAppData) { $localAppData = [Environment]::GetFolderPath('LocalApplicationData') }
    if (-not $localAppData) { throw 'Не удалось определить папку LocalAppData.' }
    $target = Join-Path $localAppData 'ViBoo\yandex-tablo-node'
}

# 1. Уже есть локальная копия?
if (-not $Force) {
    $localExe = Join-Path $target 'node.exe'
    if (Test-Path -LiteralPath $localExe) {
        $local = Get-NodeInfo -Exe $localExe
        if ($local -and $local.Major -ge $MinMajor) {
            Write-Host "Node.js уже установлен локально: $($local.Version)"
            Write-Host "Папка: $target"
            Write-Host 'Установка не требуется. Запустите run.cmd.'
            exit 0
        }
    }
}

# 2. Уже есть подходящий Node.js в системе?
if (-not $Force) {
    $systemNode = Get-SystemNodeInfo
    if ($systemNode -and $systemNode.Major -ge $MinMajor) {
        Write-Host "В системе уже есть Node.js $($systemNode.Version) — установка не требуется."
        Write-Host 'Можно запускать run.cmd.'
        exit 0
    }
}

$base = $DistBaseUrl.TrimEnd('/')
$tmp = $null
$exitCode = 0

try {
    # 3. Определяем архитектуру Windows.
    $archRaw = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) { $archRaw = $env:PROCESSOR_ARCHITEW6432 }
    switch (("$archRaw").ToUpperInvariant()) {
        'AMD64' { $arch = 'x64' }
        'ARM64' { $arch = 'arm64' }
        default {
            throw "Неподдерживаемая архитектура Windows: $archRaw. Нужна 64-битная Windows (x64 или ARM64). Установите Node.js LTS вручную с https://nodejs.org/ru"
        }
    }

    # 4. Берём актуальную LTS-версию из официального index.json.
    Write-Host 'Получаю список версий Node.js с nodejs.org...'
    try {
        $indexResp = Invoke-WebRequest -UseBasicParsing -Uri ($base + '/index.json') -TimeoutSec 60
    } catch {
        throw "Не удалось получить список версий Node.js: $($_.Exception.Message)"
    }
    $index = (Get-TextContent $indexResp) | ConvertFrom-Json
    $release = $index | Where-Object { $_.version -and $_.lts -and $_.lts -ne $false } | Select-Object -First 1
    if (-not $release) { throw 'Не удалось определить актуальную LTS-версию Node.js.' }
    if ($release.version -notmatch '^v\d+\.\d+\.\d+$') { throw "Неожиданный формат версии Node.js: $($release.version)" }
    if (-not ($release.files -contains "win-$arch-zip")) {
        throw "Для архитектуры $arch нет zip-сборки Node.js $($release.version)."
    }

    $version = $release.version
    $filename = "node-$version-win-$arch.zip"
    $distUrl = "$base/$version"

    # 5. Скачиваем SHASUMS256.txt и проверяем, что хеш для нашего файла есть.
    try {
        $sumResp = Invoke-WebRequest -UseBasicParsing -Uri ($distUrl + '/SHASUMS256.txt') -TimeoutSec 60
    } catch {
        throw "Не удалось скачать SHASUMS256.txt: $($_.Exception.Message)"
    }
    $expected = $null
    foreach ($line in ((Get-TextContent $sumResp) -split "`r?`n")) {
        $parts = $line.Trim() -split '\s+'
        if ($parts.Length -ge 2 -and $parts[-1] -eq $filename) {
            $expected = $parts[0].ToLowerInvariant()
            break
        }
    }
    if (-not $expected -or $expected -notmatch '^[0-9a-f]{64}$') {
        throw "В SHASUMS256.txt не найден корректный хеш для $filename."
    }

    # 6. Временная папка рядом с целевой (та же файловая система — быстрый перенос).
    $parent = Split-Path -Parent $target
    if (-not $parent) { $parent = $target }
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $tmp = Join-Path $parent ('.tmp-node-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null

    # 7. Скачиваем архив и сверяем SHA-256.
    $zipPath = Join-Path $tmp $filename
    Write-Host "Скачиваю Node.js $version для Windows $arch (~35 МБ)..."
    try {
        Invoke-WebRequest -UseBasicParsing -Uri ($distUrl + '/' + $filename) -OutFile $zipPath -TimeoutSec 600
    } catch {
        throw "Не удалось скачать Node.js: $($_.Exception.Message)"
    }
    Write-Host 'Проверяю контрольную сумму...'
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
        throw "Контрольная сумма не совпала. Ожидалось $expected, получено $actual. Архив не будет установлен."
    }

    # 8. Распаковываем и находим node.exe.
    $extractDir = Join-Path $tmp 'extract'
    Write-Host 'Распаковываю...'
    try {
        Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
    } catch {
        throw "Не удалось распаковать архив Node.js: $($_.Exception.Message)"
    }
    $nodeFile = Get-ChildItem -LiteralPath $extractDir -Filter 'node.exe' -Recurse -File | Select-Object -First 1
    if (-not $nodeFile) { throw 'В скачанном архиве не найден node.exe.' }
    $sourceDir = $nodeFile.Directory.FullName

    # 9. Ставим локальную копию, сохранив предыдущую на случай сбоя.
    $backup = $null
    if (Test-Path -LiteralPath $target) {
        $backup = $target + '.old-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
        Move-Item -LiteralPath $target -Destination $backup
    }
    try {
        Move-Item -LiteralPath $sourceDir -Destination $target
        $installed = Get-NodeInfo -Exe (Join-Path $target 'node.exe')
        if (-not $installed -or $installed.Major -lt $MinMajor) {
            throw 'Установленный Node.js не прошёл проверку версии.'
        }
        if ($backup -and (Test-Path -LiteralPath $backup)) {
            Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
        }
        Write-Host ''
        Write-Host "Готово: Node.js $($installed.Version) установлен локально."
        Write-Host "Папка: $target"
        Write-Host 'Права администратора не понадобились; системный Node.js и PATH не изменялись.'
        Write-Host 'Теперь запустите run.cmd.'
    } catch {
        if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue }
        if ($backup -and (Test-Path -LiteralPath $backup)) { Move-Item -LiteralPath $backup -Destination $target -ErrorAction SilentlyContinue }
        throw
    }
} catch {
    Write-Host ''
    Write-Host ("Ошибка: " + $_.Exception.Message) -ForegroundColor Red
    Write-Host 'Node.js не установлен.'
    Write-Host 'Проверьте подключение к интернету и попробуйте снова.'
    Write-Host 'Если не получится, установите Node.js LTS вручную с https://nodejs.org/ru и запустите run.cmd.'
    $exitCode = 1
} finally {
    if ($tmp -and (Test-Path -LiteralPath $tmp)) {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

exit $exitCode
