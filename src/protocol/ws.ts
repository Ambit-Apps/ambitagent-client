/**
 * WebSocket protocol — VENDORED COPY of
 * `ambitagent-admin/packages/shared-protocol/src/ws.ts`.
 *
 * Kept in sync by hand while the protocol churns. Before Phase 1 we
 * either extract shared-protocol to its own git repo (submodule here)
 * or publish it as a private npm package. Whichever we pick, delete
 * this file at that point.
 *
 * If you change one side without the other, the runtime accepts the
 * old shape but the admin will discard messages as unparseable.
 */


// Runtime → Admin messages
export type RuntimeToAdmin =
  | HelloMessage
  | HeartbeatMessage
  | RunEventMessage
  | UpdateStatusMessage;

export interface HelloMessage {
  type: 'hello';
  runtimeId: string;
  version: string;
  os: string;
  arch: string;
  chromeVersion?: string;
  /**
   * When this daemon process started (ISO). With lastStop, it answers "why
   * was this computer offline" without asking the customer for a log file
   * (2026-12-14: two Orion laptops sat offline with the operator at them).
   * All four fields are optional: older clients never send them.
   */
  startedAt?: string;
  /**
   * What started it. 'task' = Windows started it (sign-in, unlock, wake
   * or the five-minute check); 'restart' = the wrapper restarted it after
   * it exited; 'start-link' = someone clicked Start Ambit in the portal;
   * 'launchd' on a Mac; 'unknown' when not launched by an installer.
   */
  startedBy?: string;
  /** How the previous run of the daemon on this computer ended; null when there is no record. */
  lastStop?: LastStop | null;
  /** The Start Ambit link (ambit-agent://start) is installed on this computer. */
  startLink?: boolean;
}

/**
 * How the daemon's previous run ended.
 *   shutdown — it was told to stop (a signal) and stopped cleanly
 *   update   — it stopped for a self-update
 *   crash    — it hit a fatal error and recorded it
 *   exited   — the wrapper saw it exit, with no reason recorded
 *   unclean  — nothing recorded at all: killed, power off, sleep, sign-out.
 *              `at` is then the last moment it was known to be alive.
 */
export interface LastStop {
  how: 'shutdown' | 'update' | 'crash' | 'exited' | 'unclean';
  at: string | null;
  /** How long that run had been up, in seconds. */
  ranSeconds?: number | null;
  exitCode?: number | null;
  /** Signal name or a short error message. Never config or credentials. */
  detail?: string | null;
}

export interface HeartbeatMessage {
  type: 'heartbeat';
  runtimeId: string;
  ts: number;
  activeRuns: number;
  cpuPercent?: number;
  ramMb?: number;
}

export interface RunEventMessage {
  type: 'run_event';
  runId: string;
  kind: RunEventKind;
  ts: number;
  payload: unknown;
}

export type RunEventKind =
  | 'started'
  /**
   * A line on the CUSTOMER'S timeline — the portal's default view of a
   * run. Few per run, in the customer's language, never mechanics: the
   * line is a GOAL, and the per-item receipts hang off it collapsed.
   * Payload: {
   *   message,
   *   phase?: 'access'|'work'|'waiting'|'outcome',
   *   level: 'ok'|'warn'|'stopped',
   *   detail?: string[],   // collapsed rows, one per item
   *   summary?: string,    // disclosure label, e.g. "38 writes"
   *   callout?: string[],  // never collapsed — what they must act on
   *   artifact?: string,
   * }. Vendored copy — keep in sync with
   * ambitagent-admin/packages/shared-protocol/src/ws.ts.
   */
  | 'milestone'
  | 'progress'
  | 'screenshot' // legacy — prefer `artifact` for new work
  | 'log'
  | 'artifact'   // generic file the script produced (CSV, PNG, PDF, JSON…)
  | 'error'
  | 'completed';

/**
 * Payload for `run_event` with kind='artifact'. The runtime base64-
 * encodes the bytes (our WS carries text only) and the admin writes
 * them straight into `task_run_artifacts`. Keeping the type here so
 * the wire contract == the compile-time contract on both sides.
 */
export interface ArtifactPayload {
  name: string;
  mime_type: string;
  size_bytes: number;
  contents_b64: string;
  /** Optional label — used for screenshots to indicate the moment captured. */
  label?: string;
  /**
   * result     — the run's product (ctx.uploadFile). Kept.
   * diagnostic — exhaust (ctx.uploadScreenshot). Bytes reclaimed by the
   *              admin once the run has succeeded.
   */
  artifact_kind?: 'result' | 'diagnostic';
}

// Admin → Runtime messages
export type AdminToRuntime =
  | RunTaskMessage
  | CancelMessage
  | UpdateNowMessage
  | UpdateClientMessage;

/**
 * Browser configuration for a `runtime_type: browser` task. Sourced from
 * the agent's `ambit.json` `browser` field. When absent, the runtime falls
 * back to env-var behavior (backward compat with agents uploaded before
 * this field existed).
 *
 * `attached_chrome` — the runtime attaches to a customer-managed Chrome
 *   over CDP. Required for sites with bot detection, 2FA, mandatory
 *   browser extensions (Vendoo), and Google OAuth flows.
 * `chromium` — Playwright's bundled Chromium in a fresh temp profile.
 *   Legacy default; keep only for unattended scraping / internal tools
 *   with no bot detection surface.
 *
 * MUST stay in sync with the admin's `packages/shared-protocol/src/ws.ts`.
 */
export interface BrowserSpec {
  model: 'attached_chrome' | 'chromium';
  required_extensions?: string[];
  required_logins?: string[];
  /**
   * Whether this agent may upload screenshots at all. Defaults to true;
   * only an explicit false disables them.
   *
   * Enforced in the runtime (see createRuntimeCtx), so the bytes never
   * leave the customer's machine. The ECW agent already avoids PHI in
   * images by convention — one capture, deliberately pre-patient — and
   * this turns that convention into something the next author cannot
   * accidentally undo.
   */
  allow_screenshots?: boolean;
}

export interface RunTaskMessage {
  type: 'run_task';
  runId: string;
  taskDefinitionId: string;
  /**
   * The task definition's full file bundle — one entry per file with a
   * bundle-relative path (e.g. "src/main.ts", "_lib/lib-common/src/csv.ts").
   * The runtime reassembles these into a working module graph and
   * executes "src/main.ts" as the entry point.
   */
  files: RunTaskFile[];
  inputs: unknown;
  /**
   * Decrypted credential bundles the script can read via
   * `ctx.credentials(slug)`. Keyed by slug. The admin decrypts server-
   * side (it holds the key) and sends plaintext over TLS WSS — the
   * runtime never touches the credential vault directly.
   */
  credentials?: Record<string, Record<string, string>>;
  /** @deprecated use `credentials` — kept temporarily for compat. */
  credentialBundleId?: string;
  /**
   * Browser mode + requirements for browser-type tasks. Optional so
   * pre-Phase-1 agents (no `browser` field in their manifest) still work
   * — the runtime falls back to its env-var-driven behavior in that case.
   */
  browser?: BrowserSpec;
  /**
   * Whether this agent wants a browser — the manifest's own `runtime_type`,
   * passed through by the admin rather than inferred here.
   *
   * OPTIONAL, and `bundleUsesPlaywright` keeps its fallback for when it is
   * absent: during a rollout this runtime can be NEWER than the admin it is
   * talking to, and an old admin does not send this field. Absent means
   * "decide for yourself", never "api".
   */
  runtime_type?: 'api' | 'browser';
}

export interface RunTaskFile {
  path: string;
  contents: string;
}

export interface CancelMessage {
  type: 'cancel';
  runId: string;
}

export interface UpdateNowMessage {
  type: 'update_now';
  releaseId: string;
}

/**
 * Admin → runtime: "update yourself to this release". Sent ONLY when a
 * person clicks Update in the portal (POST /rest/runtimes/:id/update) —
 * never on a schedule, never automatically.
 *
 * The runtime fetches the release bundle for its own platform from
 * GET /rest/client-releases/runtime-bundle (authenticated with its
 * enrollment token), unpacks it and launches the platform installer so
 * that it outlives the daemon it replaces. It answers with
 * `update_status`.
 *
 * Runtimes built before this message existed do not recognise it and
 * drop it as unparseable; the portal therefore offers the button only to
 * builds new enough to act on it.
 */
export interface UpdateClientMessage {
  type: 'update_client';
  /** ClientRelease.id, as a string like every other id on this wire. */
  releaseId: string;
  /** ClientRelease.version, e.g. "20261206-101500-abc1234". */
  version: string;
}

/**
 * Runtime → admin: how an `update_client` went, in a plain sentence a
 * customer can read on the portal.
 *
 *   started — the installer is launched; this daemon is about to be
 *             replaced. The new build reports itself via `hello.version`.
 *   failed  — something went wrong before the installer took over
 *             (download, unpack, launch, the Windows prompt declined).
 *             The daemon keeps running on its current version.
 *   refused — the runtime would not start (a run is in progress, an
 *             update is already under way, unsupported install).
 */
export interface UpdateStatusMessage {
  type: 'update_status';
  releaseId: string;
  version: string;
  state: 'started' | 'failed' | 'refused';
  message: string;
}
