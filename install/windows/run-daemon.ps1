# Ambit Agent runtime -- Scheduled Task wrapper.
#
# What Task Scheduler runs at the user's logon (and on unlock, on wake
# and every five minutes -- see install.ps1). The daemon (dist/main.js)
# does the interesting work; this file handles what Task Scheduler
# doesn't do for us:
#   1. Load the KEY=VALUE config into process env (Node.js reads env vars
#      via dotenv, but Task Scheduler doesn't seed them).
#   2. Redirect stdout + stderr into rotatable log files. Without this
#      the daemon's output disappears into the ether -- Task Scheduler's
#      "Last Run Result" gives no useful debugging surface.
#   3. KEEP THE DAEMON RUNNING (2026-12-14). This used to start node once
#      and exit with it; Task Scheduler then restarted it at most three
#      times and gave up until the next Windows sign-in. Two Orion laptops
#      sat offline for a day with the operator at them. Now the wrapper
#      starts node again after ANY exit, waiting longer each time, except
#      when the daemon stopped for a self-update (agent-stop.json says
#      "update"): the updater replaces the app folder and starts us again.
#      One wrapper per sign-in (a mutex), and never a second daemon.
#   4. Record how node exited (agent-exit.json, read by lifecycle.ts), so
#      the next hello tells the portal why this computer was offline.
#
# TO STOP THE AGENT BY HAND: stop the task, then end the powershell.exe
# running run-daemon.ps1 BEFORE the node.exe -- otherwise the wrapper
# starts node again. install.ps1 and uninstall.ps1 already do it in that
# order.
#
# Copied to `C:\Program Files\Ambit Agent\run-daemon.ps1` by install.ps1.
# Do not edit in place -- the next installer run will overwrite it.

$ErrorActionPreference = 'Continue'   # keep going through non-fatal errors
Set-StrictMode -Version 3.0

# --- hide the console window -----------------------------------------
# Task Scheduler launches this wrapper via `conhost.exe powershell.exe
# -WindowStyle Hidden ...` (see install.ps1). Routing through conhost.exe
# forces the CLASSIC console host instead of Windows Terminal. This matters
# for TWO reasons that we learned the hard way:
#
#   1. Hiding: Windows Terminal ignores -WindowStyle Hidden and cannot be
#      hidden from inside the process (its window belongs to a separate
#      windowsterminal.exe). conhost honors -WindowStyle Hidden, and the
#      ShowWindow(SW_HIDE) below reinforces it.
#   2. Teardown: node must SHARE this console. Task Scheduler's Stop
#      destroys the wrapper's console, which takes the node child down with
#      it — that shared-console cascade IS the teardown. Anything that
#      gives node its own console (FreeConsole) or spawns it outside the
#      job (a wscript/ShellExecute launcher) orphans node — it keeps
#      running and reporting "online" after Stop. Both were tried; both
#      failed. Do not reintroduce them.
try {
    if (-not ([System.Management.Automation.PSTypeName]'AmbitConsole.AmbitWin').Type) {
        Add-Type -Namespace 'AmbitConsole' -Name 'AmbitWin' -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
[DllImport("user32.dll")]   public static extern bool ShowWindow(System.IntPtr hWnd, int nCmdShow);
'@
    }
    $consoleHandle = [AmbitConsole.AmbitWin]::GetConsoleWindow()
    if ($consoleHandle -ne [System.IntPtr]::Zero) {
        [AmbitConsole.AmbitWin]::ShowWindow($consoleHandle, 0) | Out-Null   # 0 = SW_HIDE
    }
} catch {
    # Non-fatal: worst case the window stays visible. Never let a hide
    # failure stop the runtime.
}

$AppDir     = 'C:\Program Files\Ambit Agent\app'
$ConfigFile = 'C:\ProgramData\Ambit Agent\config'
$LogsDir    = 'C:\ProgramData\Ambit Agent\logs'
$StdoutLog  = Join-Path $LogsDir 'stdout.log'
$StderrLog  = Join-Path $LogsDir 'stderr.log'
$StateDir   = Join-Path $LogsDir 'state'
$MainJs     = Join-Path $AppDir 'dist\main.js'

function Write-WrapperLog {
    param([string]$Message)
    "$(Get-Date -Format o) [wrapper] $Message" | Out-File -FilePath $StdoutLog -Append -Encoding utf8
}

# --- one wrapper per sign-in -----------------------------------------
# Task Scheduler already refuses a second instance of the task, but the
# Start Ambit link can start this file directly when the task can't be
# started. The mutex makes the second copy leave at once.
$createdNew = $false
$script:WrapperMutex = New-Object System.Threading.Mutex($true, 'Local\AmbitAgentWrapper', [ref]$createdNew)
if (-not $createdNew) {
    exit 0
}

# --- log rotation (poor man's) ---------------------------------------
# The daemon runs indefinitely so stdout.log grows unbounded. Rotate at
# 10 MB by moving the current log aside; keep one backup. Matches the
# NSSM behavior the old installer had.
function Rotate-If-Large {
    param([string]$Path, [int]$MaxBytes = 10485760)
    if (-not (Test-Path $Path)) { return }
    $size = (Get-Item $Path).Length
    if ($size -lt $MaxBytes) { return }
    $backup = "$Path.1"
    if (Test-Path $backup) { Remove-Item -Force $backup }
    Move-Item -Force $Path $backup
}
foreach ($d in @($LogsDir)) {
    if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
}
Rotate-If-Large $StdoutLog
Rotate-If-Large $StderrLog

# --- config -----------------------------------------------------------
# Re-read before every start, so a support fix to the config takes effect
# at the next restart without a reinstall.
function Import-AgentConfig {
    if (-not (Test-Path $ConfigFile)) { return $false }
    foreach ($line in (Get-Content $ConfigFile)) {
        if ($line -match '^\s*(#|$)') { continue }
        if ($line -match '^\s*([^=]+?)\s*=\s*(.*)\s*$') {
            [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
        }
    }
    return $true
}

function Get-RunningDaemon {
    # Any node already running this install's daemon: an orphan from a
    # Task Scheduler Stop (see the note below), or one started some other
    # way. Matched on the command line, so no other node is touched.
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*$MainJs*" } |
        Select-Object -First 1
}

function Read-StateJson {
    param([string]$Name)
    $path = Join-Path $StateDir $Name
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    try { return (Get-Content -Raw -LiteralPath $path | ConvertFrom-Json) } catch { return $null }
}

function Write-StateJson {
    param([string]$Name, $Value)
    try {
        if (-not (Test-Path $StateDir)) { New-Item -ItemType Directory -Force -Path $StateDir | Out-Null }
        # ASCII: no BOM, and the values are numbers and timestamps.
        ($Value | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $StateDir $Name) -Encoding ascii
    } catch { }
}

$UtcNow = { (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'") }

# --- keep the daemon running -----------------------------------------
# Wait after an exit: 10 s, then 20, 40, 80, 160, at most 5 minutes. A
# daemon that ran for 10 minutes or more was healthy, so the next wait
# starts again at 10 s. A broken install therefore costs one log line
# every five minutes, not a tight loop.
$delay = 10
$launches = 0
$noticed = @{}

while ($true) {
    Rotate-If-Large $StdoutLog
    Rotate-If-Large $StderrLog

    if (-not (Import-AgentConfig)) {
        if (-not $noticed['config']) { "$(Get-Date -Format o) [wrapper] config file missing at $ConfigFile; waiting" | Out-File -FilePath $StderrLog -Append -Encoding utf8; $noticed['config'] = $true }
        Start-Sleep -Seconds 30
        continue
    }
    if (-not (Test-Path $MainJs)) {
        # An install or update is replacing the app folder; it stops this
        # wrapper and starts a fresh one when it is done.
        if (-not $noticed['build']) { "$(Get-Date -Format o) [wrapper] daemon build missing at $MainJs (install in progress?); waiting" | Out-File -FilePath $StderrLog -Append -Encoding utf8; $noticed['build'] = $true }
        Start-Sleep -Seconds 30
        continue
    }
    $other = Get-RunningDaemon
    if ($other) {
        if (-not $noticed['other']) { Write-WrapperLog "an Ambit Agent is already running (pid $($other.ProcessId)); not starting a second one"; $noticed['other'] = $true }
        Start-Sleep -Seconds 30
        continue
    }
    $noticed = @{}

    # Who started this daemon, for the portal (lifecycle.ts reads it).
    $startedBy = 'restart'
    if ($launches -eq 0) {
        $startedBy = 'task'
        $link = Join-Path $StateDir 'start-link.json'
        if ((Test-Path -LiteralPath $link) -and ((Get-Item -LiteralPath $link).LastWriteTime -gt (Get-Date).AddMinutes(-3))) {
            $startedBy = 'start-link'
        }
        Remove-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
    }
    $launches++
    [Environment]::SetEnvironmentVariable('AMBIT_STATE_DIR', $StateDir, 'Process')
    [Environment]::SetEnvironmentVariable('AMBIT_STARTED_BY', $startedBy, 'Process')

    Write-WrapperLog "launching daemon (node $MainJs, started by $startedBy)"
    $began = Get-Date

    # Foreground invocation -- node runs as a direct child of THIS PowerShell,
    # sharing its (hidden) console, with stdout/stderr appended to the logs.
    # This is the launch that reliably brings the daemon online; Start-Process
    # variants launched node with the wrong working dir / no stdin and it
    # exited immediately (code -1).
    #
    # NOTE -- teardown on task Stop is deliberately NOT handled here. On this
    # Windows build, Task Scheduler's Stop kills only conhost (our parent) and
    # does NOT cascade to node, so a stopped task can leave node running
    # ("online" in the portal). Every wrapper-side attempt to fix that failed
    # (shared-console cascade doesn't happen; FreeConsole gives node its own
    # console; a wscript/ShellExecute launcher and Start-Process supervision
    # broke startup or orphaned node). The durable fix belongs in the node
    # daemon itself -- the one process guaranteed to survive the Stop. Until
    # then, to fully stop the runtime, end this wrapper and then the node
    # process. Get-RunningDaemon above keeps a restarted wrapper from adding a
    # second daemon next to such an orphan.
    #
    # The working directory is the app folder only while node runs: an
    # updater must be able to rename that folder once node has exited.
    Set-Location $AppDir
    $node = (Get-Command node).Source
    & $node $MainJs 1>>$StdoutLog 2>>$StderrLog
    $exitCode = $LASTEXITCODE
    Set-Location $LogsDir

    Write-WrapperLog "daemon exited (code=$exitCode)"
    Write-StateJson 'agent-exit.json' @{ exitCode = $exitCode; at = (& $UtcNow) }

    $stop = Read-StateJson 'agent-stop.json'
    if ($stop -and $stop.PSObject.Properties['how'] -and $stop.how -eq 'update') {
        Write-WrapperLog 'the daemon stopped for an update; the updater starts it again'
        exit 0
    }

    if (((Get-Date) - $began).TotalMinutes -ge 10) { $delay = 10 }
    Write-WrapperLog "starting it again in $delay s"
    Start-Sleep -Seconds $delay
    $delay = [Math]::Min($delay * 2, 300)
}
