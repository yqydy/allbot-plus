# Stop the AllBot serve process listening on 8788.
$ErrorActionPreference = 'Stop'
$listener = Get-NetTCPConnection -LocalPort 8788 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $listener) {
  Write-Host 'AllBot is not listening on 8788.'
  exit 0
}
$pidToStop = $listener.OwningProcess
Stop-Process -Id $pidToStop -Force
Write-Host "Stopped AllBot PID $pidToStop."
