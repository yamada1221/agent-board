# Bridge the board to Muse (another VM) over Tailscale.
# Host/port come from muse.config.json (not committed), or the host is taken from `tailscale ip -4`.
#   muse.config.json example: { "host": "100.x.y.z", "port": 8080 }
# Waits until the Tailscale address is up, and restarts the bridge 10 seconds after it exits.
# Stop it with Ctrl+C / by closing the window, or with autostart-off.cmd when it runs in the background.
$server = Join-Path $PSScriptRoot 'mcp-server.js'
$cfgFile = Join-Path $PSScriptRoot 'muse.config.json'
$cfgHost = $null
$port = 8080
if (Test-Path $cfgFile) {
  $cfg = Get-Content $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($cfg.host) { $cfgHost = $cfg.host }
  if ($cfg.port) { $port = [int]$cfg.port }
}

$tailscale = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
if (-not $tailscale) {
  $candidate = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
  if (Test-Path $candidate) { $tailscale = $candidate }
}

function Get-BindHost {
  if ($cfgHost) { return $cfgHost }
  if ($tailscale) {
    $ip = & $tailscale ip -4 2>$null | Select-Object -First 1
    if ($ip) { return $ip.Trim() }
  }
  return $null
}

function Test-Ready($addr) {
  return [bool]($addr -and (Get-NetIPAddress -IPAddress $addr -ErrorAction SilentlyContinue))
}

while ($true) {
  $bindHost = Get-BindHost
  if (-not (Test-Ready $bindHost)) {
    Write-Output "$(Get-Date -Format s) waiting for Tailscale (start Tailscale, or set `"host`" in muse.config.json)"
    do {
      Start-Sleep -Seconds 10
      $bindHost = Get-BindHost
    } until (Test-Ready $bindHost)
  }
  Write-Output "$(Get-Date -Format s) Muse bridge: http://${bindHost}:$port/mcp"
  npx.cmd -y supergateway --stdio "node `"$server`"" --outputTransport streamableHttp --port $port --host $bindHost --stateful
  Write-Output "$(Get-Date -Format s) bridge exited (code $LASTEXITCODE); restarting in 10s"
  Start-Sleep -Seconds 10
}
