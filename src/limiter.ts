/**
 * Semaphore with a bounded queue and cancellation via AbortSignal.
 *
 * `acquire` returns a `release` function (idempotent). With all `max` slots taken, the call waits in the
 * queue (FIFO); with the queue full, it fails immediately (`LimiterError` kind "full"); if `signal` aborts
 * while waiting, the wait is removed and the call fails (kind "aborted").
 */
export class LimiterError extends Error {
  constructor(
    readonly kind: "full" | "aborted",
    message: string,
  ) {
    super(message);
    this.name = "LimiterError";
  }
}

export interface Limiter {
  acquire(signal?: AbortSignal): Promise<() => void>;
  /** Slots in use. */
  readonly active: number;
  /** Calls waiting for a slot. */
  readonly queued: number;
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (err: LimiterError) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export function createLimiter(max: number, maxQueue: number): Limiter {
  const capacity = Math.max(1, Math.floor(max));
  const queueCap = Math.max(0, Math.floor(maxQueue));
  let active = 0;
  const queue: Waiter[] = [];

  const makeRelease = (): (() => void) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = queue.shift();
      if (next) {
        // The slot goes straight to the next one in the queue (active does not change).
        if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
        next.resolve(makeRelease());
      } else {
        active--;
      }
    };
  };

  return {
    get active() {
      return active;
    },
    get queued() {
      return queue.length;
    },
    acquire(signal?: AbortSignal): Promise<() => void> {
      if (signal?.aborted) return Promise.reject(new LimiterError("aborted", "Operation cancelled"));
      if (active < capacity) {
        active++;
        return Promise.resolve(makeRelease());
      }
      if (queue.length >= queueCap) {
        return Promise.reject(new LimiterError("full", "Conversion queue is full"));
      }
      return new Promise<() => void>((resolve, reject) => {
        const waiter: Waiter = { resolve, reject, signal };
        if (signal) {
          waiter.onAbort = () => {
            const i = queue.indexOf(waiter);
            if (i !== -1) queue.splice(i, 1);
            reject(new LimiterError("aborted", "Operation cancelled"));
          };
          signal.addEventListener("abort", waiter.onAbort, { once: true });
        }
        queue.push(waiter);
      });
    },
  };
}
