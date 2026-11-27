type Flight<T> = {
  controller: AbortController; promise: Promise<T>; readers: Set<() => void>; settled: boolean;
};

/** Share only concurrent GETs. Settled data is never retained as permission/configuration cache. */
export function createSharedRead<T>(load: (signal: AbortSignal) => Promise<T>) {
  let pending: Flight<T> | undefined;
  const flights = new Set<Flight<T>>();
  const aborted = () => new DOMException("Read cancelled", "AbortError");
  function start() {
    const controller = new AbortController();
    const flight: Flight<T> = {
      controller, readers: new Set(), settled: false,
      promise: Promise.resolve().then(() => {
        if (controller.signal.aborted) throw aborted();
        return load(controller.signal);
      }).finally(() => {
        flight.settled = true; flights.delete(flight);
        if (pending === flight) pending = undefined;
      }),
    };
    flights.add(flight); pending = flight;
    return flight;
  }
  return {
    read(signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) return Promise.reject(aborted());
      const flight = pending || start();
      return new Promise<T>((resolve, reject) => {
        function finish(deliver: () => void) {
          if (!flight.readers.delete(cancel)) return;
          signal?.removeEventListener("abort", cancel);
          deliver();
          if (!flight.readers.size && !flight.settled) {
            flight.controller.abort();
            if (pending === flight) pending = undefined;
          }
        }
        const cancel = () => finish(() => reject(aborted()));
        flight.readers.add(cancel);
        signal?.addEventListener("abort", cancel, { once: true });
        flight.promise.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
      });
    },
    // A refresh starts a new read generation without interrupting other open panes.
    invalidate() { pending = undefined; },
    cancel() {
      for (const flight of flights) {
        for (const cancel of flight.readers) cancel();
        flight.controller.abort();
      }
      flights.clear(); pending = undefined;
    },
  };
}
