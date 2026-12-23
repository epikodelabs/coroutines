import {
  compose,
  coroutine,
  group,
  pipeline,
  type Executor,
  type Pipeline,
  type TaskGroup,
} from '@epikodelabs/coroutines';
import { bench } from '../harness';

const tinyTask = coroutine<number, number>(function (value) {
  return value + 1;
});

const addOne = coroutine<number, number>(function (value) {
  return value + 1;
});

const triple = coroutine<number, number>(function (value) {
  return value * 3;
});

const minusOne = coroutine<number, number>(function (value) {
  return value - 1;
});

const fusedChain = compose(addOne, triple, minusOne);

const echoClone = coroutine<ArrayBuffer, ArrayBuffer>(function (buffer) {
  return buffer;
});

const echoTransfer = coroutine<ArrayBuffer, ArrayBuffer>(function (buffer, utils) {
  return utils.transfer(buffer, buffer);
});

type CpuInput = { seed: number; rounds: number };

const cpuTask = coroutine<CpuInput, number>(function (data) {
  let acc = data.seed;
  for (let i = 0; i < data.rounds; i += 1) {
    acc = (Math.imul(acc, 1664525) + 1013904223) | 0;
    acc ^= acc >>> 15;
  }
  return acc;
});

/** Exact main-thread mirror of the CPU task loop, used for calibration and baseline. */
function busyWork(seed: number, rounds: number): number {
  let acc = seed;
  for (let i = 0; i < rounds; i += 1) {
    acc = (Math.imul(acc, 1664525) + 1013904223) | 0;
    acc ^= acc >>> 15;
  }
  return acc;
}

function calibrateCpuRounds(targetMs: number): { rounds: number; measuredMs: number } {
  let rounds = 100_000;
  let measuredMs = 0;

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const t0 = performance.now();
    busyWork(1, rounds);
    measuredMs = performance.now() - t0;
    if (measuredMs >= targetMs) break;
    rounds *= 2;
  }

  return { rounds, measuredMs };
}

function registerColdStartBenchmark(): void {
  bench({
    group: 'coroutine / worker',
    name: 'cold start: fresh executor, first run, settle',
    unit: 'startup',
    initialOps: 1,
    maxOps: 32,
    fn: async (ops) => {
      for (let i = 0; i < ops; i += 1) {
        const work = group();
        const executor = work.executor(tinyTask);
        const result = await executor.run(i);
        if (result !== i + 1) {
          throw new Error(`unexpected coroutine result: ${result}`);
        }
        await work.settle();
      }
    },
  });
}

function registerRoundTripBenchmark(): void {
  let pool: TaskGroup | undefined;
  let executor: Executor<number, number> | undefined;

  bench({
    group: 'coroutine / worker',
    name: 'warm round-trip: sequential run (tiny task)',
    unit: 'run',
    initialOps: 16,
    maxOps: 50_000,
    setup: async () => {
      pool = group();
      executor = pool.executor(tinyTask);
      await executor.run(0);
    },
    teardown: async () => {
      await pool?.settle();
    },
    fn: async (ops) => {
      const active = executor!;
      for (let i = 0; i < ops; i += 1) {
        await active.run(i);
      }
    },
  });
}

function registerParallelTaskBenchmark(workers: number): void {
  let pool: TaskGroup | undefined;
  let executor: Executor<number, number> | undefined;

  bench({
    group: 'coroutine / worker',
    name: `parallel tiny tasks (${workers} worker${workers === 1 ? '' : 's'})`,
    unit: 'task',
    initialOps: 64,
    maxOps: 50_000,
    setup: async () => {
      pool = group();
      executor = pool.executor(tinyTask, { maxWorkers: workers });
      await executor.run(0);
    },
    teardown: async () => {
      await pool?.settle();
    },
    fn: async (ops) => {
      const active = executor!;
      const pending = new Array<Promise<number>>(ops);
      for (let i = 0; i < ops; i += 1) {
        pending[i] = active.run(i);
      }
      await Promise.all(pending);
    },
  });
}

function registerPayloadBenchmark(label: string, bytes: number, mode: 'clone' | 'transfer'): void {
  let pool: TaskGroup | undefined;
  let executor: Executor<ArrayBuffer, ArrayBuffer> | undefined;
  let buffer: ArrayBuffer | undefined;

  if (mode === 'clone') {
    bench({
      group: 'coroutine / worker payload',
      name: `${label} echo, structured clone`,
      unit: 'round-trip',
      bytesPerUnit: bytes * 2,
      note: 'payload copied by structured clone in both directions',
      initialOps: 1,
      maxOps: 1024,
      setup: async () => {
        pool = group();
        executor = pool.executor(echoClone);
        buffer = new ArrayBuffer(bytes);
        await executor.run(buffer);
      },
      teardown: async () => {
        await pool?.settle();
      },
      fn: async (ops) => {
        const active = executor!;
        const source = buffer!;
        for (let i = 0; i < ops; i += 1) {
          const result = await active.run(source);
          if (result.byteLength !== bytes) {
            throw new Error(`unexpected payload size: ${result.byteLength}`);
          }
        }
      },
    });
    return;
  }

  bench({
    group: 'coroutine / worker payload',
    name: `${label} echo, transferable`,
    unit: 'round-trip',
    bytesPerUnit: bytes * 2,
    note: 'ownership moved in both directions; bytes are nominal payload, not copied',
    initialOps: 1,
    maxOps: 4096,
    setup: async () => {
      pool = group();
      executor = pool.executor(echoTransfer);
      let owned = new ArrayBuffer(bytes);
      owned = await executor.run(owned, { transfer: [owned] });
      buffer = owned;
    },
    teardown: async () => {
      await pool?.settle();
    },
    fn: async (ops) => {
      const active = executor!;
      let owned = buffer!;
      for (let i = 0; i < ops; i += 1) {
        owned = await active.run(owned, { transfer: [owned] });
        if (owned.byteLength !== bytes) {
          throw new Error(`unexpected payload size: ${owned.byteLength}`);
        }
      }
      buffer = owned;
    },
  });
}

function registerCpuBenchmarks(): void {
  const { rounds, measuredMs } = calibrateCpuRounds(2);
  const cores = Math.max(1, Math.min(8, navigator.hardwareConcurrency || 4));
  const poolSizes = [...new Set([1, 2, 4, cores])].sort((a, b) => a - b);
  const groupName = `worker pool / CPU task (~${measuredMs.toFixed(1)} ms on main thread)`;

  bench({
    group: groupName,
    name: 'main-thread baseline (sequential, no worker)',
    unit: 'task',
    initialOps: 4,
    maxOps: 10_000,
    fn: (ops) => {
      let acc = 0;
      for (let i = 0; i < ops; i += 1) {
        acc ^= busyWork(i, rounds);
      }
      if (acc === 0x7fffffff) throw new Error('unreachable');
    },
  });

  for (const workers of poolSizes) {
    let pool: TaskGroup | undefined;
    let executor: Executor<CpuInput, number> | undefined;

    bench({
      group: groupName,
      name: `${workers} worker${workers === 1 ? '' : 's'} (all tasks submitted concurrently)`,
      unit: 'task',
      initialOps: 4,
      maxOps: 20_000,
      setup: async () => {
        pool = group();
        executor = pool.executor(cpuTask, { maxWorkers: workers });
        await executor.run({ seed: 7, rounds });
      },
      teardown: async () => {
        await pool?.settle();
      },
      fn: async (ops) => {
        const active = executor!;
        const pending = new Array<Promise<number>>(ops);
        for (let i = 0; i < ops; i += 1) {
          pending[i] = active.run({ seed: i, rounds });
        }
        await Promise.all(pending);
      },
    });
  }
}

function registerComposeBenchmarks(): void {
  let fusedPool: TaskGroup | undefined;
  let fusedExecutor: Executor<number, number> | undefined;

  bench({
    group: 'compose / pipeline',
    name: 'compose: 3 fused stages (one worker task)',
    unit: 'run',
    initialOps: 16,
    maxOps: 50_000,
    setup: async () => {
      fusedPool = group();
      fusedExecutor = fusedPool.executor(fusedChain);
      await fusedExecutor.run(1);
    },
    teardown: async () => {
      await fusedPool?.settle();
    },
    fn: async (ops) => {
      const active = fusedExecutor!;
      for (let i = 0; i < ops; i += 1) {
        await active.run(i);
      }
    },
  });

  let pipelinePool: TaskGroup | undefined;
  let chain: Pipeline<number, number> | undefined;

  bench({
    group: 'compose / pipeline',
    name: 'pipeline: 3 separate executors (three worker trips)',
    unit: 'run',
    initialOps: 16,
    maxOps: 20_000,
    setup: async () => {
      pipelinePool = group();
      const first: Executor<number, number> = pipelinePool.executor(addOne);
      const second: Executor<number, number> = pipelinePool.executor(triple);
      const third: Executor<number, number> = pipelinePool.executor(minusOne);
      chain = pipeline(first, second, third);
      await chain.run(1);
    },
    teardown: async () => {
      await pipelinePool?.settle();
    },
    fn: async (ops) => {
      const active = chain!;
      for (let i = 0; i < ops; i += 1) {
        await active.run(i);
      }
    },
  });
}

export function registerCoroutineBenchmarks(): void {
  registerColdStartBenchmark();
  registerRoundTripBenchmark();

  const cores = Math.max(1, Math.min(8, navigator.hardwareConcurrency || 4));
  registerParallelTaskBenchmark(cores);

  registerPayloadBenchmark('1 MiB', 1024 * 1024, 'clone');
  registerPayloadBenchmark('1 MiB', 1024 * 1024, 'transfer');
  registerPayloadBenchmark('8 MiB', 8 * 1024 * 1024, 'clone');
  registerPayloadBenchmark('8 MiB', 8 * 1024 * 1024, 'transfer');

  registerCpuBenchmarks();
  registerComposeBenchmarks();
}
