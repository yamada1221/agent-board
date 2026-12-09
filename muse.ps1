# Bridge the board to Muse (another VM) over Tailscale.
# Host/port come from muse.config.json (not committed), or the host is taken from `tailscale ip -4`.
#   muse.config.json example: { "host": "100.x.y.z", "port": 8080 }
$server = Join-Path $PSScriptRoot 'mcp-server.js'
$cfgFile = Join-Path $PSScriptRoot 'muse.config.json'
$bindHost = $null
$port = 8080
if (Test-Path $cfgFile) {
  $cfg = Get-Content $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($cfg.host) { $bindHost = $cfg.host }
  if ($cfg.port) { $port = [int]$cfg.port }
}
if (-not $bindHost -and (Get-Command tailscale -ErrorAction SilentlyContinue)) {
  $bindHost = (& tailscale ip -4 | Select-Object -First 1).Trim()
}
if (-not $bindHost) {
  Write-Host 'Tailscale IP not found. Start Tailscale, or set "host" in muse.config.json.' -ForegroundColor Red
  Read-Host 'Press Enter to close'; exit 1
}
Write-Host "Muse bridge: http://${bindHost}:$port (close this window to stop)"
npx.cmd -y supergateway --stdio "node `"$server`"" --outputTransport streamableHttp --port $port --host $bindHost --stateful
