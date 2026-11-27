param(
  [string]$Profile = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop'),
  [string]$InstallDir = (Join-Path $env:USERPROFILE '.dsh\dsh-ofm-lite')
)

$ErrorActionPreference = 'Stop'

# 从 GitHub 主分支下载源码，永远装到最新版，不用 Manually 找文件。
$zipUrl = 'https://github.com/Bennie96/dsh-ofm-lite/archive/refs/heads/main.zip'
$zip = Join-Path $env:TEMP 'dsh-ofm-lite-main.zip'
$unpack = Join-Path $env:TEMP 'dsh-ofm-lite-unpack'

Write-Host "下载 $zipUrl"
Invoke-WebRequest -Uri $zipUrl -OutFile $zip -UseBasicParsing

if (Test-Path -LiteralPath $unpack) { Remove-Item -LiteralPath $unpack -Recurse -Force }
Expand-Archive -LiteralPath $zip -DestinationPath $unpack -Force
$src = Join-Path $unpack 'dsh-ofm-lite-main'
if (-not (Test-Path -LiteralPath (Join-Path $src 'package.json'))) {
  throw '解包结构不对：找不到 package.json'
}

# 旧安装备份，不删。
if (Test-Path -LiteralPath $InstallDir) {
  $bak = "$InstallDir.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
  Move-Item -LiteralPath $InstallDir -Destination $bak
  Write-Host "旧安装已备份到 $bak"
}
Move-Item -LiteralPath $src -Destination $InstallDir

# 改 DSH profile：备份 package.json，加 link 依赖和 bundles。
$manifest = Join-Path $Profile 'package.json'
if (-not (Test-Path -LiteralPath $manifest)) {
  throw "没找到 DSH profile 配置：$manifest（用 -Profile 指定目录）"
}
Copy-Item -LiteralPath $manifest -Destination "$manifest.bak-ofm" -Force

$json = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
if ($null -eq $json.dependencies) { $json | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{}) }
if ($null -eq $json.dsh) { $json | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) }
if ($null -eq $json.dsh.profile) { $json.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{}) }
if ($null -eq $json.dsh.profile.bundles) { $json.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @() }

$link = 'link:' + ($InstallDir -replace '\\', '/')
if ($json.dependencies.PSObject.Properties.Name -contains 'dsh-ofm-lite') {
  $json.dependencies.'dsh-ofm-lite' = $link
} else {
  $json.dependencies | Add-Member -NotePropertyName 'dsh-ofm-lite' -NotePropertyValue $link
}
if ($json.dsh.profile.bundles -notcontains 'dsh-ofm-lite') {
  $json.dsh.profile.bundles = @($json.dsh.profile.bundles) + 'dsh-ofm-lite'
}
$json | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $manifest -Encoding UTF8

Push-Location $Profile
try {
  npm install --no-audit --no-fund
} finally {
  Pop-Location
}

Write-Host ''
Write-Host '装好了。请完全退出 DSH（托盘右键退出）再重新打开。'
Write-Host '打开后进插件面板，每家渠道扫码登录一次，再点「测试出字」。'
Write-Host "插件目录：$InstallDir"
Write-Host "配置备份：$manifest.bak-ofm"
