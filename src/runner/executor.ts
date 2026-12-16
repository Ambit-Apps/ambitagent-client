import { register } from 'tsx/esm/api';
import { mkdtemp, mkdir, writeFile, symlink, rm, readdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Page } from 'playwright';

import type {
  RunTaskMessage,
  RunEventMessage,
} from '../protocol/ws.js';
import type { Logger } from '../log.js';
import { launchBrowser } from './browser.js';
import { buildAdminCapabilities } from './capabilities.js';
import { createKeepAwake } from './keep-awake.js';

/**
 * Real executor — mirrors `apps/api/src/worker.ts` on the admin side,
 * with Playwright injected for browser-type runs.
 *
 * The pipeline per run_task:
 *   1. Reassemble the file bundle into a temp dir (fresh per run so
 *      concurrent runs don't collide).
 *   2. Drop a `type: module` package.json at the root — without it,
 *      newer Node (22.12+) treats main.ts as CJS via tsx's loader and
 *      throws ERR_REQUIRE_CYCLE_MODULE on ESM imports. Same fix we
 *      landed on the API worker side.
 *   3. For each bundled @ambit/* library under `_lib/`, generate a
 *      minimal package.json and symlink it into node_modules/@ambit/
 *      so imports resolve.
 *   4. Launch Playwright (browser-type only). tsx register() hooks
 *      the .ts loader before we dynamic-import main.ts.
 *   5. Build a `ctx` mirroring dev-runner's local ctx but with sinks
 *      wired to WebSocket events instead of console.log.
 *   6. Await mod.run(inputs, ctx). Emit `completed` with outputs on
 *      success, `error` on throw. Always clean up in `finally`.
 */

// tsx must be registered before any dynamic .ts import.
register();

export interface Executor {
  runTask(
    msg: RunTaskMessage,
    emit: (event: RunEventMessage) => void,
    signal?: AbortSignal,
  ): Promise<void>;
}

/**
 * Thrown when a run is cancelled by admin via the WS `cancel` message.
 * The executor's catch block recognizes this and emits a `log` event
 * (not `error`) so admin's `statusFromKind('error')` doesn't try to
 * flip the run from cancelled → failed. Belt-and-suspenders: admin
 * also drops events for terminal runs, but keeping the local emission
 * quiet means fewer stray events in the first place.
 */
export class CancelledError extends Error {
  constructor(message = 'cancelled') {
    super(message);
    this.name = 'CancelledError';
  }
}

import type { ChromeManager } from '../chrome/manager.js';

export interface ExecutorConfig {
  /** Base URL of the admin API — used for the ctx.ai.complete proxy. */
  adminUrl: string;
  /** Sent as `Authorization: Bearer <token>` on proxy calls. */
  enrollmentToken: string;
  /**
   * Daemon-managed Chrome. When the running agent's manifest declares
   * `browser.model: "attached_chrome"`, the executor awaits this manager
   * for a live CDP URL rather than requiring the operator to set
   * AMBIT_ATTACH_CDP by hand. The env var still wins if it's set
   * (dev override).
   */
  chrome: ChromeManager;
}

const nowTs = () => Date.now();

export function createRealExecutor(log: Logger, config: ExecutorConfig): Executor {
  // One for the daemon: held by every run, released when the last ends.
  const keepAwake = createKeepAwake(log);
  return {
    async runTask(msg, emit, signal) {
      log.info(
        { runId: msg.runId, taskDefinitionId: msg.taskDefinitionId, fileCount: msg.files.length },
        'executor: picked up run',
      );

      // If cancel arrived before we even started, bail immediately.
      if (signal?.aborted) {
        throw signal.reason ?? new CancelledError('cancelled before start');
      }

      emit({
        type: 'run_event',
        runId: msg.runId,
        kind: 'started',
        ts: nowTs(),
        payload: { message: 'runtime picked up run' },
      });

      // Figure out shape upfront — a bundle without src/main.ts can't
      // be executed. Fail fast so we don't spin up a browser for
      // nothing.
      const hasMain = msg.files.some((f) => f.path === 'src/main.ts');
      if (!hasMain) {
        emit({
          type: 'run_event',
          runId: msg.runId,
          kind: 'error',
          ts: nowTs(),
          payload: { message: 'bundle is missing src/main.ts' },
        });
        return;
      }

      const tmpRoot = await mkdtemp(join(tmpdir(), `ambit-run-${msg.runId}-`));
      let browser: Awaited<ReturnType<typeof launchBrowser>> | null = null;
      const isBrowserType = await bundleUsesPlaywright(msg);

      // Shared with ctx so the runtime can tell whether the agent said how
      // the run ended. Every run owes the customer exactly one outcome
      // line; if the agent writes its own we leave it alone, and if it
      // doesn't we add a generic one rather than let a run finish saying
      // nothing. Declared out here because the failure and cancel paths
      // below need it just as much as the success path does.
      const runState = { sawOutcome: false };

      // The computer must not fall asleep mid-run (keep-awake.ts). Held
      // through a review too; the admin times a review out at 3 hours.
      const releaseAwake = keepAwake.hold(msg.runId);

      try {
        // 1) Write every file.
        for (const f of msg.files) {
          const dst = join(tmpRoot, f.path);
          await mkdir(dirname(dst), { recursive: true });
          await writeFile(dst, f.contents);
        }

        // 2) Bundle-root ESM marker.
        await writeFile(
          join(tmpRoot, 'package.json'),
          JSON.stringify({ name: `ambit-run-${msg.runId}`, version: '0.0.0', type: 'module' }, null, 2),
        );

        // 3) Symlink bundled @ambit/* libs into node_modules.
        const libRoot = join(tmpRoot, '_lib');
        const libs = await tryReadSubdirs(libRoot);
        if (libs.length > 0) {
          const nodeModulesAmbit = join(tmpRoot, 'node_modules', '@ambit');
          await mkdir(nodeModulesAmbit, { recursive: true });
          for (const pkg of libs) {
            const pkgDir = join(libRoot, pkg);
            await writeFile(
              join(pkgDir, 'package.json'),
              JSON.stringify(
                {
                  name: `@ambit/${pkg}`,
                  version: '0.0.0',
                  type: 'module',
                  main: './src/index.ts',
                  types: './src/index.ts',
                  exports: {
                    '.': { types: './src/index.ts', default: './src/index.ts' },
                  },
                },
                null,
                2,
              ),
            );
            // 'junction' on Windows: a real symlink ('dir') needs
            // SeCreateSymbolicLinkPrivilege (admin / Developer Mode) and
            // fails with EPERM on a normal customer install. NTFS junctions
            // need no privilege and resolve identically for a local dir.
            // POSIX ignores the distinction, so keep 'dir' there.
            await symlink(pkgDir, join(nodeModulesAmbit, pkg), process.platform === 'win32' ? 'junction' : 'dir');
          }
        }

        // 4) Browser? Launch it before importing the script — browser
        // scripts expect `ctx.page` to exist the moment they run.
        //
        // Default is head-full: customers on RDP-into-a-Ubuntu-VM or
        // laptop installs value seeing the browser do its thing —
        // it's the visible proof-of-work. Set HEADLESS=true on truly
        // headless server installs (no X server / no framebuffer).
        if (isBrowserType) {
          const headless = process.env.HEADLESS === 'true';
          // Persistent-profile opt-in: a bundle marks itself with the
          // `@ambit:persistent-profile` comment (e.g. vendoo-lister, so a
          // customer's Vendoo login survives across runs). Keyed per
          // runtime install — one customer per machine, so a single named
          // dir under ~/.ambit/profiles is already per-customer isolated.
          const persistentProfileDir = bundleWantsPersistentProfile(msg)
            ? join(homedir(), '.ambit', 'profiles', profileNameFor(msg))
            : undefined;
          if (persistentProfileDir) {
            await mkdir(persistentProfileDir, { recursive: true });
            log.info({ runId: msg.runId, persistentProfileDir }, 'launching with persistent profile');
          }
          // Manifest wins: msg.browser.model (from ambit.json → task_definitions
          // → run_task) is authoritative. Absence means "no declaration" —
          // launchBrowser falls back to env-var behavior for pre-Phase-1
          // agents (AMBIT_ATTACH_CDP → attach, else Chromium).
          const model = msg.browser?.model;
          if (model) {
            log.info({ runId: msg.runId, browserModel: model }, 'manifest-declared browser model');
          }

          // If the manifest says attach and the operator hasn't set
          // AMBIT_ATTACH_CDP, wait for the daemon-managed Chrome to be
          // ready and pass its URL down. The env var still wins if set
          // (dev override / customer-managed debug Chrome).
          let attachCdpUrl: string | undefined;
          if (model === 'attached_chrome' && !process.env.AMBIT_ATTACH_CDP) {
            log.info({ runId: msg.runId }, 'awaiting managed Chrome for attach-mode agent');
            try {
              attachCdpUrl = await config.chrome.whenReady();
            } catch (err) {
              throw new Error(
                `Agent requires attached_chrome but the daemon-managed Chrome is not available: ` +
                  `${(err as Error).message}. Install Google Chrome or set AMBIT_ATTACH_CDP to ` +
                  `point at an already-running debug Chrome.`,
              );
            }
          }

          browser = await launchBrowser({
            headless,
            persistentProfileDir,
            model,
            attachCdpUrl,
            // Used only to match an already-open tab by hostname, so a run
            // lands on the signed-in tab instead of a new blank one beside it.
            inputs: (msg.inputs ?? {}) as Record<string, unknown>,
            onTabChosen: (reused, reason) =>
              log.info(
                { runId: msg.runId, reusedExistingTab: reused, reason },
                reused ? 'reusing the already-open tab' : 'opened a new tab',
              ),
            onPageRecreated: () =>
              log.info({ runId: msg.runId }, 'agent tab was closed — opened a replacement tab'),
            signal,
          });

          // Say which ceiling is in force. A "Timeout 60000ms exceeded" in a
          // customer's log is far more actionable when the line above it
          // names the knob that moves it.
          log.info(
            { runId: msg.runId, defaultTimeoutMs: browser.defaultTimeoutMs, env: 'AMBIT_PAGE_TIMEOUT_MS' },
            'default page timeout applied for this run',
          );

          // Cancel → close the browser now. Any in-flight Playwright op
          // (goto, click, waitFor…) rejects with "Target has been closed",
          // which the script's own try/catch surfaces up to our catch
          // below. Fail-the-run semantics: no graceful teardown attempt.
          if (signal && browser) {
            const b = browser;
            const onAbort = () => {
              log.info({ runId: msg.runId }, 'cancel: closing browser handle');
              b.close().catch(() => { /* already closing */ });
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }
        }

        // 5) Dynamic-import the entry.
        const mainPath = join(tmpRoot, 'src', 'main.ts');
        const mainUrl = pathToFileURL(mainPath).href;
        const mod = (await import(mainUrl)) as { run?: unknown };
        if (typeof mod.run !== 'function') {
          throw new Error('main.ts does not export a run() function');
        }

        // 6) Build ctx + execute.
        // Awaited now: the ctx asks the admin which of the proxied
        // capabilities it serves before handing itself to the script. See
        // createRuntimeCtx and capabilities.ts for why that question cannot
        // be deferred to first use.
        const ctx = await createRuntimeCtx({
          runState,
          runId: msg.runId,
          inputs: msg.inputs,
          credentials: msg.credentials ?? {},
          page: browser?.page,
          emit,
          log,
          config,
          signal,
          // Only an explicit false disables capture — agents uploaded
          // before the flag existed keep their screenshots.
          allowScreenshots: msg.browser?.allow_screenshots !== false,
        });

        // Promise.race the script against the abort signal. The script
        // won't necessarily notice cancel on its own — it may be stuck
        // in `ctx.products.lookupByImage` (Claude Vision, 30-90s), a
        // Playwright `page.waitForTimeout`, or its own retry loop that
        // swallows "Target closed". The race guarantees we return from
        // runTask within milliseconds of cancel regardless of what the
        // script is doing. The orphaned script promise keeps running
        // in the background — that's fine: its browser is already
        // closed, and its ctx.log calls hit admin's terminal-run guard
        // and get dropped.
        const runScript = (mod.run as (i: unknown, c: unknown) => Promise<unknown>)(
          msg.inputs ?? {},
          ctx,
        );
        const abortRejection = new Promise<never>((_, reject) => {
          if (!signal) return; // never resolves — race collapses to script
          if (signal.aborted) {
            reject(signal.reason ?? new CancelledError('cancelled during run'));
            return;
          }
          signal.addEventListener(
            'abort',
            () => reject(signal.reason ?? new CancelledError('cancelled during run')),
            { once: true },
          );
        });
        const result = await Promise.race([runScript, abortRejection]);
        // Attach a swallow handler to the orphaned script — Node yells about
        // unhandled rejections if the script eventually rejects after we've
        // already returned via the race.
        runScript.catch(() => { /* orphaned, handled via race */ });

        // C is guaranteed, not requested. An agent that never adopted
        // milestones still owes the customer a line saying where the run
        // landed, and Timeline is the default view - so a run that says
        // nothing reads as a run that did nothing.
        if (!runState.sawOutcome) {
          emit({
            type: 'run_event',
            runId: msg.runId,
            kind: 'milestone',
            ts: nowTs(),
            payload: { message: 'Finished', phase: 'outcome', level: 'ok' },
          });
        }

        emit({
          type: 'run_event',
          runId: msg.runId,
          kind: 'completed',
          ts: nowTs(),
          payload: { message: 'run completed', outputs: result },
        });
      } catch (err) {
        const e = err as Error;
        // Cancel path: admin already flipped the run to `cancelled` (or
        // `failed` on approval-scope='run' cancel). Emit a `log` — NOT
        // an `error` — so admin's statusFromKind doesn't try to write
        // failed over cancelled. Admin's terminal-run short-circuit
        // (Fix B) will drop this event anyway; the log kind is
        // belt-and-suspenders for the tiny window before it lands.
        const wasCancelled =
          e instanceof CancelledError || signal?.aborted === true;
        if (wasCancelled) {
          log.info({ runId: msg.runId }, 'run cancelled — teardown complete');
          if (!runState.sawOutcome) {
            emit({
              type: 'run_event',
              runId: msg.runId,
              kind: 'milestone',
              ts: nowTs(),
              payload: {
                message: 'Stopped — this run was cancelled',
                phase: 'outcome',
                level: 'stopped',
              },
            });
          }
          emit({
            type: 'run_event',
            runId: msg.runId,
            kind: 'log',
            ts: nowTs(),
            payload: { message: 'run cancelled by admin' },
          });
        } else {
          log.error({ runId: msg.runId, err: e.message, stack: e.stack }, 'run failed');
          // 'stopped', never 'warn': the run did not finish, so whatever
          // it was meant to do is still outstanding.
          if (!runState.sawOutcome) {
            emit({
              type: 'run_event',
              runId: msg.runId,
              kind: 'milestone',
              ts: nowTs(),
              payload: {
                message: "Stopped — this run didn't finish",
                phase: 'outcome',
                level: 'stopped',
                callout: [e.message],
              },
            });
          }
          emit({
            type: 'run_event',
            runId: msg.runId,
            kind: 'error',
            ts: nowTs(),
            payload: { message: e.message, stack: e.stack },
          });
        }
      } finally {
        releaseAwake();
        // Cancelled runs ALWAYS close the browser (regardless of
        // AMBIT_CLOSE_AFTER_RUN) — the abort listener above already
        // fired it, but calling close() twice is harmless and covers
        // the pre-launch cancel path.
        //
        // For non-cancelled runs the browser STAYS OPEN by default —
        // the customer should land on their Vendoo inventory with the
        // new items, not watch the window vanish. AMBIT_CLOSE_AFTER_RUN=1
        // restores the old close-on-finish behavior for headless/CI use.
        const closeBrowser =
          signal?.aborted === true || process.env.AMBIT_CLOSE_AFTER_RUN === '1';
        if (browser && closeBrowser) {
          try { await browser.close(); } catch { /* ignore */ }
        }
        try {
          await rm(tmpRoot, { recursive: true, force: true });
        } catch {
          // Cleanup failure is not worth failing the run over.
        }
      }
    },
  };
}

/**
 * `ctx` handed to the script. Same shape as dev-runner's local ctx
 * — the whole point of the parity is that the same code works on
 * either side.
 */
async function createRuntimeCtx({
  runState,
  runId,
  inputs,
  credentials,
  page,
  emit: rawEmit,
  log,
  config,
  signal,
  allowScreenshots,
}: {
  runState: { sawOutcome: boolean };
  runId: string;
  inputs: unknown;
  credentials: Record<string, Record<string, string>>;
  page: Page | undefined;
  emit: (event: RunEventMessage) => void;
  log: Logger;
  config: ExecutorConfig;
  signal?: AbortSignal;
  /**
   * False only when the agent's manifest says `browser.allow_screenshots:
   * false`. Enforced HERE rather than trusted to the script, so a
   * clinical agent physically cannot ship an image off the customer's
   * machine even if someone later adds a capture call.
   */
  allowScreenshots: boolean;
}) {
  // Post-cancel: silently drop event emissions. The executor has
  // already returned via Promise.race, so admin's terminal-run guard
  // would drop these anyway. Neutering here skips the message-building
  // and WS-send cost, so an orphaned script stuck in a tight retry
  // loop (see run 169's 4000/sec ctx.log burst) becomes cheap — no
  // network, no memory pressure, just try/catch overhead.
  const emit: (event: RunEventMessage) => void = signal
    ? (event) => {
        if (signal.aborted) return;
        rawEmit(event);
      }
    : rawEmit;
  const uploadArtifact = (
    buf: Uint8Array,
    name: string,
    mimeType: string,
    label: string | undefined,
    artifactKind: 'result' | 'diagnostic',
  ) => {
    const b64 = Buffer.from(buf).toString('base64');
    emit({
      type: 'run_event',
      runId,
      kind: 'artifact',
      ts: nowTs(),
      payload: {
        name,
        mime_type: mimeType,
        size_bytes: buf.byteLength,
        contents_b64: b64,
        label,
        // What the admin uses to decide whether these bytes may ever be
        // reclaimed. A result is the run's product and is kept; a
        // diagnostic is exhaust and is dropped once the run succeeds.
        artifact_kind: artifactKind,
      },
    });
    // The URL is minted server-side after insert; the runtime doesn't
    // know the artifact id. We return an opaque marker so the script
    // has *something* to log or return. The customer's run-detail page
    // is where the real download link appears.
    return `artifact:${name}`;
  };

  // ── CAPABILITIES THE ADMIN IMPLEMENTS ──
  // ctx.data, ctx.sheets, ctx.docs and ctx.drive, proxied for the same
  // reason ctx.ai.complete is: the credential is the platform's and stays on
  // the admin. Asked for ONCE here, before the script runs, because an
  // absent capability must be an UNDEFINED member — every agent guards with
  // `ctx.data?.` and no agent can guard against a member that throws.
  //
  // Never fails a run. An admin that is older, unconfigured or simply not
  // answering yields no members and a line on the run's event stream saying
  // which and why.
  const adminCapabilities = await buildAdminCapabilities({
    config,
    runId,
    emit,
    log,
    signal,
  });

  return {
    inputs: inputs ?? {},
    dryRun: false,

    // Spread FIRST so nothing below can shadow one by accident, and so an
    // absent capability stays absent rather than becoming an own-property
    // set to undefined — `'data' in ctx` should be false, not true-with-
    // undefined, for anyone who checks that way.
    ...adminCapabilities,

    credentials(id: string) {
      const bundle = credentials[id];
      if (!bundle) {
        emit({
          type: 'run_event',
          runId,
          kind: 'log',
          ts: nowTs(),
          payload: {
            message: `ctx.credentials("${id}"): not attached to this agent (returning empty bundle)`,
          },
        });
        return {};
      }
      return { ...bundle };
    },

    /**
     * The customer's timeline. Same event stream, kind='milestone', so the
     * portal can render these alone as the default view and leave
     * progress/log to the Log tab.
     *
     * The line itself is a GOAL. Everything per-item hangs off it:
     *   - `detail`  the receipts, collapsed behind `summary`. Every
     *               driver, every row. Built with `timelineRows()`.
     *   - `summary` the disclosure label — "38 writes".
     *   - `callout` the 1-2 lines that must NOT collapse, because the
     *               customer has to act on them.
     *   - `artifact` a screenshot uploaded this run, shown beside it.
     *
     * Forwarded verbatim: the runtime does not get to decide what is
     * worth showing a customer, only that the line arrives.
     */
    milestone(
      msg: string,
      opts?: {
        phase?: 'access' | 'work' | 'waiting' | 'outcome';
        level?: 'ok' | 'warn' | 'stopped';
        detail?: string[];
        summary?: string;
        callout?: string[];
        artifact?: string;
      },
    ) {
      const phase = opts?.phase ?? 'work';
      // Remember that the agent said how the run ended, so the runtime
      // does not add a generic outcome on top of a specific one.
      if (phase === 'outcome') runState.sawOutcome = true;
      emit({
        type: 'run_event',
        runId,
        kind: 'milestone',
        ts: nowTs(),
        payload: {
          message: msg,
          phase,
          level: opts?.level ?? 'ok',
          ...(opts?.detail?.length ? { detail: opts.detail } : {}),
          ...(opts?.summary ? { summary: opts.summary } : {}),
          ...(opts?.callout?.length ? { callout: opts.callout } : {}),
          ...(opts?.artifact ? { artifact: opts.artifact } : {}),
        },
      });
    },

    progress(msg: string) {
      emit({
        type: 'run_event',
        runId,
        kind: 'progress',
        ts: nowTs(),
        payload: { message: msg },
      });
    },

    log(msg: string, payload?: unknown) {
      const p =
        payload !== undefined && payload !== null && typeof payload === 'object'
          ? { message: msg, ...(payload as Record<string, unknown>) }
          : { message: msg, ...(payload !== undefined ? { value: payload } : {}) };
      emit({
        type: 'run_event',
        runId,
        kind: 'log',
        ts: nowTs(),
        payload: p,
      });
    },

    /**
     * Product-lookup proxy. Same auth + tenant-isolation model as
     * ai.complete — POST to the admin's `/rest/products/lookup-by-image`
     * with our enrollment token. The admin loads the input-file bytes
     * from the task_run and runs the eBay + Vision + Claude chain
     * server-side. Runtimes never hold eBay app credentials or AWS
     * keys — same principle as ai.complete.
     */
    products: {
      async lookupByImage(
        inputKey: string,
        options?: {
          minMatches?: number;
          maxMatches?: number;
          categoryHint?: string;
          /**
           * Identify from only SOME of the photos at `inputKey`, by 0-based
           * upload index, in the order given — index 0 becomes the lead
           * photo. Omit to use all of them.
           *
           * An input key used to mean an item. It stops meaning one when a
           * seller drops every photo of every item into a single input and
           * the agent works out the grouping itself, so the agent has to be
           * able to say which photos are which item.
           *
           * Forwarded verbatim like the rest of `options`; the admin does
           * the selecting, because it is the only side that holds the bytes.
           */
          photoIndexes?: number[];
        },
      ): Promise<unknown> {
        if (typeof inputKey !== 'string' || inputKey.length === 0) {
          throw new Error('ctx.products.lookupByImage: inputKey (string) is required');
        }
        const url = `${config.adminUrl.replace(/\/$/, '')}/rest/products/lookup-by-image`;
        let res: Response;
        try {
          res = await fetch(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${config.enrollmentToken}`,
            },
            body: JSON.stringify({
              runId,
              input_key: inputKey,
              options: options ?? {},
            }),
            signal,
          });
        } catch (err) {
          throw new Error(
            `ctx.products.lookupByImage: request to ${url} failed: ${(err as Error).message}`,
          );
        }
        if (!res.ok) {
          const bodyText = await res.text().catch(() => '');
          throw new Error(
            `ctx.products.lookupByImage: admin returned ${res.status}: ${bodyText || res.statusText}`,
          );
        }
        return await res.json();
      },
    },

    ai: {
      /**
       * Runtimes never hold AWS credentials. We POST to the admin's
       * `/rest/ai/proxy` endpoint (authed with our enrollment token)
       * and it forwards to Bedrock. The admin also accounts tokens
       * against the task_run and emits a `ctx.ai.complete` log event,
       * so nothing to do on this side beyond returning the text.
       */
      async complete(opts: {
        system?: string;
        messages: Array<{
          role: 'user' | 'assistant';
          /**
           * Plain text or an array of blocks for vision (image + text).
           * The proxy validates block shapes; the runtime just passes
           * through.
           */
          content:
            | string
            | Array<
                | { type: 'text'; text: string }
                | {
                    type: 'image';
                    source: {
                      type: 'base64';
                      media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
                      data: string;
                    };
                  }
                | {
                    type: 'image';
                    /**
                     * A photo already uploaded with this run, named rather
                     * than inlined. The admin holds the bytes — it stored
                     * them before this run started — so sending them back
                     * up base64-encoded is ~130 MB of upload, for a pile of
                     * seventeen, to tell it something it already knows.
                     *
                     * Forwarded verbatim like every other block; the proxy
                     * resolves and normalizes it.
                     */
                    source: { type: 'run_file'; inputKey: string; index?: number };
                  }
              >;
        }>;
        maxTokens?: number;
        temperature?: number;
        model?: string;
        /**
         * Cost-attribution label — `identify`, `draft`, `category`,
         * `list`, `recovery`. Passed straight through to the admin,
         * which writes it onto the per-call `ai_call` usage event.
         * Without it, cost can only be measured per run, which can't
         * tell you which stage to optimize. Unlabelled calls roll up
         * as `unattributed`.
         */
        stage?: string;
        /** 1-based attempt number; >1 marks a retry. */
        attempt?: number;
      }): Promise<string> {
        if (!opts || !Array.isArray(opts.messages) || opts.messages.length === 0) {
          throw new Error('ctx.ai.complete: opts.messages is required and non-empty');
        }
        const url = `${config.adminUrl.replace(/\/$/, '')}/rest/ai/proxy`;
        let res: Response;
        try {
          res = await fetch(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${config.enrollmentToken}`,
            },
            body: JSON.stringify({
              runId,
              system:      opts.system,
              messages:    opts.messages,
              maxTokens:   opts.maxTokens,
              temperature: opts.temperature,
              model:       opts.model,
              stage:       opts.stage,
              attempt:     opts.attempt,
            }),
            signal,
          });
        } catch (err) {
          throw new Error(`ctx.ai.complete: request to ${url} failed: ${(err as Error).message}`);
        }
        if (!res.ok) {
          const bodyText = await res.text().catch(() => '');
          throw new Error(
            `ctx.ai.complete: admin returned ${res.status}: ${bodyText || res.statusText}`,
          );
        }
        const payload = (await res.json()) as { text?: string };
        if (typeof payload.text !== 'string') {
          throw new Error('ctx.ai.complete: admin response missing text');
        }
        return payload.text;
      },
    },

    async uploadFile(
      buf: Uint8Array,
      name: string,
      mimeType?: string,
      opts?: { kind?: 'result' | 'diagnostic' },
    ): Promise<string> {
      const mime = mimeType ?? guessMime(name);
      // Defaults to `result` — uploadFile is normally how a script hands
      // over the thing the run was for. An agent passes `diagnostic` for
      // things nobody ordered: DOM inspect dumps go through uploadFile
      // only because there is no other way to save a JSON blob, and
      // storing those forever is how a database ends up 98.6% exhaust.
      return uploadArtifact(
        buf,
        name.slice(0, 255) || 'artifact.bin',
        mime.slice(0, 128),
        undefined,
        opts?.kind === 'diagnostic' ? 'diagnostic' : 'result',
      );
    },

    // Input files the run was triggered with (e.g. the item photo the
    // vendoo-lister uploads into Vendoo). Backed by the admin's
    // enrollment-token-authed `/rest/runs/:runId/input-files/:key`.
    files: {
      async getFile(key: string): Promise<Uint8Array | null> {
        const res = await adminFetch(config, `/rest/runs/${runId}/input-files/${encodeURIComponent(key)}`, { signal });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`ctx.files.getFile("${key}"): admin returned ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      },
      // All files uploaded under one key (a `multiple: true` file input),
      // in upload order. The first response's x-ambit-file-count header
      // tells us how many more to fetch via ?index=N.
      async getFiles(key: string): Promise<Uint8Array[]> {
        const first = await adminFetch(config, `/rest/runs/${runId}/input-files/${encodeURIComponent(key)}`, { signal });
        if (first.status === 404) return [];
        if (!first.ok) throw new Error(`ctx.files.getFiles("${key}"): admin returned ${first.status}`);
        const out = [new Uint8Array(await first.arrayBuffer())];
        const count = Number.parseInt(first.headers.get('x-ambit-file-count') ?? '1', 10) || 1;
        for (let i = 1; i < count; i++) {
          const res = await adminFetch(
            config,
            `/rest/runs/${runId}/input-files/${encodeURIComponent(key)}?index=${i}`,
            { signal },
          );
          if (!res.ok) break; // partial set beats a crashed run
          out.push(new Uint8Array(await res.arrayBuffer()));
        }
        return out;
      },
      async getFileMeta(key: string) {
        const res = await adminFetch(config, `/rest/runs/${runId}/input-files/${encodeURIComponent(key)}`, { signal });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`ctx.files.getFileMeta("${key}"): admin returned ${res.status}`);
        const buf = await res.arrayBuffer();
        return {
          name: res.headers.get('x-ambit-file-name') ?? key,
          mime_type: res.headers.get('content-type') ?? 'application/octet-stream',
          size_bytes: buf.byteLength,
        };
      },
    },

    /**
     * Human-in-the-loop pause. Creates (or finds by key) an approval row
     * on the admin, then long-polls its status until the human submits,
     * cancels, or the approval expires.
     *
     * Unlike the api-worker's version, the client executor keeps the
     * script running (and the browser + WS connection open) while it
     * waits. That works because runtimes are 1:1 with a customer session
     * and the browser is already the observable proof-of-work. If a run
     * takes 20 minutes to get approved, the tab sits idle on Vendoo for
     * 20 minutes — cheap.
     */
    async awaitApproval(key: string, spec: {
      title?: string;
      description?: string;
      renderer?: string;
      payload: unknown;
      attachments?: unknown[];
      timeoutMs?: number;
    }): Promise<{
      action: 'submitted' | 'expired' | 'cancelled';
      payload: unknown;
      submittedBy?: { userId: number };
      submittedAt?: string;
    }> {
      if (typeof key !== 'string' || key.length === 0) {
        throw new Error('ctx.awaitApproval: key (string) is required');
      }
      if (!spec || typeof spec !== 'object') {
        throw new Error('ctx.awaitApproval: spec is required');
      }

      // W is emitted for the agent, not by it. This pause is usually the
      // longest thing on a timeline - 21 minutes in run_35 - and an
      // unexplained gap reads as the agent having hung. Since only the
      // platform knows a run is parked on a human, the platform says so,
      // and no agent can forget to.
      emit({
        type: 'run_event',
        runId,
        kind: 'milestone',
        ts: nowTs(),
        payload: {
          message: spec.title ? `Waiting for you: ${spec.title}` : 'Waiting for your review',
          phase: 'waiting',
          level: 'warn',
        },
      });

      // POST is upsert-on-(run_id, approval_key). Existing row returns
      // as-is; a fresh row is created + task_run flipped to awaiting_input
      // server-side. Either way we get the current state back.
      // Upsert, so a retry after a dropped connection cannot make a second
      // review. Everything the run has read so far rides on this call.
      const createRes = await retryOnDrop(() => adminFetch(config, '/rest/run-approvals/runtime', {
        method: 'POST',
        body: {
          run_id: Number(runId),
          approval_key: key,
          title: spec.title,
          description: spec.description,
          renderer: spec.renderer,
          payload: spec.payload,
          attachments: spec.attachments,
          expires_at:
            typeof spec.timeoutMs === 'number' && spec.timeoutMs > 0
              ? new Date(Date.now() + spec.timeoutMs).toISOString()
              : undefined,
        },
        signal,
      }), signal, (err, attempt) =>
        log.warn(
          { runId, key, attempt, err: (err as Error)?.message },
          'ctx.awaitApproval: creating the review failed (connection dropped), retrying',
        ));
      if (!createRes.ok) {
        const body = await createRes.text().catch(() => '');
        throw new Error(
          `ctx.awaitApproval: admin returned ${createRes.status}: ${body || createRes.statusText}`,
        );
      }
      const created = (await createRes.json()) as {
        run_approval: RunApprovalDTO;
        created: boolean;
      };
      const approvalId = created.run_approval.id;

      emit({
        type: 'run_event',
        runId,
        kind: 'log',
        ts: nowTs(),
        payload: {
          message: created.created
            ? 'ctx.awaitApproval — paused, awaiting human review'
            : 'ctx.awaitApproval — approval already exists, resuming polling',
          approval_id: approvalId,
          approval_key: key,
          renderer: spec.renderer ?? null,
        },
      });

      // Terminal on first read → return without polling.
      const terminal = readTerminal(created.run_approval, spec.payload);
      if (terminal) return terminal;

      // Poll. 2s interval is snappy enough for humans without hammering
      // the admin. Server-side timeout handles the eventual `expired`
      // transition; we don't need our own client-side timeout in the loop.
      const POLL_MS = 2_000;
      for (;;) {
        if (signal?.aborted) throw signal.reason ?? new CancelledError();
        await new Promise((r) => setTimeout(r, POLL_MS));
        if (signal?.aborted) throw signal.reason ?? new CancelledError();
        // ── A DROPPED CONNECTION IS A RETRY, NOT THE END OF THE RUN ──
        // A non-2xx answer was always retried, but a connection that closed
        // mid-request THROWS ("TypeError: terminated" from undici), and that
        // escaped this loop and failed the run. CG's dispute runs 509 and 526
        // died this way while parked on the review screen — 526 only 68
        // seconds after it paused — taking a whole read of Amazon with them.
        // A person can take hours over a review; the poll has to outlast
        // every blip, admin restart and laptop wake in that time.
        let run_approval: RunApprovalDTO;
        try {
          const pollRes = await adminFetch(
            config,
            `/rest/run-approvals/runtime/${approvalId}`,
            { signal },
          );
          if (!pollRes.ok) {
            // Transient network / admin restart — log and keep polling.
            // A truly persistent outage will eventually surface as a
            // WS-connection drop and reconnect at the framework level.
            log.warn(
              { runId, approvalId, status: pollRes.status },
              'ctx.awaitApproval: poll returned non-2xx, retrying',
            );
            continue;
          }
          ({ run_approval } = (await pollRes.json()) as { run_approval: RunApprovalDTO });
        } catch (err) {
          // Cancelling the run aborts this fetch too; that one must end it.
          if (signal?.aborted) throw signal.reason ?? new CancelledError();
          log.warn(
            { runId, approvalId, err: (err as Error)?.message },
            'ctx.awaitApproval: poll failed (connection dropped), retrying',
          );
          continue;
        }
        const done = readTerminal(run_approval, spec.payload);
        if (done) return done;
      }
    },

    // Browser-only surface. Undefined on api-type ctx.
    page,
    uploadScreenshot: page
      ? async (buf: Uint8Array, label: string): Promise<string> => {
          // The PHI guard. Refused here, in the runtime, so the bytes
          // never leave this machine — the script cannot talk its way
          // past a manifest flag. Returns a marker rather than throwing:
          // a capture is never the point of a run, and failing the whole
          // thing because a screenshot was declined would be worse than
          // the screenshot being missing.
          if (!allowScreenshots) {
            emit({
              type: 'run_event',
              runId,
              kind: 'log',
              ts: nowTs(),
              payload: {
                message: 'screenshot not captured — this agent has image capture disabled',
                label,
              },
            });
            return 'artifact:screenshot-disabled';
          }
          const safeLabel = String(label ?? 'screenshot').replace(/[^a-z0-9_-]+/gi, '-');
          // Detect the format from the bytes rather than assuming PNG.
          // Agents may screenshot as JPEG (much smaller — artifacts are
          // stored base64 in MySQL), and hardcoding image/png would serve
          // JPEG data under a .png name with the wrong content-type.
          const isJpeg = buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
          const ext = isJpeg ? 'jpg' : 'png';
          const mime = isJpeg ? 'image/jpeg' : 'image/png';
          return uploadArtifact(buf, `${safeLabel}.${ext}`, mime, safeLabel, 'diagnostic');
        }
      : undefined,
  };
}

async function tryReadSubdirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * Peek at the entry file for a `ctx.page` reference. Not perfect (a
 * script that renames `ctx` or reads page via bracket-notation slips
 * through), but good enough as a heuristic to avoid launching Chrome
 * for pure API-type scripts. Falls back to "browser" if unsure.
 *
 * Longer-term we should send `runtime_type` in the run_task message
 * so the runtime doesn't have to guess.
 */
async function bundleUsesPlaywright(msg: RunTaskMessage): Promise<boolean> {
  // The admin's own answer, when it sent one. It reads `runtime_type`
  // straight off the task definition, so there is nothing to infer.
  if (msg.runtime_type === 'browser') return true;
  if (msg.runtime_type === 'api') return false;

  // ── THE FALLBACK, AND WHY IT IS STILL HERE ──
  // An OLD admin does not send `runtime_type`, and during a rollout this
  // runtime may be the newer half. So the guess stays — but it is now only
  // reached when nobody told us, instead of being the only answer.
  //
  // It is a poor guess, which is why the field above exists. It matches a
  // file that merely MENTIONS `ctx.page` — a doc comment, a type, a message
  // explaining a guard — and launches Chrome for an agent that wants none;
  // that is how this was found, by a comment describing the grep tripping
  // the grep. And it misses an agent that reaches the page through a shared
  // `@ambit/lib-*` helper, because only the entry file is searched.
  const main = msg.files.find((f) => f.path === 'src/main.ts');
  if (!main) return false;
  return /ctx\.page|ctx\.uploadScreenshot/.test(main.contents);
}

/**
 * Persistent-profile opt-in marker. A bundle whose entry file contains
 * `@ambit:persistent-profile` (optionally `@ambit:persistent-profile:NAME`)
 * launches with a reused userDataDir instead of a fresh one.
 *
 * SCAFFOLD: the durable mechanism is a manifest flag carried in the
 * `run_task` message; the marker keeps the runtime honest until then.
 */
function bundleWantsPersistentProfile(msg: RunTaskMessage): boolean {
  const main = msg.files.find((f) => f.path === 'src/main.ts');
  return !!main && /@ambit:persistent-profile/.test(main.contents);
}

function profileNameFor(msg: RunTaskMessage): string {
  const main = msg.files.find((f) => f.path === 'src/main.ts');
  const m = main?.contents.match(/@ambit:persistent-profile:([a-z0-9_-]+)/i);
  return (m?.[1] ?? 'default').toLowerCase();
}

/** Authed fetch to the admin, carrying the runtime enrollment token.
 *  Accepts an optional AbortSignal so callers plumb the run's cancel
 *  signal through — a long AI/products request that started before
 *  cancel aborts immediately instead of hanging until admin responds. */
/**
 * Retry a request whose CONNECTION failed (it threw), never one that got an
 * answer — a 4xx/5xx is the caller's to judge. An aborted signal ends it at
 * once: that is the run being cancelled, not the network.
 */
export async function retryOnDrop<T>(
  attempt: () => Promise<T>,
  signal?: AbortSignal,
  onRetry?: (err: unknown, attempt: number) => void,
  tries = 5,
  waitMs = 2_000,
): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      if (i >= tries) throw err;
      onRetry?.(err, i);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

async function adminFetch(
  config: ExecutorConfig,
  path: string,
  opts?: { method?: string; body?: unknown; signal?: AbortSignal },
): Promise<Response> {
  const url = `${config.adminUrl.replace(/\/$/, '')}${path}`;
  return fetch(url, {
    method: opts?.method ?? 'GET',
    headers: {
      authorization: `Bearer ${config.enrollmentToken}`,
      ...(opts?.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts?.signal,
  });
}

/**
 * Wire shape of a `/rest/run-approvals/runtime` response row. Hand-mirrored
 * from the admin's `packages/shared-protocol/src/rest.ts` — same
 * vendoring pattern as the WS protocol types. Keep in sync by hand.
 */
interface RunApprovalDTO {
  id: number;
  tenant_id: number;
  run_id: number;
  approval_key: string;
  status: 'awaiting_input' | 'submitted' | 'expired' | 'cancelled';
  renderer: string | null;
  title: string | null;
  description: string | null;
  payload: unknown;
  submission: unknown;
  attachments: unknown;
  expires_at: string | null;
  submitted_by_id: number | null;
  submitted_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * If the approval has reached a terminal state, return the shape
 * `ctx.awaitApproval` promises the script. `submitted` returns the
 * (possibly-edited) submission; the two non-happy terminals return the
 * original staged payload so the script has something to fall back on
 * even when it's about to unwind.
 */
function readTerminal(
  row: RunApprovalDTO,
  originalPayload: unknown,
):
  | {
      action: 'submitted' | 'expired' | 'cancelled';
      payload: unknown;
      submittedBy?: { userId: number };
      submittedAt?: string;
    }
  | null {
  if (row.status === 'submitted') {
    return {
      action: 'submitted',
      payload: row.submission ?? row.payload ?? originalPayload,
      submittedBy: row.submitted_by_id != null ? { userId: row.submitted_by_id } : undefined,
      submittedAt: row.submitted_at ?? undefined,
    };
  }
  if (row.status === 'expired' || row.status === 'cancelled') {
    return {
      action: row.status,
      payload: row.payload ?? originalPayload,
    };
  }
  return null;
}

function guessMime(name: string): string {
  const ext = name.toLowerCase().split('.').pop();
  switch (ext) {
    case 'csv':  return 'text/csv';
    case 'json': return 'application/json';
    case 'txt':  return 'text/plain';
    case 'pdf':  return 'application/pdf';
    case 'png':  return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'html': return 'text/html';
    case 'xml':  return 'application/xml';
    default:     return 'application/octet-stream';
  }
}
