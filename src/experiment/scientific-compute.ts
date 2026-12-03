import { z } from 'zod';
import { createSidecar, type Sidecar } from './python.js';
import { ScientificComputeRequest, type ScientificComputeRequest as ScientificComputeRequestType } from '../domain/scientific-compute.js';

/** One sidecar process per Node process.
 *
 *  `createSidecar()` spawns `uv run --frozen … python -m farlab_experiment_runtime`,
 *  so creating one per request pays the full interpreter + SciPy/pandas/statsmodels
 *  import on every call. Measured: >30 s on a loaded CI runner, ~10 s on a warm
 *  laptop — which is both slow and indistinguishable from a hang (the caller sees
 *  only "sidecar call env_info timed out"). The wiring protocol is id-based and
 *  safe for concurrent calls, so one long-lived process serves every request.
 */
let shared: Sidecar | null = null;

/** Drop the process-scoped sidecar. Used by shutdown and by tests that need a
 *  clean slate between cases (module state would otherwise leak across them). */
export const closeSharedSidecar = (): void => {
  if (shared !== null) {
    try {
      shared.close();
    } catch {
      // already gone
    }
    shared = null;
  }
};

/** Cold-start budget for the first call after a fresh process spawn. Kept under
 *  the suite's 120 s per-test timeout so a genuine hang is reported by the
 *  sidecar call, not by vitest. */
const WARMUP_TIMEOUT_MS = 90_000;
const sharedSidecar = (): Sidecar => {
  if (shared === null) {
    const instance = createSidecar();
    shared = instance;
    process.once('exit', () => {
      try {
        instance.close();
      } catch {
        // process is going away; nothing left to clean up
      }
    });
  }
  return shared;
};

/** Production bridge for scientific primitives. Numeric work executes in the
 * pinned SciPy sidecar; this function only validates, transports and returns
 * the sidecar's measured payload. */
export const executeScientificCompute = async (
  request: ScientificComputeRequestType,
  opts: {
    sidecar?: () => Sidecar;
    timeoutMs?: number;
    signal?: Pick<AbortSignal, 'aborted'> & Partial<Pick<AbortSignal, 'addEventListener' | 'removeEventListener'>>;
  } = {},
): Promise<Record<string, unknown>> => {
  const parsed = ScientificComputeRequest.parse(request);
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const signal = opts.signal;
  // An injected sidecar belongs to the caller (tests pass fakes), so its
  // lifetime stays the caller's business. Ours is shared across requests.
  const ownsSidecar = opts.sidecar === undefined;
  const abortError = (): Error => Object.assign(new Error('scientific computation aborted by caller'), { name: 'AbortError' });
  const assertActive = (): void => { if (signal?.aborted) throw abortError(); };
  assertActive();
  const sidecar = (opts.sidecar ?? sharedSidecar)();
  let onAbort: (() => void) | undefined;
  let abortPoll: ReturnType<typeof setInterval> | undefined;
  try {
    assertActive();
    const abort = signal === undefined ? undefined : new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abortError());
      if (signal.addEventListener !== undefined && signal.removeEventListener !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true });
      } else {
        abortPoll = setInterval(() => { if (signal.aborted) onAbort?.(); }, 25);
        abortPoll.unref();
      }
      if (signal.aborted) onAbort();
    });
    const computation = (async () => {
      assertActive();
      // Cold start (uv resolve + interpreter + SciPy/pandas import) is a one-time
      // cost, not the operation's own budget: measured ~9 s warm, >30 s on a
      // loaded CI runner, against a 30 s per-call default. Give the warmup its own
      // headroom so a fresh process reports a real result instead of a timeout.
      const environment = await sidecar.warmup(Math.max(timeoutMs, WARMUP_TIMEOUT_MS));
      assertActive();
      const result = await sidecar.call<Record<string, unknown>>(parsed.operation, parsed.input, timeoutMs);
      assertActive();
      if (!result.ok || result.result === undefined) throw new Error(result.error?.message ?? `${parsed.operation} returned no result`);
      // Runtime identity is part of the scientific receipt. Consumers can
      // reproduce the exact library family instead of treating COMPUTED as a
      // claim detached from its execution environment.
      return {
        ...result.result,
        runtime: {
          pythonVersion: environment.pythonVersion,
          versions: environment.versions,
          ...(environment.hardware !== undefined ? { hardware: environment.hardware } : {}),
          lockfileHash: sidecar.lockfileHash(),
        },
      };
    })();
    const result = await (abort === undefined ? computation : Promise.race([computation, abort]));
    assertActive();
    return result;
  } catch (error) {
    if (ownsSidecar && shared === sidecar) {
      // A failed call can leave the process wedged (timeout, half-written frame).
      // Drop it so the next request respawns instead of failing forever.
      try {
        sidecar.close();
      } catch {
        // already gone
      }
      shared = null;
    }
    throw error;
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener?.('abort', onAbort);
    if (abortPoll !== undefined) clearInterval(abortPoll);
    if (!ownsSidecar) sidecar.close();
  }
};

export const ScientificComputeResult = z.record(z.unknown());
