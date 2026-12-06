# Agent Communication MCP setup (file mode / local only)
$ErrorActionPreference = 'Continue'
$Name = 'agent-communication'

function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
}

Write-Host '=== 1/4 Node.js ===' -ForegroundColor Cyan
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'Node.js not found. Installing with winget...'
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  Refresh-Path
}
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host 'Node.js is still not available. Close this window and run setup.cmd again.' -ForegroundColor Red
  Read-Host 'Press Enter to exit'; exit 1
}
$node = $nodeCmd.Source
Write-Host "node: $node  ($(& $node --version))"

Write-Host '=== 2/4 Install agent-communication-mcp ===' -ForegroundColor Cyan
& npm.cmd install -g agent-communication-mcp
$root = (& npm.cmd root -g).Trim()
$entry = Join-Path $root 'agent-communication-mcp\dist\index.js'
if (-not (Test-Path $entry)) {
  Write-Host "Install failed: $entry not found" -ForegroundColor Red
  Read-Host 'Press Enter to exit'; exit 1
}
Write-Host "entry: $entry"

Write-Host '=== 3/4 Claude Desktop ===' -ForegroundColor Cyan
$cfgPaths = @("$env:APPDATA\Claude\claude_desktop_config.json")
Get-ChildItem "$env:LOCALAPPDATA\Packages" -Directory -Filter 'Claude_*' -ErrorAction SilentlyContinue | ForEach-Object {
  $p = Join-Path $_.FullName 'LocalCache\Roaming\Claude'
  if (Test-Path $p) { $cfgPaths += (Join-Path $p 'claude_desktop_config.json') }
}
foreach ($cfg in $cfgPaths) {
  $dir = Split-Path $cfg
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  if (Test-Path $cfg) {
    Copy-Item $cfg "$cfg.bak" -Force
    $raw = Get-Content $cfg -Raw -Encoding UTF8
    if ([string]::IsNullOrWhiteSpace($raw)) { $obj = [pscustomobject]@{} } else { $obj = $raw | ConvertFrom-Json }
  } else {
    $obj = [pscustomobject]@{}
  }
  if (-not ($obj.PSObject.Properties.Name -contains 'mcpServers')) {
    $obj | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{})
  }
  $server = [pscustomobject]@{ command = $node; args = @($entry) }
  if ($obj.mcpServers.PSObject.Properties.Name -contains $Name) {
    $obj.mcpServers.$Name = $server
  } else {
    $obj.mcpServers | Add-Member -NotePropertyName $Name -NotePropertyValue $server
  }
  $json = $obj | ConvertTo-Json -Depth 32
  [IO.File]::WriteAllText($cfg, $json, (New-Object Text.UTF8Encoding $false))
  Write-Host "updated: $cfg"
}

Write-Host '=== 4/4 Codex / Claude Code ===' -ForegroundColor Cyan
if (Get-Command codex -ErrorAction SilentlyContinue) {
  & codex mcp remove $Name 2>$null | Out-Null
  & codex mcp add $Name -- $node $entry
  Write-Host 'Codex: registered'
} else { Write-Host 'Codex CLI not found (skipped)' }
if (Get-Command claude -ErrorAction SilentlyContinue) {
  & claude mcp remove -s user $Name 2>$null | Out-Null
  & claude mcp add -s user $Name -- $node $entry
  Write-Host 'Claude Code: registered'
} else { Write-Host 'Claude Code not found (skipped)' }

Write-Host ''
Write-Host 'Done. Quit Claude Desktop completely (tray icon > Quit) and start it again.' -ForegroundColor Green
Write-Host "Messages are stored in: $env:USERPROFILE\.agent-communication-mcp"
Read-Host 'Press Enter to close'
