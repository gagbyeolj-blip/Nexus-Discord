<#
  Stops the whitelist bot of THIS bot folder only: the node.exe whose command line holds the absolute path of
  <BotDir>\src\main.ts (run-whitelist-bot.ps1 starts it that way). Other node processes are never touched.
  With -TaskName the scheduled task is ended first, so its restart-on-failure does not start the bot again.
  Stopping mid-request is safe: the next start answers that message from the API's record (same requestId).
#>
param(
  [Parameter(Mandatory = $true)][string]$BotDir,
  [string]$TaskName = "",
  [switch]$DryRun
)
$ErrorActionPreference = "Stop"
$main = (Resolve-Path -LiteralPath (Join-Path $BotDir "src\main.ts")).Path

if ($TaskName -ne "") {
  if ($DryRun) { "would end scheduled task: $TaskName" } else { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
}
$mine = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($main, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
if ($mine.Count -eq 0) { "no running whitelist bot for $main"; exit 0 }
foreach ($p in $mine) {
  if ($DryRun) { "would stop pid $($p.ProcessId)" } else { Stop-Process -Id $p.ProcessId -Force; "stopped pid $($p.ProcessId)" }
}
