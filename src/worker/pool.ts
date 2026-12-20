/**
 * Pool de worker_threads para a conversão pesada.
 *
 * Por que pool reutilizável (e não um worker por tarefa): subir o worker custa o carregamento de
 * jsdom/turndown (centenas de ms); reutilizá-lo deixa a conversão de páginas pequenas rápida. Um worker é
 * DESCARTADO (terminate) após timeout, cancelamento, OOM ou crash, e reciclado a cada `maxTasksPerWorker`
 * tarefas ou depois de `idleMs` ocioso, então estado ruim/memória acumulada não se perpetua.
 *
 * Concorrência: um semáforo (src/limiter.ts) com `maxWorkers` vagas e fila limitada; cada vaga ocupa no
 * máximo um worker, então o pool nunca passa de `maxWorkers`.
 *
 * Falhas viram Web2mdError tratável; nada aqui derruba o processo principal (o evento 'error' dos
 * workers sempre tem listener).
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

/** Intervalo do watchdog de memória (thread principal) enquanto um worker executa uma tarefa. */
export const HEAP_WATCH_INTERVAL_MS = 200;

type HeapStatsWorker = Worker & { getHeapStatistics?: () => Promise<{ used_heap_size: number; heap_size_limit: number }> };

let warnedHeapLimit = false;

export interface PoolOptions {
  /** Arquivo do worker (.js no build, .ts em dev/testes). */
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

/** Em dev (.ts) o worker sobe por um bootstrap que registra o tsx; no build (.js) sobe direto. */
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
      console.error("[web2md] erro interno no worker de conversão:", payload.detail);
      return new Error("Falha interna na conversão");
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

  /** Executa `req` num worker. Rejeita com Web2mdError (timeout, limite, cancelamento) ou Error genérico. */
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

  /** Encerra todos os workers (usado em testes e no desligamento). */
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
      // stdout do worker NUNCA vai ao stdout do processo (pertence ao protocolo MCP): é descartado.
      stdout: true,
      stderr: false,
    });
    worker.stdout.resume();
    const slot: Slot = { worker, tasks: 0 };
    this.all.add(slot);
    // Sem listener, um 'error' do worker (ex.: OOM) viraria exceção no processo principal.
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
        // O worker sobreviveu a um erro "de negócio": segue reutilizável.
        else finish(() => reject(fromPayload(msg.error)), true);
      };
      const onError = (err: Error & { code?: string }): void => {
        if (err.code === "ERR_WORKER_OUT_OF_MEMORY") finish(() => reject(conversionErrors.memory()), false);
        else {
          console.error("[web2md] worker de conversão falhou:", err.message);
          finish(() => reject(new Error("Falha interna na conversão")), false);
        }
      };
      const onExit = (): void => {
        console.error("[web2md] worker de conversão encerrou inesperadamente");
        finish(() => reject(new Error("Falha interna na conversão")), false);
      };
      const onAbort = (): void => finish(() => reject(conversionErrors.aborted()), false);

      const timer = setTimeout(
        () => finish(() => reject(conversionErrors.timeout(this.opts.taskTimeoutMs)), false),
        this.opts.taskTimeoutMs,
      );

      // Watchdog de memória na thread principal. `resourceLimits.maxOldGenerationSizeMb` é anulado em silêncio
      // quando o processo recebe --max-old-space-size (ex.: em NODE_OPTIONS): a flag do V8 vale para o processo
      // inteiro e o worker herda o teto maior. Aqui o limite é imposto de fora, inclusive com o worker preso num
      // laço síncrono (getHeapStatistics usa interrupção do V8). Sem a API (Node antigo), fica só o resourceLimits.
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
                  `[web2md] aviso: o heap do worker de conversão aceita ${Math.round(stats.heap_size_limit / 1048576)} MB ` +
                    `(limite configurado: ${limitMb} MB), provavelmente por --max-old-space-size em NODE_OPTIONS; ` +
                    "o limite é imposto pelo watchdog de memória.",
                );
              }
              if (stats.used_heap_size > limitBytes) finish(() => reject(conversionErrors.memory()), false);
            },
            () => {
              polling = false; // worker ainda não iniciado ou já encerrado: tenta no próximo tique
            },
          );
        }, HEAP_WATCH_INTERVAL_MS);
        heapWatch.unref();
      }

      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.ref(); // enquanto há tarefa em andamento o processo não pode encerrar
      worker.postMessage(req);
    });
  }
}

/** Opções padrão do pool de conversão (constantes de src/constants.ts). */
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
