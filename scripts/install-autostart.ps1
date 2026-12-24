# Install a per-user startup entry (runs at logon, no admin required).
$ErrorActionPreference = 'Stop'
$startScript = Join-Path $PSScriptRoot 'start-allbot.ps1'
if (-not (Test-Path $startScript)) {
  throw "missing $startScript"
}

$startup = [Environment]::GetFolderPath('Startup')
$target = Join-Path $startup 'AllBot.vbs'
$vbs = @"
Set shell = CreateObject("WScript.Shell")
shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""$startScript""", 0, False
"@
Set-Content -Path $target -Value $vbs -Encoding ASCII
Write-Host "Installed startup entry: $target"
Write-Host "AllBot will start at the next user logon."
