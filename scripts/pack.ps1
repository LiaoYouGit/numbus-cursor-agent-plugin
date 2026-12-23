# 打包 Cursor Agent SDK 插件为可安装 zip（含 node_modules 与 sha256）
# 用法：在仓库根目录执行 .\scripts\pack.ps1
param(
    [string]$Configuration = "Release",
    [string]$Runtime = "win-x64"
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root "src"
$out = Join-Path $root "artifacts\plugin"
$dist = Join-Path $root "dist"
$bridge = Join-Path $src "bridge"

Write-Host "[1/5] 构建插件…"
Remove-Item $out -Recurse -Force -ErrorAction SilentlyContinue
dotnet build (Join-Path $src "Nimbus.Plugin.CursorSdk.csproj") -c $Configuration -o $out
if ($LASTEXITCODE -ne 0) { throw "构建失败" }

Write-Host "[2/5] 准备桥接依赖…"
if (-not (Test-Path (Join-Path $bridge "node_modules"))) {
    Push-Location $bridge
    try {
        npm install --omit=dev --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "npm install 失败" }
    }
    finally {
        Pop-Location
    }
}

$targetBridge = Join-Path $out "bridge"
New-Item -ItemType Directory -Force -Path $targetBridge | Out-Null
Copy-Item (Join-Path $bridge "node_modules") (Join-Path $targetBridge "node_modules") -Recurse -Force

Write-Host "[3/5] 读取版本…"
$manifest = Get-Content (Join-Path $root "nimbus-plugin.json") -Raw | ConvertFrom-Json
$name = "cursor-agent-sdk-$($manifest.version)-$Runtime"

Write-Host "[4/5] 压缩安装包…"
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$zip = Join-Path $dist "$name.zip"
Remove-Item $zip -Force -ErrorAction SilentlyContinue
Compress-Archive -Path (Join-Path $out "*") -DestinationPath $zip -Force

Write-Host "[5/5] 计算 SHA256…"
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
Set-Content -Path "$zip.sha256" -Value $hash -NoNewline

Write-Host ""
Write-Host "已生成：$zip"
Write-Host "SHA256：$hash"
