# Remove the per-user startup entry.
$startup = [Environment]::GetFolderPath('Startup')
$target = Join-Path $startup 'AllBot.vbs'
if (Test-Path $target) {
  Remove-Item -Path $target -Force
  Write-Host "Removed startup entry: $target"
} else {
  Write-Host "Startup entry not found: $target"
}
