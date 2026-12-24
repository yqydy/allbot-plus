# Start AllBot serve at user logon. Safe to run repeatedly: exits if 8788 is already listening.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root 'logs'
$date = Get-Date -Format 'yyyyMMdd'
$startLog = Join-Path $logDir "allbot-start-$date.log"
$serveLog = Join-Path $logDir "allbot-serve-$date.log"
$serveErr = Join-Path $logDir "allbot-serve-$date.err.log"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-Log([string]$message) {
  Add-Content -Path $startLog -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
}

try {
  $listener = Get-NetTCPConnection -LocalPort 8788 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    Write-Log "skip: port 8788 already listening (PID $($listener.OwningProcess))"
    exit 0
  }

  $config = Join-Path $root 'allbot.config.json'
  if (-not (Test-Path $config)) {
    Write-Log "fatal: missing allbot.config.json"
    exit 1
  }

  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    foreach ($candidate in @('D:\node\node.exe', 'C:\Program Files\nodejs\node.exe', "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
      if (Test-Path $candidate) { $node = $candidate; break }
    }
  }
  if (-not $node) {
    Write-Log "fatal: node not found"
    exit 1
  }

  $nodeArgs = @(
    'packages/cli/index.js', 'serve',
    '--config', './allbot.config.json',
    '--db', './allbot.db',
    '--port', '8788'
  )
  Start-Process -FilePath $node -ArgumentList $nodeArgs -WorkingDirectory $root `
    -WindowStyle Hidden -RedirectStandardOutput $serveLog -RedirectStandardError $serveErr | Out-Null
  Write-Log "started: $node $($nodeArgs -join ' ')"
  exit 0
} catch {
  Write-Log "fatal: $($_.Exception.Message)"
  exit 1
}
