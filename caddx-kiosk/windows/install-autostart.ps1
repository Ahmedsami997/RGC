# Makes CaddX start automatically when Windows starts, and stops the screen
# from sleeping. Run once:  right-click -> "Run with PowerShell"
$ErrorActionPreference = "Stop"
$bat = Join-Path $PSScriptRoot "start-caddx.bat"
$startup = [Environment]::GetFolderPath("Startup")
$lnk = Join-Path $startup "CaddX Kiosk.lnk"

$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($lnk)
$sc.TargetPath = $bat
$sc.WorkingDirectory = Split-Path $PSScriptRoot -Parent
$sc.WindowStyle = 7   # minimized
$sc.Description = "CaddX - Royal Golf Club AI kiosk"
$sc.Save()
Write-Host "Auto-start shortcut created: $lnk"

# Never sleep / never turn the screen off while plugged in
powercfg /change standby-timeout-ac 0
powercfg /change monitor-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
Write-Host "Power settings updated: screen and PC will stay on."
Write-Host "Done. Restart the PC to test, or double-click start-caddx.bat now."
