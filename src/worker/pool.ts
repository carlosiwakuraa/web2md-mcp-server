/**
 * Pool of worker_threads for the heavy conversion.
 *
 * Why a reusable pool (and not one worker per task): starting the worker costs the loading of
 * jsdom/turndown (hundreds of ms); reusing it makes converting small pages fast. A worker is
 * DISCARDED (terminate) after a timeout, cancellation, OOM or crash, and recycled every `maxTasksPerWorker`
 * tasks or after `idleMs` idle, so bad state/accumulated memory does not persist.
 *
 * Concurrency: a semaphore (src/limiter.ts) with `maxWorkers` slots and a bounded queue; each slot occupies at
 * most one worker, so the pool never exceeds `maxWorkers`.
 *
 * Failures become a handleable Web2mdError; nothing here brings down the main process (the 'error' event of the
 * workers always has a listener).
 */
import { Worker, type ResourceLimits, type WorkerOptions } from "node:worker_threads";
import {
  CONVERSION_MAX_OLD_GEN_MB,
  CONVERSION_TIMEOUT_MS,
  MAX_CONCURRENT_CONVERSIONS,
  MAX_QUEUED_CONVERSIONS,
  WORKER_IDLE_MS,
  WORKER_MAX_TASKS,
} from "../constants.js";
import { Web2mdError, type ErrorCode } from "../errors.js";
import { createLimiter, LimiterError, type Limiter } from "../limiter.js";
import { conversionErrors } from "./conversion-errors.js";
import type { WorkerErrorPayload, WorkerResponse } from "./protocol.js";

/** Interval of the memory watchdog (main thread) while a worker runs a task. */
export const HEAP_WATCH_INTERVAL_MS = 200;

type HeapStatsWorker = Worker & { getHeapStatistics?: () => Promise<{ used_heap_size: number; heap_size_limit: number }> };

let warnedHeapLimit = false;

export interface PoolOptions {
  /** Worker file (.js in the build, .ts in dev/tests). */
  workerUrl: URL;
  maxWorkers: number;
  maxQueue: number;
  taskTimeoutMs: number;
  resourceLimits: ResourceLimits;
  maxTasksPerWorker: number;
  idleMs: number;
}

interface Slot {
  worker: Worker;
  tasks: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/** In dev (.ts) the worker starts through a bootstrap that registers tsx; in the build (.js) it starts directly. */
const TS_BOOTSTRAP = new URL("./ts-bootstrap.mjs", import.meta.url);

function workerEntry(workerUrl: URL): Pick<WorkerOptions, "workerData"> & { url: URL } {
  if (!workerUrl.pathname.endsWith(".ts")) return { url: workerUrl };
  return { url: TS_BOOTSTRAP, workerData: { tsEntry: workerUrl.href } };
}

function fromPayload(payload: WorkerErrorPayload): Error {
  switch (payload.type) {
    case "web2md":
      return new Web2mdError(payload.code as ErrorCode, payload.message);
    case "stack-overflow":
      return conversionErrors.stackOverflow();
    case "internal":
      console.error("[web2md] internal error in the conversion worker:", payload.detail);
      return new Error("Internal conversion failure");
  }
}

export class WorkerPool<Req, Res> {
  private readonly limiter: Limiter;
  private readonly idle: Slot[] = [];
  private readonly all = new Set<Slot>();

  constructor(private readonly opts: PoolOptions) {
    this.limiter = createLimiter(opts.maxWorkers, opts.maxQueue);
  }

  get active(): number {
    return this.limiter.active;
  }
  get queued(): number {
    return this.limiter.queued;
  }
  get workerCount(): number {
    return this.all.size;
  }

  /** Runs `req` in a worker. Rejects with Web2mdError (timeout, limit, cancellation) or a generic Error. */
  async run(req: Req, signal?: AbortSignal): Promise<Res> {
    if (signal?.aborted) throw conversionErrors.aborted();
    let release: () => void;
    try {
      release = await this.limiter.acquire(signal);
    } catch (err) {
      if (err instanceof LimiterError) throw err.kind === "full" ? conversionErrors.busy() : conversionErrors.aborted();
      throw err;
    }
    try {
      if (signal?.aborted) throw conversionErrors.aborted();
      const slot = this.idle.pop() ?? this.spawn();
      if (slot.idleTimer) clearTimeout(slot.idleTimer);
      return await this.exec(slot, req, signal);
    } finally {
      release();
    }
  }

  /** Terminates all workers (used in tests and on shutdown). */
  async shutdown(): Promise<void> {
    const slots = [...this.all];
    this.idle.length = 0;
    await Promise.all(slots.map((s) => this.discard(s)));
  }

  private spawn(): Slot {
    const { url, workerData } = workerEntry(this.opts.workerUrl);
    const worker = new Worker(url, {
      resourceLimits: this.opts.resourceLimits,
      workerData,
      // the worker's stdout NEVER goes to the process stdout (which belongs to the MCP protocol): it is discarded.
      stdout: true,
      stderr: false,
    });
    worker.stdout.resume();
    const slot: Slot = { worker, tasks: 0 };
    this.all.add(slot);
    // Without a listener, an 'error' from the worker (e.g. OOM) would become an exception in the main process.
    worker.on("error", () => {});
    worker.on("exit", () => {
      this.all.delete(slot);
      const i = this.idle.indexOf(slot);
      if (i !== -1) this.idle.splice(i, 1);
      if (slot.idleTimer) clearTimeout(slot.idleTimer);
    });
    worker.unref();
    return slot;
  }

  private discard(slot: Slot): Promise<unknown> {
    this.all.delete(slot);
    const i = this.idle.indexOf(slot);
    if (i !== -1) this.idle.splice(i, 1);
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    return slot.worker.terminate().catch(() => undefined);
  }

  private giveBack(slot: Slot): void {
    slot.tasks++;
    if (slot.tasks >= this.opts.maxTasksPerWorker) {
      void this.discard(slot);
      return;
    }
    this.idle.push(slot);
    slot.idleTimer = setTimeout(() => void this.discard(slot), this.opts.idleMs);
    slot.idleTimer.unref();
  }

  private exec(slot: Slot, req: Req, signal?: AbortSignal): Promise<Res> {
    return new Promise<Res>((resolve, reject) => {
      const { worker } = slot;
      let settled = false;

      const cleanup = (): void => {
        clearTimeout(timer);
        if (heapWatch) clearInterval(heapWatch);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
        signal?.removeEventListener("abort", onAbort);
        worker.unref();
      };
      const finish = (action: () => void, keep: boolean): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (keep) this.giveBack(slot);
        else void this.discard(slot);
        action();
      };

      const onMessage = (msg: WorkerResponse<Res>): void => {
        if (msg.ok) finish(() => resolve(msg.result), true);
        // The worker survived a "business" error: it is still reusable.
        else finish(() => reject(fromPayload(msg.error)), true);
      };
      const onError = (err: Error & { code?: string }): void => {
        if (err.code === "ERR_WORKER_OUT_OF_MEMORY") finish(() => reject(conversionErrors.memory()), false);
        else {
          console.error("[web2md] conversion worker failed:", err.message);
          finish(() => reject(new Error("Internal conversion failure")), false);
        }
      };
      const onExit = (): void => {
        console.error("[web2md] conversion worker exited unexpectedly");
        finish(() => reject(new Error("Internal conversion failure")), false);
      };
      const onAbort = (): void => finish(() => reject(conversionErrors.aborted()), false);

      const timer = setTimeout(
        () => finish(() => reject(conversionErrors.timeout(this.opts.taskTimeoutMs)), false),
        this.opts.taskTimeoutMs,
      );

      // Memory watchdog on the main thread. `resourceLimits.maxOldGenerationSizeMb` is silently overridden
      // when the process receives --max-old-space-size (e.g. in NODE_OPTIONS): the V8 flag applies to the whole
      // process and the worker inherits the higher cap. Here the limit is enforced from outside, even with the worker
      // stuck in a synchronous loop (getHeapStatistics uses a V8 interrupt). Without the API (old Node), only resourceLimits remains.
      const limitMb = this.opts.resourceLimits.maxOldGenerationSizeMb;
      const statsWorker = worker as HeapStatsWorker;
      let heapWatch: ReturnType<typeof setInterval> | undefined;
      if (limitMb && typeof statsWorker.getHeapStatistics === "function") {
        const limitBytes = limitMb * 1024 * 1024;
        let polling = false;
        heapWatch = setInterval(() => {
          if (polling || settled) return;
          polling = true;
          statsWorker.getHeapStatistics!().then(
            (stats) => {
              polling = false;
              if (!warnedHeapLimit && stats.heap_size_limit > limitBytes * 2) {
                warnedHeapLimit = true;
                console.error(
                  `[web2md] warning: the conversion worker heap accepts ${Math.round(stats.heap_size_limit / 1048576)} MB ` +
                    `(configured limit: ${limitMb} MB), probably because of --max-old-space-size in NODE_OPTIONS; ` +
                    "the limit is enforced by the memory watchdog.",
                );
              }
              if (stats.used_heap_size > limitBytes) finish(() => reject(conversionErrors.memory()), false);
            },
            () => {
              polling = false; // worker not started yet or already terminated: try on the next tick
            },
          );
        }, HEAP_WATCH_INTERVAL_MS);
        heapWatch.unref();
      }

      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.ref(); // while a task is in progress the process must not exit
      worker.postMessage(req);
    });
  }
}

/** Default options of the conversion pool (constants from src/constants.ts). */
export function defaultPoolOptions(workerUrl: URL): PoolOptions {
  return {
    workerUrl,
    maxWorkers: MAX_CONCURRENT_CONVERSIONS,
    maxQueue: MAX_QUEUED_CONVERSIONS,
    taskTimeoutMs: CONVERSION_TIMEOUT_MS,
    resourceLimits: { maxOldGenerationSizeMb: CONVERSION_MAX_OLD_GEN_MB },
    maxTasksPerWorker: WORKER_MAX_TASKS,
    idleMs: WORKER_IDLE_MS,
  };
}
