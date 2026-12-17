# DeepSafe Harness 一键安装（Windows；要求系统已有 Node.js >= 22）
$ErrorActionPreference = 'Stop'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error '需要 Node.js >= 22，请先安装 Node.js 后重试。'
    exit 1
}
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $dir 'bin\install.mjs') @args
exit $LASTEXITCODE
