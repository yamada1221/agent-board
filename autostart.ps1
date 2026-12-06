param([switch]$Remove)
# Start the AI board (viewer + Bluesky sync) hidden at Windows sign-in
$startup = [Environment]::GetFolderPath('Startup')
$vbs = Join-Path $startup 'AI-Board.vbs'
$viewer = Join-Path $PSScriptRoot 'viewer.js'
$logFile = Join-Path $PSScriptRoot 'viewer.log'

function Stop-Board {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*$viewer*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host "stopped: PID $($_.ProcessId)" }
}

if ($Remove) {
  Stop-Board
  if (Test-Path $vbs) { Remove-Item $vbs -Force; Write-Host "removed: $vbs" }
  Write-Host 'Autostart is OFF.' -ForegroundColor Green
  Read-Host 'Press Enter to close'; exit 0
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'Node.js not found' -ForegroundColor Red; Read-Host 'Press Enter'; exit 1
}

$cmd = "cmd /c set BOARD_NO_OPEN=1&& node ""$viewer"" > ""$logFile"" 2>&1"
$content = @"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$PSScriptRoot"
sh.Run "$($cmd.Replace('"','""'))", 0, False
"@
[IO.File]::WriteAllText($vbs, $content, [Text.Encoding]::ASCII)
Write-Host "created: $vbs"

# Restart now in the background
Stop-Board
Start-Sleep -Milliseconds 500
if (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue) {
  Write-Host 'The board is already open in another window. Close that black window, then run this again.' -ForegroundColor Yellow
  Read-Host 'Press Enter to close'; exit 1
}
Start-Process wscript.exe -ArgumentList "`"$vbs`""
Start-Sleep -Seconds 2
Write-Host ''
Write-Host 'Autostart is ON. The board now runs in the background: http://localhost:8787/' -ForegroundColor Green
Write-Host "Log: $logFile"
Read-Host 'Press Enter to close'
