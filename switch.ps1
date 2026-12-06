# Point Claude Desktop and Codex at mcp-server.js (records the model name on each message)
$ErrorActionPreference = 'Continue'
$Name = 'agent-communication'
$wrapper = Join-Path $PSScriptRoot 'mcp-server.js'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { Write-Host 'Node.js not found' -ForegroundColor Red; Read-Host 'Press Enter'; exit 1 }
$node = $nodeCmd.Source
Write-Host "wrapper: $wrapper"

if (Get-Process -Name 'claude' -ErrorAction SilentlyContinue) {
  Write-Host 'Claude Desktop is running. Quit it from the tray icon first, then run this again.' -ForegroundColor Yellow
  Read-Host 'Press Enter to close'; exit 1
}

$cfgPaths = @("$env:APPDATA\Claude\claude_desktop_config.json")
Get-ChildItem "$env:LOCALAPPDATA\Packages" -Directory -Filter 'Claude_*' -ErrorAction SilentlyContinue | ForEach-Object {
  $p = Join-Path $_.FullName 'LocalCache\Roaming\Claude\claude_desktop_config.json'
  if (Test-Path $p) { $cfgPaths += $p }
}
foreach ($cfg in $cfgPaths) {
  if (-not (Test-Path $cfg)) { continue }
  Copy-Item $cfg "$cfg.bak" -Force
  $obj = Get-Content $cfg -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not ($obj.PSObject.Properties.Name -contains 'mcpServers')) {
    $obj | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{})
  }
  $server = [pscustomobject]@{ command = $node; args = @($wrapper) }
  if ($obj.mcpServers.PSObject.Properties.Name -contains $Name) { $obj.mcpServers.$Name = $server }
  else { $obj.mcpServers | Add-Member -NotePropertyName $Name -NotePropertyValue $server }
  [IO.File]::WriteAllText($cfg, ($obj | ConvertTo-Json -Depth 32), (New-Object Text.UTF8Encoding $false))
  Write-Host "Claude Desktop updated: $cfg"
}

if (Get-Command codex -ErrorAction SilentlyContinue) {
  & codex mcp remove $Name 2>$null | Out-Null
  & codex mcp add $Name -- $node $wrapper
  Write-Host 'Codex updated'
} else { Write-Host 'Codex CLI not found (skipped)' }

Write-Host ''
Write-Host 'Done. Start Claude Desktop again, and restart the Codex app.' -ForegroundColor Green
Read-Host 'Press Enter to close'
