# Removes the CaddX auto-start shortcut.
$lnk = Join-Path ([Environment]::GetFolderPath("Startup")) "CaddX Kiosk.lnk"
if (Test-Path $lnk) { Remove-Item $lnk; Write-Host "Auto-start removed." } else { Write-Host "Auto-start was not installed." }
