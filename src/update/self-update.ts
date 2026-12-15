import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import type { RuntimeToAdmin, UpdateClientMessage, UpdateStatusMessage } from '../protocol/ws.js';

/**
 * Self-update: what this daemon does when someone clicks Update in the portal.
 *
 * ── THE SHAPE ──
 *   1. Refuse if a run is active, an update is already under way, or this
 *      is not an installed copy (a developer checkout must never install
 *      the production agent over itself).
 *   2. Download the release bundle for this OS from the admin, with the
 *      enrollment token this daemon already holds, into a fresh temp dir.
 *   3. Unpack it with the OS's own tool — no new dependency in the
 *      lockfile — and check the files an install needs are there.
 *   4. Launch the platform installer so that it OUTLIVES this daemon,
 *      because the installer's job is to stop this daemon and replace it:
 *        macOS   — a one-shot LaunchAgent of its own (outside this job;
 *                  install.sh's `launchctl unload` of the daemon would
 *                  take a plain child down with it).
 *        Windows — elevated through ShellExecute RunAs: one UAC "Yes" from
 *                  the person at the desk. The elevated process is not in
 *                  the Scheduled Task's console or job, so stopping the
 *                  task cannot reach it.
 *   5. Tell the admin it started. The new build reports itself through the
 *      ordinary `hello.version` when it reconnects.
 *
 * Anything that fails before step 4 has taken over is reported to the
 * admin in a plain sentence, and this daemon keeps running as it was.
 *
 * Re-running the installer is the SUPPORTED upgrade path on both
 * platforms: each reads the existing config (env > existing config >
 * prompt), so the enrollment token and admin URL are reused without a
 * prompt. Nothing secret is written by this module — the token is only
 * ever sent as the Authorization header of the download.
 *
 * Never automatic: the only entry point is an `update_client` message,
 * which the admin sends only when a person clicks Update.
 */

export type UpdatePlatform = 'windows' | 'macos';

export function platformOf(p: NodeJS.Platform | string): UpdatePlatform | null {
  if (p === 'win32') return 'windows';
  if (p === 'darwin') return 'macos';
  return null;
}

/** Parse the message defensively: it arrived over the network. */
export function parseUpdateClient(msg: unknown): UpdateClientMessage | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  if (m.type !== 'update_client') return null;
  const releaseId = typeof m.releaseId === 'number' ? String(m.releaseId) : m.releaseId;
  if (typeof releaseId !== 'string' || !/^\d+$/.test(releaseId)) return null;
  if (typeof m.version !== 'string' || !VERSION_RE.test(m.version)) return null;
  return { type: 'update_client', releaseId, version: m.version };
}

/** The build-stamp shape; it ends up in file names and a shell script. */
const VERSION_RE = /^\d{8}-\d{6}-[0-9a-f]{7,40}(-dirty)?$/;

export function bundleUrl(adminUrl: string, releaseId: string, platform: UpdatePlatform): string {
  const base = adminUrl.replace(/\/+$/, '');
  return `${base}/rest/client-releases/runtime-bundle?release_id=${encodeURIComponent(releaseId)}&platform=${platform}`;
}

/** Where the installers put the app. Self-update only runs from there. */
export function installedAppDir(
  platform: UpdatePlatform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return platform === 'windows'
    ? win32.join(env.ProgramFiles || 'C:\\Program Files', 'Ambit Agent', 'app')
    : posix.join(home, 'Library', 'Application Support', 'Ambit Agent', 'app');
}

export function isInstalledCopy(appRoot: string, platform: UpdatePlatform, expected: string): boolean {
  // The path rules of the platform being checked, not the one running this:
  // identical on a real install, and lets the tests run on any machine.
  const path = platform === 'windows' ? win32 : posix;
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '');
  const a = norm(appRoot);
  const b = norm(expected);
  return platform === 'windows' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** This module's app root: dist/update/self-update.js → the app folder. */
function currentAppRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** The reason to refuse, as a sentence for the portal, or null to go ahead. */
export function refuseReason(a: {
  activeRuns: number;
  updating: boolean;
  platform: UpdatePlatform | null;
  installed: boolean;
}): string | null {
  if (a.updating) return 'An update is already under way on this computer.';
  if (a.activeRuns > 0) {
    return 'A run is in progress on this computer. Update it once the run has finished.';
  }
  if (!a.platform) {
    return "This computer's operating system cannot be updated from the portal; only Windows and macOS can.";
  }
  if (!a.installed) {
    return 'This Ambit Agent is running from a developer copy, not an installation, so it will not update itself.';
  }
  return null;
}

/** Files an extracted bundle must contain. Null = complete, else what is missing. */
export function missingBundleFiles(platform: UpdatePlatform, names: string[]): string[] {
  const need =
    platform === 'windows' ? ['install.ps1', 'run-daemon.ps1'] : ['install.sh'];
  const missing = need.filter((n) => !names.includes(n));
  if (!names.some((n) => /^ambitagent-client-.+\.zip$/.test(n))) missing.push('ambitagent-client-<version>.zip');
  return missing;
}

/** Bash single-quote a value. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell single-quote a value. */
export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** `powershell -EncodedCommand` wants base64 of UTF-16LE. No quoting to get wrong. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

// ── macOS ────────────────────────────────────────────────────────────

/**
 * Deliberately NOT a substring of the daemon's `com.ambitllc.agent`:
 * install.sh asks `launchctl list | grep -q com.ambitllc.agent`, and a
 * label containing that would answer for the daemon.
 */
export const MAC_UPDATER_LABEL = 'com.ambitllc.updater';

export function buildMacUpdaterScript(a: { workDir: string; bundleDir: string; version: string }): string {
  return [
    '#!/bin/bash',
    '# Written by the Ambit Agent daemon for one self-update, run by a',
    `# one-shot LaunchAgent (${MAC_UPDATER_LABEL}) so it survives install.sh`,
    '# unloading the daemon. Removes itself when done.',
    'set -u',
    `WORK=${shQuote(a.workDir)}`,
    `BUNDLE=${shQuote(a.bundleDir)}`,
    `LABEL=${shQuote(MAC_UPDATER_LABEL)}`,
    'DAEMON_PLIST="$HOME/Library/LaunchAgents/com.ambitllc.agent.plist"',
    `echo "==> $(date -u +%Y-%m-%dT%H:%M:%SZ) updating the Ambit Agent to ${a.version}"`,
    'cd "$BUNDLE" || exit 1',
    '# No terminal: install.sh reuses the existing config and never prompts',
    '# on an upgrade. stdin from /dev/null so nothing can wait on input.',
    'bash ./install.sh </dev/null',
    'code=$?',
    'if [ "$code" -ne 0 ]; then',
    '  echo "[x] install.sh exited $code. Making sure the agent is loaded."',
    '  # install.sh builds in a staging dir and only unloads the daemon',
    '  # once the build succeeded, so this is usually a no-op.',
    '  launchctl load "$DAEMON_PLIST" 2>/dev/null || true',
    'else',
    '  echo "==> update finished"',
    'fi',
    'rm -rf "$WORK"',
    '# Last: removing our own job ends this script.',
    'launchctl remove "$LABEL" 2>/dev/null',
    'exit "$code"',
    '',
  ].join('\n');
}

export function buildMacUpdaterPlist(a: { scriptPath: string; logPath: string; pathEnv: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(MAC_UPDATER_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${xmlEscape(a.scriptPath)}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>StandardOutPath</key><string>${xmlEscape(a.logPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(a.logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xmlEscape(a.pathEnv)}</string>
  </dict>
</dict>
</plist>
`;
}

// ── Windows ──────────────────────────────────────────────────────────

export const WINDOWS_UPDATER_SCRIPT = 'ambit-update.ps1';
export const WINDOWS_UPDATER_CONFIG = 'ambit-update.json';
/** Written by the daemon when it gives up waiting on the UAC prompt. */
export const WINDOWS_CANCEL_MARKER = 'cancelled';
/** The outer launcher's exit code when the person declined the UAC prompt. */
export const EXIT_UAC_DECLINED = 12;

/**
 * The elevated script. Static text: every value it needs comes from the
 * JSON beside it, so there is nothing to quote into a command line.
 *
 * ASCII only (PowerShell 5.1 reads a BOM-less .ps1 as Windows-1252).
 */
export function buildWindowsUpdaterScript(): string {
  return `# Ambit Agent self-update, elevated. Written by the daemon for one update.
# Reads ambit-update.json beside it. Log: C:\\ProgramData\\Ambit Agent\\logs\\update.log
$ErrorActionPreference = 'Continue'
$here = $PSScriptRoot
$cfg = Get-Content -Raw -LiteralPath (Join-Path $here '${WINDOWS_UPDATER_CONFIG}') | ConvertFrom-Json
$TaskName = 'AmbitAgentRuntime'
$AppDir = Join-Path $env:ProgramFiles 'Ambit Agent\\app'
$Backup = "$AppDir.previous"
$LogsDir = 'C:\\ProgramData\\Ambit Agent\\logs'
try { New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null } catch {}
try { Start-Transcript -Path (Join-Path $LogsDir 'update.log') -Append | Out-Null } catch {}

# The daemon gave up waiting for this prompt and told the portal so.
# Running now would surprise everyone; do nothing.
if (Test-Path -LiteralPath (Join-Path $here '${WINDOWS_CANCEL_MARKER}')) {
    Write-Host 'This update was cancelled before it was allowed. Nothing changed.'
    try { Stop-Transcript | Out-Null } catch {}
    Start-Sleep -Seconds 10
    exit 0
}

Write-Host ''
Write-Host "Updating the Ambit Agent to $($cfg.version)."
Write-Host 'Leave this window open. It takes a few minutes and closes by itself.'
Write-Host ''

# 0. Switch the task off while the app folder is replaced: it also starts
#    the agent on unlock, on wake and every five minutes, and a start in
#    the middle of the swap would hold the folder open. install.ps1
#    registers it again (switched on); step 4 switches it on either way.
try { Disable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null } catch {}

# 1. The old daemon exits by itself once this window has opened. Wait for
#    it: its working directory is the app folder, and Windows will not
#    remove a folder a running process is sitting in.
$deadline = (Get-Date).AddSeconds(60)
while ((Get-Process -Id $cfg.daemonPid -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) {
    Start-Sleep -Milliseconds 500
}
$p = Get-Process -Id $cfg.daemonPid -ErrorAction SilentlyContinue
if ($p -and $p.ProcessName -eq 'node') {
    Write-Host 'The old agent did not stop on its own; stopping it.'
    Stop-Process -Id $cfg.daemonPid -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

# 2. Set the current version aside so a failed install can be undone.
$backedUp = $false
if (Test-Path -LiteralPath $Backup) { Remove-Item -Recurse -Force -LiteralPath $Backup -ErrorAction SilentlyContinue }
if (Test-Path -LiteralPath $AppDir) {
    try {
        Rename-Item -LiteralPath $AppDir -NewName 'app.previous' -ErrorAction Stop
        $backedUp = $true
    } catch {
        Write-Host "Could not set the current version aside ($($_.Exception.Message)). Continuing without a way back."
    }
}

# 3. The supported upgrade path: re-run install.ps1. It reuses the
#    existing config (admin URL, enrollment token, operator keys) and
#    needs only the run-as user, which the daemon told us.
$env:AMBIT_RUN_AS_USER = $cfg.runAsUser
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'install.ps1')
$code = $LASTEXITCODE

if ($code -eq 0) {
    if ($backedUp) { Remove-Item -Recurse -Force -LiteralPath $Backup -ErrorAction SilentlyContinue }
    Write-Host 'Update finished.'
} else {
    Write-Host "The update failed (installer exit code $code). Putting the previous version back."
    if ($backedUp) {
        if (Test-Path -LiteralPath $AppDir) { Remove-Item -Recurse -Force -LiteralPath $AppDir -ErrorAction SilentlyContinue }
        try { Rename-Item -LiteralPath $Backup -NewName 'app' -ErrorAction Stop } catch { Write-Host "Could not restore the previous version: $($_.Exception.Message)" }
    }
}

# 4. Whatever happened, leave the agent running. install.ps1 starts the
#    task only when the elevated account is the task's user.
try { Enable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null } catch {}
$t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($t -and $t.State -ne 'Running') {
    try { Start-ScheduledTask -TaskName $TaskName } catch { Write-Host "Could not start the agent: $($_.Exception.Message)" }
}

try { Stop-Transcript | Out-Null } catch {}
if ($code -ne 0) {
    Write-Host ''
    Write-Host 'This window closes in two minutes.'
    Start-Sleep -Seconds 120
}
exit $code
`;
}

export function buildWindowsUpdaterConfig(a: { daemonPid: number; runAsUser: string; version: string }): string {
  return JSON.stringify({ daemonPid: a.daemonPid, runAsUser: a.runAsUser, version: a.version }, null, 2);
}

/**
 * The command the daemon runs to raise the UAC prompt. A short-lived,
 * hidden, UNELEVATED PowerShell that asks ShellExecute to start the
 * elevated one and returns as soon as it has (no -Wait): exit 0 when the
 * person clicked Yes, EXIT_UAC_DECLINED when they clicked No.
 */
export function buildWindowsLaunch(scriptPath: string): { file: string; args: string[] } {
  // Embedded double quotes keep a path with spaces in one argument. A
  // Windows path cannot contain a double quote, so nothing needs escaping
  // there; the PowerShell literal around it is single-quoted.
  const elevatedArgs = `-NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    // Progress records go to stderr as CLIXML and would garble a failure sentence.
    "$ProgressPreference = 'SilentlyContinue'",
    'try {',
    `  Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe') -Verb RunAs -ArgumentList ${psQuote(elevatedArgs)} | Out-Null`,
    '  exit 0',
    '} catch {',
    '  $e = $_.Exception',
    '  while ($e) {',
    `    if ($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 1223) { exit ${EXIT_UAC_DECLINED} }`,
    '    $e = $e.InnerException',
    '  }',
    `  if ($_.Exception.Message -match 'cancel') { exit ${EXIT_UAC_DECLINED} }`,
    '  [Console]::Error.WriteLine($_.Exception.Message)',
    '  exit 13',
    '}',
  ].join('\n');
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script)],
  };
}

/** Who the Scheduled Task runs as: this process's own identity. */
export function windowsRunAsUser(env: NodeJS.ProcessEnv = process.env): string {
  if (env.USERDOMAIN && env.USERNAME) return `${env.USERDOMAIN}\\${env.USERNAME}`;
  return env.USERNAME || userInfo().username;
}

/** The sentence for a launcher exit, or null when it worked. */
export function describeWindowsLaunch(code: number | null, stderr: string, current: string): string | null {
  if (code === 0) return null;
  if (code === EXIT_UAC_DECLINED) {
    return `The Windows prompt to allow the update was declined, so nothing changed. This computer is still on ${current}.`;
  }
  const detail = stderr.trim().split(/\r?\n/)[0]?.slice(0, 200);
  return `Could not start the installer${detail ? ` (${detail})` : ''}. This computer is still on ${current}.`;
}

// ── The updater ──────────────────────────────────────────────────────

export interface SelfUpdaterDeps {
  config: Config;
  log: Logger;
  send: (msg: RuntimeToAdmin) => void;
  activeRunCount: () => number;
  /**
   * Windows only: stop this daemon cleanly (exit 0, so Task Scheduler does
   * not restart it) once the elevated installer is running.
   */
  exitForUpdate: () => void;
}

export interface SelfUpdater {
  handle(msg: UpdateClientMessage): Promise<void>;
  /** True from the moment an update is accepted. New runs are refused meanwhile. */
  isUpdating(): boolean;
}

/** How long a person has to answer the UAC prompt. */
const UAC_WAIT_MS = 15 * 60_000;
/** macOS: if install.sh has not replaced us by then, it is not going to. */
const MAC_WATCHDOG_MS = 30 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

export function createSelfUpdater(deps: SelfUpdaterDeps): SelfUpdater {
  const { config, log, send } = deps;
  let updating = false;

  const status = (msg: UpdateClientMessage, state: UpdateStatusMessage['state'], message: string) => {
    log.info({ releaseId: msg.releaseId, version: msg.version, state, message }, 'self-update status');
    send({ type: 'update_status', releaseId: msg.releaseId, version: msg.version, state, message });
  };

  const run = (file: string, args: string[], timeoutMs: number) =>
    new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolveRun) => {
      execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        const code = e ? (typeof e.code === 'number' ? e.code : null) : 0;
        resolveRun({ code, stdout: String(stdout), stderr: String(stderr || (e && typeof e.code !== 'number' ? e.message : '')), timedOut: !!e?.killed });
      });
    });

  async function download(msg: UpdateClientMessage, platform: UpdatePlatform, dest: string): Promise<void> {
    const url = bundleUrl(config.adminUrl, msg.releaseId, platform);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${config.enrollmentToken}` },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`Could not download the update from the Ambit server (${(err as Error).message}).`);
    }
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body?.error === 'string') detail = body.error;
      } catch { /* not JSON */ }
      throw new Error(`Could not download the update from the Ambit server (${detail}).`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error('The update download was empty.');
    await writeFile(dest, bytes);
  }

  async function extract(zipPath: string, destDir: string, platform: UpdatePlatform): Promise<void> {
    const r =
      platform === 'windows'
        ? await run(
            'powershell.exe',
            [
              '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
              encodePowerShell(
                `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(destDir)} -Force`,
              ),
            ],
            5 * 60_000,
          )
        : await run('/usr/bin/unzip', ['-q', '-o', zipPath, '-d', destDir], 5 * 60_000);
    if (r.code !== 0) {
      throw new Error(`Could not unpack the update (${(r.stderr.trim().split(/\r?\n/)[0] || `exit ${r.code}`).slice(0, 200)}).`);
    }
  }

  async function launchMac(msg: UpdateClientMessage, workDir: string, bundleDir: string): Promise<void> {
    const scriptPath = join(workDir, 'ambit-update.sh');
    const plistPath = join(workDir, `${MAC_UPDATER_LABEL}.plist`);
    const logDir = join(homedir(), 'Library', 'Logs', 'Ambit Agent');
    await writeFile(scriptPath, buildMacUpdaterScript({ workDir, bundleDir, version: msg.version }), { mode: 0o755 });
    const pathEnv = [
      dirname(process.execPath),
      '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    ].join(':');
    await writeFile(plistPath, buildMacUpdaterPlist({ scriptPath, logPath: join(logDir, 'update.log'), pathEnv }));
    // A previous updater job, if one is somehow still loaded.
    await run('/bin/launchctl', ['remove', MAC_UPDATER_LABEL], 30_000);
    const r = await run('/bin/launchctl', ['load', plistPath], 30_000);
    if (r.code !== 0) {
      throw new Error(`Could not start the installer (launchctl: ${(r.stderr.trim() || `exit ${r.code}`).slice(0, 200)}).`);
    }
  }

  async function launchWindows(msg: UpdateClientMessage, bundleDir: string): Promise<string | null> {
    const scriptPath = join(bundleDir, WINDOWS_UPDATER_SCRIPT);
    await writeFile(scriptPath, buildWindowsUpdaterScript());
    await writeFile(
      join(bundleDir, WINDOWS_UPDATER_CONFIG),
      buildWindowsUpdaterConfig({ daemonPid: process.pid, runAsUser: windowsRunAsUser(), version: msg.version }),
    );
    const { file, args } = buildWindowsLaunch(scriptPath);
    const r = await run(file, args, UAC_WAIT_MS);
    if (r.timedOut) {
      // Someone may still click Yes later; the marker makes that a no-op.
      await writeFile(join(bundleDir, WINDOWS_CANCEL_MARKER), 'cancelled by the daemon\n').catch(() => {});
      return `No one answered the Windows prompt on this computer within ${UAC_WAIT_MS / 60_000} minutes, so nothing changed. This computer is still on ${config.version}.`;
    }
    return describeWindowsLaunch(r.code, r.stderr, config.version);
  }

  return {
    isUpdating: () => updating,

    async handle(msg: UpdateClientMessage): Promise<void> {
      const platform = platformOf(process.platform);
      const refusal = refuseReason({
        activeRuns: deps.activeRunCount(),
        updating,
        platform,
        installed: platform ? isInstalledCopy(currentAppRoot(), platform, installedAppDir(platform)) : false,
      });
      if (refusal || !platform) {
        status(msg, 'refused', refusal ?? 'This computer cannot update itself.');
        return;
      }

      updating = true;
      let workDir: string | null = null;
      let handedOver = false;
      try {
        workDir = await mkdtemp(join(tmpdir(), 'ambit-update-'));
        const zipPath = join(workDir, 'bundle.zip');
        const bundleDir = join(workDir, 'bundle');
        log.info({ releaseId: msg.releaseId, version: msg.version, from: config.version, platform }, 'self-update: downloading');
        await download(msg, platform, zipPath);
        await extract(zipPath, bundleDir, platform);
        const missing = missingBundleFiles(platform, await readdir(bundleDir));
        if (missing.length) throw new Error(`The update download was incomplete (missing ${missing.join(', ')}).`);

        if (platform === 'macos') {
          await launchMac(msg, workDir, bundleDir);
          handedOver = true;
          status(msg, 'started', `Installing ${msg.version}. The Ambit Agent on this computer restarts by itself in a few minutes.`);
          // install.sh unloads this daemon after its build succeeds. If it
          // never does (the build failed and it left us running), stop
          // refusing runs and say so.
          setTimeout(() => {
            if (!updating) return;
            updating = false;
            status(msg, 'failed', `The installer did not finish within ${MAC_WATCHDOG_MS / 60_000} minutes. This computer is still on ${config.version}; see ~/Library/Logs/Ambit Agent/update.log.`);
          }, MAC_WATCHDOG_MS).unref();
          return;
        }

        log.info({}, 'self-update: asking Windows for permission (UAC prompt on this desktop)');
        const problem = await launchWindows(msg, bundleDir);
        if (problem) throw new Error(problem);
        handedOver = true;
        status(msg, 'started', `Installing ${msg.version}. The Ambit Agent on this computer restarts by itself in a few minutes.`);
        // Give the status frame a moment to leave, then get out of the
        // installer's way (it waits for this pid before touching the app).
        setTimeout(() => deps.exitForUpdate(), 1500);
      } catch (err) {
        updating = false;
        const text = (err as Error).message || 'The update could not start.';
        const sentence = /still on/.test(text) ? text : `${text} This computer is still on ${config.version}.`;
        log.warn({ err: text }, 'self-update failed');
        status(msg, 'failed', sentence);
      } finally {
        // Once handed over, the installer owns the temp dir (and on macOS
        // removes it). Otherwise it is ours to clean.
        if (!handedOver && workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

