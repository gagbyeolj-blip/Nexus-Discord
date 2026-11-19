<#
  Temporary production launcher for the whitelist bot (until the Nexus service manager takes this over).
  Meant to be the ACTION of one Windows Task Scheduler task (see deploy/windows/README.md); it can also be run by hand.

  - runs `node src/main.ts` in the bot folder with WHITELIST_BOT_CONFIG set; the token stays in the files that
    config.json points to (never on the command line, never in the log);
  - one log file per start (stdout and stderr), files older than -KeepDays are deleted;
  - returns the bot's exit code, so the task's "restart on failure" setting sees a crash;
  - a second copy is refused by the bot itself (exit code 5, src/instanceLock.ts).
#>
param(
  [Parameter(Mandatory = $true)][string]$BotDir,
  [Parameter(Mandatory = $true)][string]$ConfigPath,
  [Parameter(Mandatory = $true)][string]$LogDir,
  [int]$KeepDays = 14,
  [string]$NodePath = "node"
)
$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath (Join-Path $BotDir "src\main.ts"))) { Write-Error "bot not found: $BotDir"; exit 10 }
if (-not (Test-Path -LiteralPath $ConfigPath)) { Write-Error "config not found: $ConfigPath"; exit 11 }
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# log rotation: by age only, never anything outside $LogDir
Get-ChildItem -LiteralPath $LogDir -Filter "whitelist-bot-*.log" -File -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$KeepDays) } |
  Remove-Item -Force -ErrorAction SilentlyContinue

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$out = Join-Path $LogDir "whitelist-bot-$stamp.out.log"
$err = Join-Path $LogDir "whitelist-bot-$stamp.err.log"

$env:WHITELIST_BOT_CONFIG = (Resolve-Path -LiteralPath $ConfigPath).Path
# absolute path of main.ts in the command line: stop-whitelist-bot.ps1 finds exactly this bot by it
$main = (Resolve-Path -LiteralPath (Join-Path $BotDir "src\main.ts")).Path
$p = Start-Process -FilePath $NodePath -ArgumentList @("`"$main`"") -WorkingDirectory $BotDir `
  -RedirectStandardOutput $out -RedirectStandardError $err -NoNewWindow -PassThru -Wait
exit $p.ExitCode
