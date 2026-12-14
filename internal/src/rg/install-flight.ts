// Each resolver owns its flight. Only the last departing waiter can abort it.
export function createInstallFlight<Deps, Result>(
  install: (deps: Deps, signal: AbortSignal) => Promise<Result>,
  race: (pending: Promise<Result>, signal?: AbortSignal) => Promise<Result>,
  abandoned?: (deps: Deps, signal?: AbortSignal) => void,
) {
  let active:
    | {
        controller: AbortController;
        promise: Promise<Result>;
        waiters: number;
      }
    | undefined;

  function wait(deps: Deps, signal?: AbortSignal): Promise<Result> {
    if (!active) {
      const controller = new AbortController();
      const promise = install(deps, controller.signal);
      active = { controller, promise, waiters: 0 };
      const done = () => {
        if (active?.controller === controller) active = undefined;
      };
      // Observe late failures even if every waiter has already cancelled.
      void promise.then(done, done);
    }
    const current = active;
    current.waiters++;
    return race(current.promise, signal).finally(() => {
      current.waiters--;
      if (current.waiters || active !== current) return;
      active = undefined;
      abandoned?.(deps, signal);
      current.controller.abort();
    });
  }

  return {
    wait,
    reset() {
      active = undefined;
    },
  };
}
