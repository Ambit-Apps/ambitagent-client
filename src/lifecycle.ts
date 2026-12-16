/**
 * Why did this computer go offline? (2026-12-14)
 *
 * Two Orion laptops sat offline while the operator was sitting at them,
 * and the only way to learn why was to ask the customer for the last
 * lines of a log file at night. So the daemon keeps a small record of its
 * own life and reports how the PREVIOUS run ended in its next `hello`:
 *
 *   agent-alive.json  written at start and refreshed every minute while
 *                     running: { pid, startedAt, aliveAt }
 *   agent-stop.json   written by the daemon when it stops on purpose or
 *                     hits a fatal error: { how, at, detail? }
 *   agent-exit.json   written by the Windows wrapper after node exits:
 *                     { exitCode, at }
 *
 * At the next start the three are read, turned into one `LastStop`, and
 * cleared. "alive but no stop and no exit" means the process was killed
 * without a word (power off, sleep, sign-out, Task Scheduler stop) — the
 * case that was invisible before — and `aliveAt` says to within a minute
 * when that happened.
 *
 * Nothing here may stop the daemon from starting: every read and write
 * swallows its own errors.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import type { LastStop } from './protocol/ws.js';

export const ALIVE_FILE = 'agent-alive.json';
export const STOP_FILE = 'agent-stop.json';
export const EXIT_FILE = 'agent-exit.json';
/** How often agent-alive.json is refreshed. */
export const ALIVE_EVERY_MS = 60_000;

interface Alive { pid?: number; startedAt?: string; aliveAt?: string }
interface Stop { how?: string; at?: string; detail?: string }
interface Exit { exitCode?: number; at?: string }

/**
 * Where the record lives. The Windows wrapper passes AMBIT_STATE_DIR (a
 * folder under the logs directory, which the installer already lets the
 * run-as user write); otherwise ~/.ambit/state.
 *
 * No Windows default to that folder on purpose (2026-12-15): a dev client
 * (`npm run dev`) on a machine that also has the installed agent wrote
 * its alive record into the INSTALLED agent's folder every minute, and
 * the installed agent then reported a 26-hour run that never happened.
 * Only the wrapper says which folder is the installed agent's.
 */
export function stateDir(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
  if (env['AMBIT_STATE_DIR']) return env['AMBIT_STATE_DIR'];
  return join(homedir(), '.ambit', 'state');
}

const ms = (iso?: string): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

const ranSeconds = (startedAt?: string, endedAt?: string | null): number | null => {
  const a = ms(startedAt), b = ms(endedAt ?? undefined);
  return a != null && b != null && b >= a ? Math.round((b - a) / 1000) : null;
};

/**
 * One answer from the three records. Pure. A stop or exit record older
 * than the alive record's start belongs to an EARLIER run and is ignored,
 * so a stale file can never explain the wrong stop.
 */
export function classifyLastStop(alive: Alive | null, stop: Stop | null, exit: Exit | null): LastStop | null {
  const started = ms(alive?.startedAt);
  const fresh = <T extends { at?: string }>(r: T | null): T | null =>
    r && (started == null || (ms(r.at) ?? 0) >= started) ? r : null;
  const s = fresh(stop);
  const e = fresh(exit);
  const exitCode = typeof e?.exitCode === 'number' ? e.exitCode : null;

  if (s && (s.how === 'shutdown' || s.how === 'update' || s.how === 'crash')) {
    const at = s.at ?? e?.at ?? null;
    return { how: s.how, at, ranSeconds: ranSeconds(alive?.startedAt, at), exitCode, detail: s.detail ?? null };
  }
  if (e) {
    return { how: 'exited', at: e.at ?? null, ranSeconds: ranSeconds(alive?.startedAt, e.at), exitCode, detail: null };
  }
  if (alive) {
    const at = alive.aliveAt ?? alive.startedAt ?? null;
    return { how: 'unclean', at, ranSeconds: ranSeconds(alive.startedAt, at), exitCode: null, detail: null };
  }
  return null;
}

function readJson<T>(path: string): T | null {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown): void {
  try {
    writeFileSync(path, JSON.stringify(value));
  } catch {
    /* never fatal */
  }
}

export interface Lifecycle {
  startedAt: string;
  startedBy: string;
  lastStop: LastStop | null;
  /** Record a deliberate stop or a fatal error before exiting. */
  recordStop(how: 'shutdown' | 'update' | 'crash', detail?: string): void;
  /** Stop refreshing agent-alive.json (tests, shutdown). */
  close(): void;
}

/**
 * Read how the last run ended, clear the old records, and start this
 * run's alive record. Call once, early in main().
 */
export function startLifecycle(dir: string = stateDir(), now: () => Date = () => new Date()): Lifecycle {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* never fatal */
  }
  const p = (f: string) => join(dir, f);
  const lastStop = classifyLastStop(readJson<Alive>(p(ALIVE_FILE)), readJson<Stop>(p(STOP_FILE)), readJson<Exit>(p(EXIT_FILE)));
  for (const f of [STOP_FILE, EXIT_FILE]) {
    try {
      rmSync(p(f), { force: true });
    } catch {
      /* never fatal */
    }
  }

  const startedAt = now().toISOString();
  const alive = () => writeJson(p(ALIVE_FILE), { pid: process.pid, startedAt, aliveAt: now().toISOString() });
  alive();
  const timer = setInterval(alive, ALIVE_EVERY_MS);
  timer.unref();

  return {
    startedAt,
    startedBy: process.env['AMBIT_STARTED_BY'] || (process.platform === 'darwin' ? 'launchd' : 'unknown'),
    lastStop,
    recordStop(how, detail) {
      writeJson(p(STOP_FILE), { how, at: now().toISOString(), ...(detail ? { detail: detail.slice(0, 200) } : {}) });
    },
    close() {
      clearInterval(timer);
    },
  };
}

/** The Start Ambit link is installed (Windows; install.ps1 writes this file with the registry key). */
export function hasStartLink(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
  if (platform !== 'win32') return false;
  return existsSync(win32.join(env['ProgramFiles'] || 'C:\\Program Files', 'Ambit Agent', 'start-agent.ps1'));
}
