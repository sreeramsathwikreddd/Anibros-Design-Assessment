$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

function Write-Info($msg) { Write-Host "[ad-start] $msg" -ForegroundColor Cyan }
function Write-Warn($msg) { Write-Host "[ad-start] WARNING: $msg" -ForegroundColor Yellow }
function Write-Err($msg) { Write-Host "[ad-start] ERROR: $msg" -ForegroundColor Red }

Write-Info "Project root: $root"

# 1) Verify .env exists
$envFile = Join-Path $root '.env'
if (-not (Test-Path $envFile)) {
  Write-Err ".env was not found. Copy .env.example to .env and set values, then run again."
  exit 1
}
Write-Info ".env found."

# Read .env values (simple KEY=VALUE parser, ignores comments/blank lines)
$envMap = @{}
Get-Content $envFile | ForEach-Object {
  $line = $_.Trim()
  if (-not $line -or $line.StartsWith('#')) { return }
  $idx = $line.IndexOf('=')
  if ($idx -lt 1) { return }
  $key = $line.Substring(0, $idx).Trim()
  $val = $line.Substring($idx + 1).Trim()
  $envMap[$key] = $val
}

$port = 3000
if ($envMap.ContainsKey('PORT') -and $envMap['PORT']) {
  $parsed = 0
  if ([int]::TryParse($envMap['PORT'], [ref]$parsed) -and $parsed -gt 0) { $port = $parsed }
}

# Warn on placeholder/empty values
$placeholders = @{
  'MONGODB_URI'   = @('', 'mongodb://127.0.0.1:27017/ad_marketplace')
  'JWT_SECRET'    = @('', 'replace-with-a-long-random-string', 'dev-only-change-me')
  'GEMINI_API_KEY'= @('')
  'GROQ_API_KEY'  = @('')
}
foreach ($k in $placeholders.Keys) {
  $v = ''
  if ($envMap.ContainsKey($k)) { $v = [string]$envMap[$k] }
  $isBad = $false
  foreach ($p in $placeholders[$k]) {
    if ($v.Trim() -eq $p) { $isBad = $true; break }
  }
  if ($isBad) {
    if ($k -eq 'MONGODB_URI' -and $v.Trim() -eq 'mongodb://127.0.0.1:27017/ad_marketplace') {
      Write-Warn "$k is using the default local value ($v). Make sure MongoDB is running locally, or set your Atlas/hosted URI."
    } elseif ($k -eq 'JWT_SECRET') {
      Write-Warn "$k looks like a placeholder. Set a long random secret before any real deployment."
    } else {
      Write-Warn "$k is empty. The app will run, but AI/provider features needing it may return clear errors until you set it."
    }
  }
}

# 2) Install dependencies if needed
if (-not (Test-Path (Join-Path $root 'node_modules'))) {
  Write-Info "node_modules not found. Running npm install..."
  & npm install
  if ($LASTEXITCODE -ne 0) {
    Write-Err "npm install failed (exit code $LASTEXITCODE)."
    exit $LASTEXITCODE
  }
  Write-Info "Dependencies installed."
} else {
  Write-Info "node_modules present (skipping npm install)."
}

# 3) Start the server in a new visible PowerShell window
$healthUrl = "http://localhost:$port/api/health"
$openUrl = "http://localhost:$port/"
Write-Info "Starting server (npm start) in a new PowerShell window on port $port..."

$startCmd = "Set-Location -LiteralPath '$($root.Replace("'", "''"))'; `$host.UI.RawUI.WindowTitle = 'AD Assessment - npm start (port $port)'; npm start"
$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', $startCmd) -WorkingDirectory $root -PassThru
Write-Info "Server process launched (PID $($proc.Id)). Logs are in the new window."

# 4) Poll health endpoint until ready
$timeoutSec = 90
$deadline = (Get-Date).AddSeconds($timeoutSec)
$ready = $false
$lastErr = ''
Write-Info "Waiting for server health at $healthUrl (timeout ${timeoutSec}s)..."
while ((Get-Date) -lt $deadline) {
  try {
    $resp = Invoke-WebRequest -Uri $healthUrl -UseBasicParsing -TimeoutSec 3
    if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 500) {
      $ready = $true
      break
    }
  } catch {
    $lastErr = $_.Exception.Message
  }
  Start-Sleep -Seconds 2
}

if (-not $ready) {
  Write-Err "Server did not become healthy within ${timeoutSec}s."
  Write-Err "Last check error: $lastErr"
  Write-Warn "If you see MongoDB connection errors in the server window, make sure MongoDB is running and MONGODB_URI in .env is correct."
  Write-Warn "You can also check the server window logs for details."
  exit 1
}

# Check DB status from health payload
try {
  $health = Invoke-RestMethod -Uri $healthUrl -UseBasicParsing -TimeoutSec 5
  if ($health.db -eq $true) {
    Write-Info "Server is healthy and MongoDB is connected."
  } else {
    Write-Warn "Server responded but health reports db=$($health.db). If features fail, check MongoDB and MONGODB_URI in .env."
  }
} catch {
  Write-Info "Server responded (health endpoint reachable)."
}

# 5) Open browser
Write-Info "Opening $openUrl"
Start-Process $openUrl
Write-Info "Done. The app is running at $openUrl (close the server window or press Ctrl+C there to stop it)."
