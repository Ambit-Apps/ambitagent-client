/**
 * Keep the computer awake while an agent is running (Jordan, 2026-12-16).
 *
 * ── WHY ──
 * A run that is half done when the laptop goes to sleep is the worst kind of
 * failure: the browser vanishes mid-write (disputes runs 576 and 645 both
 * ended with "browser has been closed"), the work is left half filed, and
 * the customer finds out the next morning. So from the moment a run starts
 * until it ends, the computer is not allowed to fall asleep from idleness.
 *
 * That includes a run waiting on a person's review. The admin caps that wait
 * at 3 hours (ambitagent-admin run-approvals/timeout.ts) and times the run
 * out, so a review nobody opens cannot hold a computer awake all day.
 *
 * ── WHAT IT DOES NOT DO ──
 *  - The SCREEN may still turn off and lock. Only system sleep is held off.
 *  - Closing a laptop's lid, pressing the power button or choosing Sleep
 *    still sleeps it. Those are a person's decision; we do not change anyone's
 *    power settings.
 *  - It never holds on longer than 6 hours for one run (KEEP_AWAKE_MAX_MS).
 *    A run that hangs must not become "my computer never sleeps any more":
 *    after 6 hours that run's hold is let go even if it is still going.
 *  - It never fails or slows a run. If the helper can't start, the run goes
 *    ahead exactly as it did before this existed, and the log says so.
 *
 * ── HOW ──
 *  macOS   `caffeinate -i -w <daemon pid>`: the system's own tool. `-w` ends
 *          it if the daemon dies, so a crash can't leave the Mac awake.
 *  Windows a hidden PowerShell that calls SetThreadExecutionState
 *          (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) — the call video players use —
 *          and exits when the daemon's process is gone. Started with no window
 *          at all (windowsHide) and with none of the flags antivirus tools
 *          read as hiding something (-ExecutionPolicy Bypass, -WindowStyle
 *          Hidden): neither is needed, the call works under every execution
 *          policy (tested Restricted, AllSigned, RemoteSigned, 2026-12-16). Windows drops the
 *          request the moment that process exits, so it can't outlive a crash.
 *  Linux   `systemd-inhibit` when present; otherwise nothing.
 *
 * One helper process however many runs are going: counted, started by the
 * first run and stopped when the last one ends. Turn it off with
 * AMBIT_KEEP_AWAKE=0.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/** The longest one run may keep the computer awake: 6 hours (Jordan, 2026-12-16). */
export const KEEP_AWAKE_MAX_MS = 6 * 3_600_000;

type Spawn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;
interface Log { info(o: Record<string, unknown>, m: string): void; warn(o: Record<string, unknown>, m: string): void }

/** The command that holds sleep off on this platform, or null for none. */
export function keepAwakeCommand(platform: NodeJS.Platform, pid: number): { cmd: string; args: string[] } | null {
  if (platform === 'darwin') return { cmd: 'caffeinate', args: ['-i', '-w', String(pid)] };
  if (platform === 'win32') {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -Namespace Ambit -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
      // ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001)
      '[void][Ambit.Power]::SetThreadExecutionState([uint32]2147483649)',
      `while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 20 }`,
    ].join('; ');
    return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script] };
  }
  if (platform === 'linux') {
    return { cmd: 'systemd-inhibit', args: ['--what=idle:sleep', '--who=Ambit Agent', '--why=An agent is running', '--mode=block', 'tail', `--pid=${pid}`, '-f', '/dev/null'] };
  }
  return null;
}

export interface KeepAwake {
  /** Call when a run starts. Returns the matching release; calling it twice is harmless. */
  hold(runId: string): () => void;
  /** Runs currently holding it (for tests and logs). */
  readonly holders: number;
}

export function createKeepAwake(
  log: Log,
  deps: {
    spawn?: Spawn;
    platform?: NodeJS.Platform;
    pid?: number;
    env?: NodeJS.ProcessEnv;
    maxMs?: number;
    setTimer?: (fn: () => void, ms: number) => { unref?: () => unknown };
    clearTimer?: (t: unknown) => void;
  } = {},
): KeepAwake {
  const spawn = deps.spawn ?? (nodeSpawn as Spawn);
  const platform = deps.platform ?? process.platform;
  const pid = deps.pid ?? process.pid;
  const env = deps.env ?? process.env;
  const maxMs = deps.maxMs ?? KEEP_AWAKE_MAX_MS;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  let child: ChildProcess | null = null;
  let holders = 0;

  const start = () => {
    if (env.AMBIT_KEEP_AWAKE === '0') return;
    const c = keepAwakeCommand(platform, pid);
    if (!c) return;
    try {
      const p = spawn(c.cmd, c.args, { stdio: 'ignore', windowsHide: true, detached: false });
      p.on('error', (err) => {
        log.warn({ err: err.message, cmd: c.cmd }, 'keep-awake: could not start; the run goes ahead without it');
        if (child === p) child = null;
      });
      p.on('exit', () => { if (child === p) child = null; });
      child = p;
      log.info({ cmd: c.cmd, helperPid: p.pid }, 'keep-awake: holding sleep off while a run is going');
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'keep-awake: could not start; the run goes ahead without it');
    }
  };

  const stop = () => {
    const p = child;
    child = null;
    if (!p) return;
    try { p.kill(); } catch { /* already gone */ }
    log.info({}, 'keep-awake: released, the computer may sleep again');
  };

  return {
    hold(runId: string) {
      holders += 1;
      if (holders === 1) start();
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimer(cap);
        holders = Math.max(0, holders - 1);
        if (holders === 0) stop();
      };
      // The hard limit. unref so the timer never keeps the daemon alive.
      const cap = setTimer(() => {
        if (released) return;
        log.warn({ runId, hours: maxMs / 3_600_000 }, 'keep-awake: run passed the limit, letting the computer sleep again');
        release();
      }, maxMs);
      cap.unref?.();
      return release;
    },
    get holders() { return holders; },
  };
}
