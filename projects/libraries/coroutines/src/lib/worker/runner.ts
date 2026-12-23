import { acquireBlobUrl, releaseBlobUrl } from "./blob";
import type { PendingTaskMap, WorkerProtocolMessage } from "./messages";
import { createDefaultMessageHandler } from "./messages";
import { createModuleWorker } from "./module";
import type { Executor } from "./types";
import { RunnerClosedError } from "./types";
import { generateTaskId } from "./utils";
import { createAbortError } from "../utils/context";
import type { TaskRunControl } from "../utils/transfer";
import type { MessageCodec } from "../utils/codec";
import { decodeWithCodec, encodeWithCodec } from "../utils/codec";
import { normalizeTaskRunControl } from "./control";

export type WorkerScriptConfig = {
  helpers?: string[];
  codec?: MessageCodec;
};

export type TaskRunnerOptions = {
  name: string;
  maxWorkers?: number;
  /** Terminates workers that stay idle longer than this many milliseconds. */
  idleTimeout?: number;
  codec?: MessageCodec;
  config?: WorkerScriptConfig;
  main: Function;
  functions: Function[];
  generateWorkerScript: (
    main: Function,
    functions: Function[],
    config?: WorkerScriptConfig,
  ) => string;
};

const toError = (error: unknown, fallback: string): Error =>
  error instanceof Error ? error : new Error(error ? String(error) : fallback);

/**
 * Internal elastic worker executor used by `coroutine()` and fused `compose()` stages.
 *
 * The executor owns worker reuse, not concurrency policy. Each concurrently
 * admitted run either reuses an idle worker or lazily creates another one.
 * Callers bound concurrency structurally with `group()` or `semaphore()`.
 */
export function createTaskRunner<T, R>({
  name,
  maxWorkers,
  idleTimeout,
  codec,
  config,
  main,
  functions,
  generateWorkerScript,
}: TaskRunnerOptions): Executor<T, R> {
  if (
    maxWorkers !== undefined &&
    (!Number.isInteger(maxWorkers) || maxWorkers <= 0)
  ) {
    throw new RangeError("maxWorkers must be a positive integer");
  }
  if (
    idleTimeout !== undefined &&
    (!Number.isFinite(idleTimeout) || idleTimeout <= 0)
  ) {
    throw new RangeError("idleTimeout must be a positive finite number");
  }

  const idleWorkers: Worker[] = [];
  const idleTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const workers = new Map<number, Worker>();
  const workerMessageHandlers = new Map<
    number,
    (event: MessageEvent<WorkerProtocolMessage>) => void
  >();
  const workerErrorHandlers = new Map<number, (event: ErrorEvent) => void>();
  const pendingMessages: PendingTaskMap = new Map();

  const workerScript = generateWorkerScript(main, functions, config);
  let blobUrl: string | null = null;
  let lifecycle: "open" | "closing" | "finalizing" = "open";
  let isFinalized = false;
  let admittedRuns = 0;
  let closePromise: Promise<void> | null = null;
  let resolveClose: (() => void) | null = null;
  let nextWorkerId = 0;
  let hasReleasedBlobUrl = false;
  const workerWaiters: Array<{
    signal?: AbortSignal;
    abort?: () => void;
    resolve: (worker: Worker) => void;
    reject: (error: Error) => void;
  }> = [];

  const getWorkerScriptUrl = (): string => {
    if (blobUrl) return blobUrl;
    blobUrl = acquireBlobUrl(workerScript);
    return blobUrl;
  };

  const releaseWorkerScript = (): void => {
    if (hasReleasedBlobUrl || !blobUrl) return;
    hasReleasedBlobUrl = true;
    releaseBlobUrl(workerScript);
    blobUrl = null;
  };

  const getWorkerId = (worker: Worker): number | undefined =>
    (worker as any).__id;

  const removeFromIdleWorkers = (worker: Worker): void => {
    const index = idleWorkers.indexOf(worker);
    if (index >= 0) idleWorkers.splice(index, 1);
  };

  const cleanupWorkerWaiter = (
    waiter: (typeof workerWaiters)[number],
  ): void => {
    if (waiter.signal && waiter.abort) {
      waiter.signal.removeEventListener("abort", waiter.abort);
    }
  };

  const rejectWorkerWaiters = (error: Error): void => {
    while (workerWaiters.length > 0) {
      const waiter = workerWaiters.shift()!;
      cleanupWorkerWaiter(waiter);
      waiter.reject(error);
    }
  };

  const takeNextWorkerWaiter = () => {
    while (workerWaiters.length > 0) {
      const waiter = workerWaiters.shift()!;
      cleanupWorkerWaiter(waiter);
      if (waiter.signal?.aborted) {
        waiter.reject(createAbortError(waiter.signal));
        continue;
      }
      return waiter;
    }

    return undefined;
  };

  const rejectWorkerTasks = (workerId: number, error: Error): void => {
    for (const [taskId, pending] of pendingMessages) {
      if (pending.workerId !== workerId) continue;
      pendingMessages.delete(taskId);
      pending.reject(error);
    }
  };

  const detachWorker = (worker: Worker): void => {
    const workerId = getWorkerId(worker);
    if (workerId === undefined) return;

    const messageHandler = workerMessageHandlers.get(workerId);
    if (messageHandler) {
      worker.removeEventListener("message", messageHandler);
      workerMessageHandlers.delete(workerId);
    }

    const errorHandler = workerErrorHandlers.get(workerId);
    if (errorHandler) {
      worker.removeEventListener("error", errorHandler);
      workerErrorHandlers.delete(workerId);
    }
  };

  const disarmIdleReap = (workerId: number | undefined): void => {
    if (workerId === undefined) return;
    const timer = idleTimers.get(workerId);
    if (timer === undefined) return;
    clearTimeout(timer);
    idleTimers.delete(workerId);
  };

  /** Arms the reap timer for a worker that just became idle. */
  const armIdleReap = (worker: Worker): void => {
    const workerId = getWorkerId(worker);
    if (workerId === undefined || idleTimeout === undefined) return;

    disarmIdleReap(workerId);
    idleTimers.set(
      workerId,
      setTimeout(() => {
        idleTimers.delete(workerId);
        retireWorker(worker);
      }, idleTimeout),
    );
  };

  const terminateWorkerNow = (worker: Worker): void => {
    const workerId = getWorkerId(worker);
    disarmIdleReap(workerId);
    detachWorker(worker);
    removeFromIdleWorkers(worker);
    if (workerId !== undefined) workers.delete(workerId);
    worker.terminate();
  };

  const createFinalizedActiveError = () =>
    new RunnerClosedError(`${name} finalized before the worker task completed`);
  const createFinalizedQueuedError = () =>
    new RunnerClosedError(`${name} finalized before a worker became available`);
  const createRunClosedError = () => new RunnerClosedError(`${name} is closed`);

  const finalizeGracefulClose = (): void => {
    if (lifecycle !== "closing" || isFinalized || admittedRuns > 0) return;

    isFinalized = true;
    const owned = [...workers.values()];
    workers.clear();
    idleWorkers.length = 0;
    idleTimers.forEach((timer) => clearTimeout(timer));
    idleTimers.clear();

    for (const worker of owned) {
      detachWorker(worker);
      worker.terminate();
    }

    workerMessageHandlers.clear();
    workerErrorHandlers.clear();
    releaseWorkerScript();
    resolveClose?.();
    resolveClose = null;
  };

  const retireWorker = (worker: Worker, error?: Error): void => {
    const workerId = getWorkerId(worker);
    if (
      workerId === undefined ||
      (!workers.has(workerId) &&
        !workerMessageHandlers.has(workerId) &&
        !workerErrorHandlers.has(workerId))
    ) {
      return;
    }

    terminateWorkerNow(worker);
    if (error) rejectWorkerTasks(workerId, error);
    serviceWorkerWaiters();
    finalizeGracefulClose();
  };

  const createWorker = (): Worker => {
    const workerId = ++nextWorkerId;
    const worker = createModuleWorker(getWorkerScriptUrl());
    const baseMessageHandler = createDefaultMessageHandler(pendingMessages);
    const messageHandler = codec
      ? (event: MessageEvent<WorkerProtocolMessage>) => {
          let decoded: WorkerProtocolMessage;
          try {
            decoded = decodeWithCodec<WorkerProtocolMessage>(codec, event.data);
          } catch (error) {
            retireWorker(worker, toError(error, `${name} message codec decode failed`));
            return;
          }
          baseMessageHandler({ data: decoded } as MessageEvent<WorkerProtocolMessage>);
        }
      : baseMessageHandler;
    const errorHandler = (event: ErrorEvent) => {
      const error =
        event.error instanceof Error
          ? event.error
          : new Error(event.message || `${name} worker failed`);
      retireWorker(worker, error);
    };

    worker.addEventListener("message", messageHandler);
    worker.addEventListener("error", errorHandler);
    (worker as any).__id = workerId;
    workerMessageHandlers.set(workerId, messageHandler);
    workerErrorHandlers.set(workerId, errorHandler);
    workers.set(workerId, worker);
    return worker;
  };

  const serviceWorkerWaiters = (): void => {
    while (workerWaiters.length > 0) {
      const waiter = takeNextWorkerWaiter();
      if (!waiter) return;

      const idleWorker = idleWorkers.shift();
      if (idleWorker) {
        disarmIdleReap(getWorkerId(idleWorker));
        waiter.resolve(idleWorker);
        continue;
      }

      if (maxWorkers === undefined || workers.size < maxWorkers) {
        try {
          waiter.resolve(createWorker());
        } catch (error) {
          waiter.reject(toError(error, `${name} worker creation failed`));
        }
        continue;
      }

      workerWaiters.unshift(waiter);
      return;
    }
  };

  const checkoutWorker = (signal?: AbortSignal): Worker | Promise<Worker> => {
    if (signal?.aborted) throw createAbortError(signal);
    if (lifecycle === "finalizing" || isFinalized) {
      throw createFinalizedQueuedError();
    }

    const idleWorker = idleWorkers.shift();
    if (idleWorker) {
      disarmIdleReap(getWorkerId(idleWorker));
      return idleWorker;
    }
    if (maxWorkers === undefined || workers.size < maxWorkers) {
      return createWorker();
    }

    return new Promise<Worker>((resolve, reject) => {
      const waiter = {
        signal,
        resolve: (worker: Worker) => {
          cleanupWorkerWaiter(waiter);
          resolve(worker);
        },
        reject: (error: Error) => {
          cleanupWorkerWaiter(waiter);
          reject(error);
        },
      } as (typeof workerWaiters)[number];

      if (signal) {
        waiter.abort = () => {
          const index = workerWaiters.indexOf(waiter);
          if (index < 0) return;
          workerWaiters.splice(index, 1);
          cleanupWorkerWaiter(waiter);
          reject(createAbortError(signal));
        };
        signal.addEventListener("abort", waiter.abort, { once: true });
      }

      workerWaiters.push(waiter);
    });
  };

  const checkinWorker = (worker: Worker): void => {
    const workerId = getWorkerId(worker);
    if (workerId === undefined || !workers.has(workerId)) return;

    if (lifecycle === "finalizing" || isFinalized) {
      retireWorker(worker);
      return;
    }

    const waiter = takeNextWorkerWaiter();
    if (waiter) {
      waiter.resolve(worker);
      return;
    }

    idleWorkers.push(worker);
    armIdleReap(worker);
  };

  const submitTask = (
    worker: Worker,
    data: T,
    signal?: AbortSignal,
    transferables: Transferable[] = [],
  ): Promise<R> => {
    if (signal?.aborted) return Promise.reject(createAbortError(signal));
    if (lifecycle === "finalizing" || isFinalized) {
      return Promise.reject(createFinalizedActiveError());
    }

    const workerId = getWorkerId(worker);
    if (workerId === undefined || !workers.has(workerId)) {
      return Promise.reject(
        isFinalized
          ? createFinalizedActiveError()
          : new Error("Worker not found or is not active"),
      );
    }

    const taskId = generateTaskId();
    return new Promise<R>((resolve, reject) => {
      let settled = false;
      const cleanupAbort = () => signal?.removeEventListener("abort", onAbort);
      const finishResolve = (value: R) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        resolve(value);
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        reject(error);
      };
      const onAbort = () => {
        if (settled) return;
        pendingMessages.delete(taskId);
        finishReject(createAbortError(signal));
        retireWorker(worker);
      };

      pendingMessages.set(taskId, {
        workerId,
        resolve: finishResolve,
        reject: finishReject,
      });
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const message = { workerId, taskId, payload: data, type: "task" };
        if (codec) {
          const encoded = encodeWithCodec(codec, message, transferables);
          if (encoded.transfer.length > 0) {
            worker.postMessage(encoded.payload, encoded.transfer);
          } else {
            worker.postMessage(encoded.payload);
          }
        } else {
          worker.postMessage(message, transferables);
        }
      } catch (error) {
        pendingMessages.delete(taskId);
        finishReject(toError(error, `${name} worker postMessage failed`));
        retireWorker(worker);
      }
    });
  };

  const run = async (value: T, control?: TaskRunControl): Promise<R> => {
    const { signal, transfer } = normalizeTaskRunControl(control);

    if (lifecycle === "closing") throw createRunClosedError();
    if (lifecycle === "finalizing" || isFinalized) {
      throw createFinalizedQueuedError();
    }

    admittedRuns += 1;
    try {
      const checkout = checkoutWorker(signal);
      const worker = checkout instanceof Promise ? await checkout : checkout;
      try {
        return await submitTask(worker, value, signal, transfer);
      } finally {
        checkinWorker(worker);
      }
    } finally {
      admittedRuns = Math.max(0, admittedRuns - 1);
      finalizeGracefulClose();
    }
  };

  const close = (): Promise<void> => {
    if (isFinalized || lifecycle === "finalizing") return Promise.resolve();
    if (closePromise) return closePromise;

    lifecycle = "closing";
    closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    finalizeGracefulClose();
    return closePromise;
  };

  const dispose = async (): Promise<void> => {
    if (isFinalized || lifecycle === "finalizing") return;

    lifecycle = "finalizing";
    isFinalized = true;

    pendingMessages.forEach(({ reject }) => {
      reject(createFinalizedActiveError());
    });
    pendingMessages.clear();
    rejectWorkerWaiters(createFinalizedQueuedError());

    const owned = [...workers.values()];
    workers.clear();
    idleWorkers.length = 0;
    idleTimers.forEach((timer) => clearTimeout(timer));
    idleTimers.clear();

    for (const worker of owned) {
      detachWorker(worker);
      worker.terminate();
    }

    workerMessageHandlers.clear();
    workerErrorHandlers.clear();
    releaseWorkerScript();

    resolveClose?.();
    resolveClose = null;
  };

  return {
    get size() {
      return workers.size;
    },
    run,
    close,
    dispose,
  };
}
