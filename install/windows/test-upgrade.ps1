# Ambit Agent -- end-to-end test of install.ps1 as an INSTALL and as an UPDATE.
#
# WHY THIS EXISTS
# From 2026-10-14 to 2026-12-09 every Windows installer crashed when run on
# a computer that already had the Ambit Agent (ContainsKey on an ordered
# dictionary), and a later one emptied the app folder when Windows still
# had it open. A fresh install worked both times, which is the only thing
# anyone ever ran, so neither was seen until a real customer update.
#
# This runs the real installer the way the portal's updater does:
#   1. fresh install (settings from environment variables, as staff do)
#   2. update to a newer build with the agent RUNNING from the app folder
#      and NO settings given (the updater bakes nothing in): the token,
#      the run-as user and an operator's own config line must all survive
#   3. an update whose build fails: the previous version must come back,
#      untouched, and the app folder must never be left empty
#   4. a good update after that failure: a failed attempt must not wedge it
#
# IT CHANGES THIS COMPUTER: it replaces C:\Program Files\Ambit Agent, the
# config in C:\ProgramData\Ambit Agent and the AmbitAgentRuntime task. It
# refuses to run outside CI (GitHub's throwaway Windows machines) unless
# AMBIT_ALLOW_SYSTEM_TEST=1. Never run it on a computer with a real agent.
#
# Usage (CI):  powershell -NoProfile -ExecutionPolicy Bypass -File install\windows\test-upgrade.ps1 -Zip <built zip>
# Expect:      every check [PASS]; exit 1 on any [FAIL].
#
# ASCII only: PS 5.1 reads a BOM-less .ps1 as Windows-1252.

param(
    [Parameter(Mandatory = $true)][string]$Zip
)

$ErrorActionPreference = 'Stop'

if ($env:CI -ne 'true' -and $env:AMBIT_ALLOW_SYSTEM_TEST -ne '1') {
    Write-Host "Refusing to run: this replaces the installed Ambit Agent on this computer."
    Write-Host "It is for CI machines. Set AMBIT_ALLOW_SYSTEM_TEST=1 only on a throwaway VM."
    exit 2
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$here        = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$InstallRoot = 'C:\Program Files\Ambit Agent'
$AppDir      = Join-Path $InstallRoot 'app'
$Aside       = "$AppDir.before-update"
$ConfigFile  = 'C:\ProgramData\Ambit Agent\config'
$TaskName    = 'AmbitAgentRuntime'
$Work        = Join-Path $env:RUNNER_TEMP 'ambit-upgrade-test'
if (-not $env:RUNNER_TEMP) { $Work = Join-Path $env:TEMP 'ambit-upgrade-test' }

$script:failures = 0
function Check {
    param([bool]$Ok, [string]$What)
    if ($Ok) { Write-Host "[PASS] $What" -ForegroundColor Green }
    else { Write-Host "[FAIL] $What" -ForegroundColor Red; $script:failures++ }
}
function Step { param($m) Write-Host ""; Write-Host "=== $m ===" -ForegroundColor Cyan }

function Installed-Version {
    $f = Join-Path $AppDir 'build-info.json'
    if (-not (Test-Path -LiteralPath $f)) { return $null }
    return (Get-Content -Raw -LiteralPath $f | ConvertFrom-Json).version
}
function Config-Value {
    param($Key)
    foreach ($line in (Get-Content -LiteralPath $ConfigFile)) {
        if ($line -match "^\s*$Key\s*=(.*)$") { return $Matches[1].Trim() }
    }
    return $null
}

# A copy of the built zip with a different version stamp, and optionally a
# package-lock.json npm ci will refuse -- the most likely real failure (a
# laptop whose network drops mid-install fails at the same step).
function New-Variant {
    param([string]$Version, [switch]$BreakLockfile)
    $dir = Join-Path $Work $Version
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    foreach ($f in 'install.bat', 'install.ps1', 'run-daemon.ps1') {
        Copy-Item -LiteralPath (Join-Path $here $f) -Destination $dir -Force
    }
    $out = Join-Path $dir "ambitagent-client-$Version.zip"
    Copy-Item -LiteralPath $Zip -Destination $out -Force
    $z = [System.IO.Compression.ZipFile]::Open($out, 'Update')
    try {
        $replace = @{ 'build-info.json' = (@{ version = $Version } | ConvertTo-Json) }
        if ($BreakLockfile) { $replace['package-lock.json'] = '{ this is not json' }
        foreach ($name in $replace.Keys) {
            $old = $z.Entries | Where-Object { $_.FullName -eq $name }
            foreach ($e in @($old)) { if ($e) { $e.Delete() } }
            $entry = $z.CreateEntry($name)
            $w = New-Object System.IO.StreamWriter($entry.Open())
            $w.Write($replace[$name]); $w.Close()
        }
    } finally { $z.Dispose() }
    return $dir
}

# Run the installer as the updater does: its own process, no console input
# (a prompt it should not have asked turns into a failure, not a hang).
function Run-Installer {
    param([string]$Dir)
    $ps1 = Join-Path $Dir 'install.ps1'
    $log = Join-Path $Dir 'install.log'
    cmd /c "powershell -NoProfile -ExecutionPolicy Bypass -File `"$ps1`" < NUL > `"$log`" 2>&1"
    $code = $LASTEXITCODE
    Get-Content -LiteralPath $log | ForEach-Object { Write-Host "    | $_" }
    return @{ Code = $code; Log = (Get-Content -Raw -LiteralPath $log) }
}

function Clear-Settings {
    foreach ($v in 'AMBIT_ADMIN_URL', 'AMBIT_ENROLLMENT_TOKEN', 'AMBIT_RUN_AS_USER', 'AMBIT_HEADLESS', 'AMBIT_LOG_LEVEL') {
        Remove-Item -Path "env:$v" -ErrorAction SilentlyContinue
    }
}

if (Test-Path -LiteralPath $Work) { Remove-Item -Recurse -Force -LiteralPath $Work }
New-Item -ItemType Directory -Force -Path $Work | Out-Null
$stamp = { param($min) (Get-Date).ToUniversalTime().AddMinutes($min).ToString('yyyyMMdd-HHmmss') }
$v1 = "$(& $stamp 0)-0000001"
$v2 = "$(& $stamp 1)-0000002"
$v3bad = "$(& $stamp 2)-0000003"
$v4 = "$(& $stamp 3)-0000004"
$me = (& whoami)
$token = 'ci-test-enrollment-token'

# ---------------------------------------------------------------------
Step "1. Fresh install ($v1)"
Clear-Settings
$env:AMBIT_ADMIN_URL = 'http://127.0.0.1:9'   # nothing listens: the agent just retries
$env:AMBIT_ENROLLMENT_TOKEN = $token
$env:AMBIT_RUN_AS_USER = $me
$r = Run-Installer (New-Variant $v1)
Check ($r.Code -eq 0) "fresh install exits 0 (got $($r.Code))"
Check ((Installed-Version) -eq $v1) "installed version is $v1 (got $(Installed-Version))"
Check ((Config-Value 'ENROLLMENT_TOKEN') -eq $token) 'config has the enrollment token'
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Check ([bool]$task) 'scheduled task registered'
$taskUser = if ($task) { [string]$task.Principal.UserId } else { '' }
Check (Test-Path -LiteralPath (Join-Path $AppDir 'dist\main.js')) 'dist\main.js built'
# 2026-12-14: the agent must come back without a Windows sign-in.
$kinds = if ($task) { @($task.Triggers | ForEach-Object { $_.CimClass.CimClassName }) } else { @() }
Check ($kinds -contains 'MSFT_TaskLogonTrigger') 'task starts at logon'
Check ($kinds -contains 'MSFT_TaskSessionStateChangeTrigger') 'task starts on unlock'
Check ($kinds -contains 'MSFT_TaskEventTrigger') 'task starts on wake from sleep'
Check ($kinds -contains 'MSFT_TaskTimeTrigger') 'task checks every five minutes'
Check ($task -and $task.Settings.RestartCount -ge 999) "task restarts without giving up (RestartCount $($task.Settings.RestartCount))"
Check ($task -and [string]$task.Settings.MultipleInstances -eq 'IgnoreNew') 'a trigger never starts a second copy'
Check (Test-Path -LiteralPath 'C:\Program Files\Ambit Agent\start-agent.ps1') 'Start Ambit script installed'
$cmd = (Get-ItemProperty -Path 'HKLM:\SOFTWARE\Classes\ambit-agent\shell\open\command' -ErrorAction SilentlyContinue).'(default)'
Check ($cmd -and $cmd -like '*start-agent.ps1*' -and $cmd -notlike '*%1*') 'ambit-agent:// link registered, and it reads nothing from the link'

# An operator's own line (a support-call fix) must survive every update.
Add-Content -LiteralPath $ConfigFile -Value 'AMBIT_CHROME_DISABLE_GPU=1'

# ---------------------------------------------------------------------
Step "2. Update to $v2 with the agent running from the app folder, no settings given"
Clear-Settings
# Something running FROM the app folder, holding it open the way the agent
# does -- deterministic, unlike a logon task on a CI machine. Matched by
# the installer the same way it matches the real agent: node.exe with the
# install folder on its command line.
$hold = Join-Path $AppDir 'ci-hold.js'
Set-Content -LiteralPath $hold -Value 'setInterval(() => {}, 1000);'
$holder = Start-Process -FilePath 'node' -ArgumentList "`"$hold`"" -WorkingDirectory $AppDir -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 2
Check (-not $holder.HasExited) 'a process is running from the app folder before the update'
try { Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch { }

$r = Run-Installer (New-Variant $v2)
Check ($r.Code -eq 0) "update exits 0 (got $($r.Code))"
Check ($r.Log -notmatch 'ContainsKey') 'no ContainsKey crash'
Check ((Installed-Version) -eq $v2) "installed version is $v2 (got $(Installed-Version))"
Check (-not (Test-Path -LiteralPath $Aside)) 'the set-aside copy was cleaned up'
Check ((Config-Value 'ENROLLMENT_TOKEN') -eq $token) 'enrollment token kept without being given'
Check ((Config-Value 'ADMIN_URL') -eq 'http://127.0.0.1:9') 'admin URL kept without being given'
Check ((Config-Value 'AMBIT_CHROME_DISABLE_GPU') -eq '1') "the operator's own config line survived"
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Check ($task -and [string]$task.Principal.UserId -eq $taskUser) "the task still runs as $taskUser"
Check ($r.Log -match 'keeping the user the Ambit Agent already runs as') 'it reused the user instead of asking'
$holder.Refresh()
Check ($holder.HasExited) 'the process running from the old app folder was stopped'

# ---------------------------------------------------------------------
Step "3. An update whose build fails ($v3bad): the previous version must come back"
Clear-Settings
$r = Run-Installer (New-Variant $v3bad -BreakLockfile)
Check ($r.Code -ne 0) "failed update exits non-zero (got $($r.Code))"
Check ($r.Log -match 'Putting the previous version back') 'it said it was putting the previous version back'
Check ((Installed-Version) -eq $v2) "still on $v2 (got $(Installed-Version))"
Check (Test-Path -LiteralPath (Join-Path $AppDir 'dist\main.js')) "the previous build is intact (dist\main.js)"
Check (Test-Path -LiteralPath (Join-Path $AppDir 'node_modules')) 'the previous node_modules is intact'
Check (-not (Test-Path -LiteralPath $Aside)) 'no set-aside copy left behind'
Check ((Config-Value 'ENROLLMENT_TOKEN') -eq $token) 'config untouched by the failed update'
Check ([bool](Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) 'the task is still registered'

# ---------------------------------------------------------------------
Step "4. A good update after the failure ($v4)"
Clear-Settings
$r = Run-Installer (New-Variant $v4)
Check ($r.Code -eq 0) "update after a failure exits 0 (got $($r.Code))"
Check ((Installed-Version) -eq $v4) "installed version is $v4 (got $(Installed-Version))"
Check ((Config-Value 'AMBIT_CHROME_DISABLE_GPU') -eq '1') "the operator's own config line still there"

# ---------------------------------------------------------------------
Write-Host ""
if ($script:failures -gt 0) {
    Write-Host "$($script:failures) check(s) FAILED" -ForegroundColor Red
    exit 1
}
Write-Host 'All checks passed.' -ForegroundColor Green
exit 0
