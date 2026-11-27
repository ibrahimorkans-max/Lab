# Branch Node installer for Windows 10/11 and Windows Server (Docker Desktop or Docker Engine).
# Usage (from a checkout of this repository, in an elevated PowerShell):
#   powershell -ExecutionPolicy Bypass -File .\deploy\branch-node\install.ps1 -Cloud https://lims.example.com -Token <enrollment token>
# Get the token in the cloud: Sync Center > Branch Nodes > Enrol (valid 24 h, one use).
# -Cloud/-Token are only needed the first time; re-running upgrades the node in place.
param([string]$Cloud = '', [string]$Token = '')
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Host 'Docker is not installed. Installing Docker Desktop with winget...'
  winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
  Write-Host 'Start Docker Desktop once, wait until it says "Engine running", then run this installer again.'
  exit 1
}

function New-Secret([int]$length) {
  $bytes = New-Object byte[] 64
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  (([Convert]::ToBase64String($bytes)) -replace '[^A-Za-z0-9]', '').Substring(0, $length)
}

function New-UuidV7 {
  $ms = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $hex = $ms.ToString('x12')
  $r = New-Object byte[] 10
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($r)
  $rh = -join ($r | ForEach-Object { $_.ToString('x2') })
  $variant = '{0:x}' -f ((([Convert]::ToInt32($rh.Substring(3, 1), 16)) -band 0x3) -bor 0x8)
  '{0}-{1}-7{2}-{3}{4}-{5}' -f $hex.Substring(0, 8), $hex.Substring(8, 4), $rh.Substring(0, 3), $variant, $rh.Substring(4, 3), $rh.Substring(7, 12)
}

if (-not (Test-Path .env)) {
  @(
    "POSTGRES_PASSWORD=$(New-Secret 32)"
    "APP_DB_PASSWORD=$(New-Secret 32)"
    "JWT_ACCESS_SECRET=$(New-Secret 48)"
    "NODE_ID=$(New-UuidV7)"
    'LIMS_PORT=8080'
  ) | Set-Content -Encoding ascii .env
  # Only the current user and SYSTEM may read the secrets.
  icacls .env /inheritance:r /grant:r "$($env:USERNAME):(R,W)" "SYSTEM:(R)" | Out-Null
  Write-Host "Wrote $PSScriptRoot\.env with fresh secrets. Back it up somewhere safe."
}

function Invoke-Compose {
  docker compose @args
  if ($LASTEXITCODE -ne 0) { throw "docker compose $args failed" }
}

Invoke-Compose build
Invoke-Compose up -d db
Invoke-Compose run --rm migrate

# Register with the cloud once; the identity lives in the nodedata volume.
docker compose run --rm --no-deps --entrypoint sh api -c 'test -f /data/node-identity.json'
if ($LASTEXITCODE -ne 0) {
  if (-not $Cloud -or -not $Token) {
    Write-Error 'This node is not registered yet. Run again with -Cloud <url> -Token <enrollment token>.'
  }
  Invoke-Compose run --rm --no-deps api node dist/sync/register-cli.js --cloud $Cloud --token $Token
}

Invoke-Compose up -d

$port = ((Get-Content .env | Where-Object { $_ -like 'LIMS_PORT=*' }) -split '=')[1]
Write-Host 'Waiting for the Branch Node to become healthy...'
for ($i = 0; $i -lt 60; $i++) {
  try {
    Invoke-RestMethod "http://localhost:$port/api/v1/health" | Out-Null
    Write-Host "Branch Node is up: http://localhost:$port/api/v1/health"
    exit 0
  } catch { Start-Sleep -Seconds 2 }
}
Write-Error 'Branch Node did not become healthy. Check: docker compose logs'
