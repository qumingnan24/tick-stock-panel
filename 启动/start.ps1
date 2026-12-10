# Windows PowerShell 5.1 需要将本文件保存为 UTF-8 with BOM。
[CmdletBinding()]
param(
    [ValidateRange(0, 65535)]
    [int]$BackendPort = 0,
    [ValidateRange(0, 65535)]
    [int]$FrontendPort = 0,
    [switch]$CheckOnly,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$devScript = Join-Path $projectRoot 'dev.ps1'
$envFile = Join-Path $projectRoot '.env'
$envTemplate = Join-Path $projectRoot '.env.example'
$configurationFile = $envFile
$readinessJob = $null
$launcherMutex = $null
$mutexHeld = $false
$locationPushed = $false
$exitCode = 0
$previousPythonIoEncoding = [Environment]::GetEnvironmentVariable('PYTHONIOENCODING', 'Process')
$previousPsModulePath = [Environment]::GetEnvironmentVariable('PSModulePath', 'Process')

# 与 dev.ps1 一致，仅解析启动器需要的 HOST / PORT。
function Read-LauncherSetting([string]$Name, [string]$DefaultValue) {
    $processValue = [Environment]::GetEnvironmentVariable($Name, 'Process')
    if ($processValue) { return $processValue }

    $pattern = '^\s*' + [Regex]::Escape($Name) + '\s*=\s*(.*?)\s*$'
    foreach ($line in Get-Content -LiteralPath $configurationFile -Encoding UTF8) {
        if ($line -match $pattern) {
            $value = ($Matches[1].Trim() -replace '\s+#.*$', '').Trim()
            if ($value.Length -ge 2 -and
                (($value.StartsWith('"') -and $value.EndsWith('"')) -or
                 ($value.StartsWith("'") -and $value.EndsWith("'")))) {
                $value = $value.Substring(1, $value.Length - 2)
            }
            if ($value) { return $value }
            break
        }
    }
    return $DefaultValue
}

try {
    # 经 PowerShell 7 / CMD 启动时，优先使用当前 PowerShell 的内置模块。
    $env:PSModulePath = (Join-Path $PSHOME 'Modules') + [System.IO.Path]::PathSeparator + $previousPsModulePath
    foreach ($relativePath in @('dev.ps1', 'backend\pyproject.toml', 'frontend\package.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $projectRoot $relativePath) -PathType Leaf)) {
            throw "项目文件缺失（$relativePath）。请将启动文件夹放在完整的 tick-stock-panel 项目内。"
        }
    }
    if (-not (Test-Path -LiteralPath $envFile -PathType Leaf)) {
        $configurationFile = $envTemplate
    }
    if (-not (Test-Path -LiteralPath $configurationFile -PathType Leaf)) {
        throw '缺少 .env 和 .env.example，请从项目原始文件恢复配置模板。'
    }

    $missingTools = @('node.exe', 'uv.exe', 'pnpm.cmd' | Where-Object {
        -not (Get-Command $_ -ErrorAction SilentlyContinue)
    })
    if ($missingTools.Count -gt 0) {
        throw "缺少运行工具（$($missingTools -join ', ')）。请按使用说明.md 安装后重新打开启动窗口。"
    }
    $nodeVersion = & node.exe --version
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 20) {
        throw '需要 Node.js 20 或更高版本。请安装后重新打开启动窗口。'
    }

    $bindAddress = Read-LauncherSetting 'HOST' '0.0.0.0'
    if ([Uri]::CheckHostName($bindAddress) -eq [UriHostNameType]::Unknown) {
        throw 'HOST 配置无效，请使用有效的 IP 地址或主机名。'
    }
    if ($BackendPort -eq 0) {
        $portValue = $env:BACKEND_PORT
        if (-not $portValue) { $portValue = Read-LauncherSetting 'PORT' '3018' }
        $BackendPort = [int]$portValue
    }
    if ($FrontendPort -eq 0) {
        $FrontendPort = if ($env:FRONTEND_PORT) { [int]$env:FRONTEND_PORT } else { 3011 }
    }
    if ($BackendPort -lt 1 -or $BackendPort -gt 65535 -or
        $FrontendPort -lt 1 -or $FrontendPort -gt 65535 -or $BackendPort -eq $FrontendPort) {
        throw '前后端端口应各自位于 1–65535 范围内，并使用不同的端口。'
    }

    # 防止双击两次时在依赖安装阶段并发启动同一工作区。
    $hashAlgorithm = [System.Security.Cryptography.SHA256]::Create()
    try {
        $rootBytes = [System.Text.Encoding]::UTF8.GetBytes($projectRoot.ToLowerInvariant())
        $rootHash = [BitConverter]::ToString($hashAlgorithm.ComputeHash($rootBytes)).Replace('-', '')
    }
    finally {
        $hashAlgorithm.Dispose()
    }
    $launcherMutex = [System.Threading.Mutex]::new($false, "Local\TSPLauncher-$rootHash")
    try {
        $mutexHeld = $launcherMutex.WaitOne(0)
    }
    catch [System.Threading.AbandonedMutexException] {
        $mutexHeld = $true
    }
    if (-not $mutexHeld) {
        throw '当前项目的启动窗口已经打开，请使用原窗口和页面。重启时先在原窗口按 Ctrl+C。'
    }

    # dev.ps1 会释放目标端口，提前检查可让用户自行处理占用。
    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    $busyPorts = @($listeners | Where-Object {
        $_.Port -in @($BackendPort, $FrontendPort)
    } | Select-Object -ExpandProperty Port -Unique)
    if ($busyPorts.Count -gt 0) {
        throw "端口已被占用（$($busyPorts -join ', ')）。请先停止占用程序，或使用 -BackendPort 8018 -FrontendPort 8011 启动。"
    }

    $displayHost = switch ($bindAddress) {
        '0.0.0.0' { '127.0.0.1' }
        '::' { '[::1]' }
        default {
            if ([Uri]::CheckHostName($bindAddress) -eq [UriHostNameType]::IPv6) {
                "[$bindAddress]"
            }
            else { $bindAddress }
        }
    }
    $backendUrl = "http://${displayHost}:$BackendPort"
    $frontendUrl = "http://${displayHost}:$FrontendPort"
    Write-Host "[启动] 项目目录 $projectRoot"
    Write-Host "[启动] 前端页面 $frontendUrl" -ForegroundColor Green
    Write-Host "[启动] 后端服务 $backendUrl"
    Write-Host "[启动] 环境检查通过（Node.js $nodeVersion、uv、pnpm，端口可用）。"

    if ($CheckOnly) { return }

    if (-not (Test-Path -LiteralPath $envFile -PathType Leaf)) {
        [System.IO.File]::Copy($envTemplate, $envFile)
        Write-Host '[启动] 已从模板生成项目根目录 .env。数据源和 AI 可在页面设置中配置。'
    }

    # 后端健康检查与前端页面都可访问时再打开浏览器。
    $readinessJob = Start-Job -ArgumentList $backendUrl, $frontendUrl, (-not $NoBrowser) -ScriptBlock {
        param($BackendUrl, $FrontendUrl, $OpenBrowser)
        $ProgressPreference = 'SilentlyContinue'
        while ($true) {
            try {
                $health = Invoke-RestMethod -Uri "$BackendUrl/health" -TimeoutSec 2 -ErrorAction Stop
                $page = Invoke-WebRequest -Uri $FrontendUrl -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
                if ($health.status -eq 'ok' -and $page.StatusCode -eq 200) { break }
            }
            catch {
                # 安装依赖和服务初始化期间，连接尚未就绪。
            }
            Start-Sleep -Seconds 2
        }
        Write-Output $true
        if ($OpenBrowser) {
            try { Start-Process -FilePath $FrontendUrl }
            catch { Write-Warning "浏览器打开失败，请手动访问 $FrontendUrl" }
        }
    }

    Push-Location -LiteralPath $projectRoot
    $locationPushed = $true
    Write-Host '[启动] 正在准备依赖并启动前后端，首次运行需要下载依赖。'
    Write-Host '[启动] 保持此窗口运行，停止项目时在本窗口按 Ctrl+C。' -ForegroundColor Yellow
    $env:PYTHONIOENCODING = 'utf-8'
    & $devScript -BackendPort $BackendPort -FrontendPort $FrontendPort -NoReload
    $devExitCode = $LASTEXITCODE
    $readySignals = @(Receive-Job -Job $readinessJob -ErrorAction SilentlyContinue)
    if ($devExitCode -ne 0 -or $readySignals -notcontains $true) {
        throw '启动在页面就绪前结束或返回了错误。请检查窗口输出和项目 data\logs 目录。'
    }
}
catch {
    Write-Host "[启动] $($_.Exception.Message)" -ForegroundColor Red
    $exitCode = 1
}
finally {
    if ($readinessJob) {
        Stop-Job -Job $readinessJob -ErrorAction SilentlyContinue
        Remove-Job -Job $readinessJob -Force -ErrorAction SilentlyContinue
    }
    if ($locationPushed) { Pop-Location }
    if ($mutexHeld) { $launcherMutex.ReleaseMutex() }
    if ($launcherMutex) { $launcherMutex.Dispose() }
    [Environment]::SetEnvironmentVariable('PYTHONIOENCODING', $previousPythonIoEncoding, 'Process')
    [Environment]::SetEnvironmentVariable('PSModulePath', $previousPsModulePath, 'Process')
}

exit $exitCode
