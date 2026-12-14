import { raceSignal } from '../../utils/abort';
import {
  cleanupBudget,
  DEFAULT_SEARCH_KILL_GRACE_MS,
} from '../../utils/process-output';

export const TIMEOUT_ERROR_MESSAGE =
  'glob search exceeded its automatic deadline.';
// Allow the runner's TERM/watchdog/drain to settle before the outer deadline.
export const RUNNER_ABORT_GRACE_MS =
  cleanupBudget({ killGraceMs: DEFAULT_SEARCH_KILL_GRACE_MS }) + 250;

/** Both preparation and the search consume the same automatic budget. */
export class AutoClock {
  private deadline = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;

  constructor(budgetMs: number, abort: AbortSignal) {
    this.signal = AbortSignal.any([abort, this.controller.signal]);
    this.start(budgetMs);
  }

  private start(ms: number) {
    this.deadline = performance.now() + ms;
    this.timer = setTimeout(() => this.expire(), Math.ceil(ms));
    this.timer.unref?.();
  }

  async permission(ask: () => Promise<void>) {
    const remaining = this.remainingMs();
    this.dispose();
    try {
      await raceAbort(ask, this.signal);
    } finally {
      if (!this.signal.aborted) this.start(remaining);
    }
  }

  remainingMs(): number {
    const remaining = this.deadline - performance.now();
    // Synchronous work can use up the budget before timers get a turn.
    if (remaining <= 0) this.expire();
    if (this.signal.aborted) throw abortReason(this.signal);
    return remaining;
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  private expire(): void {
    const error = new Error(TIMEOUT_ERROR_MESSAGE);
    error.name = 'TimeoutError';
    this.controller.abort(error);
  }
}

export function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error('glob search was aborted.');
  error.name = 'AbortError';
  return error;
}

export function raceAbort<T>(
  operation: () => Promise<T> | T,
  signal: AbortSignal,
): Promise<T> {
  return raceSignal(operation, signal, { reason: abortReason });
}
