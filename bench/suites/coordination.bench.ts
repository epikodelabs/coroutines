import {
  background,
  barrier,
  channel,
  event,
  group,
  operation,
  otherwise,
  pipeline,
  receive,
  select,
  semaphore,
  waitGroup,
  withCancel,
  type Runnable,
} from '@epikodelabs/coroutines';
import { bench } from '../harness';

function registerChannelBenchmarks(): void {
  bench({
    group: 'channel',
    name: 'unbuffered handoff (capacity 0)',
    unit: 'message',
    initialOps: 64,
    maxOps: 500_000,
    fn: async (ops) => {
      const ch = channel<number>(0);
      let received = 0;
      const consumer = (async () => {
        while (received < ops) {
          const result = await ch.receive();
          if (!result.ok) break;
          received += 1;
        }
      })();

      for (let i = 0; i < ops; i += 1) {
        await ch.send(i);
      }
      ch.close();
      await consumer;
    },
  });

  bench({
    group: 'channel',
    name: 'buffered send/receive (capacity 64)',
    unit: 'message',
    initialOps: 64,
    maxOps: 500_000,
    fn: async (ops) => {
      const ch = channel<number>(64);
      let received = 0;
      const consumer = (async () => {
        while (received < ops) {
          const result = await ch.receive();
          if (!result.ok) break;
          received += 1;
        }
      })();

      for (let i = 0; i < ops; i += 1) {
        await ch.send(i);
      }
      ch.close();
      await consumer;
    },
  });

  bench({
    group: 'channel',
    name: 'synchronous trySend + tryReceive (capacity 64)',
    unit: 'message',
    initialOps: 4096,
    fn: (ops) => {
      const ch = channel<number>(64);
      for (let i = 0; i < ops; i += 1) {
        if (!ch.trySend(i)) {
          throw new Error('trySend unexpectedly rejected a value');
        }
        const result = ch.tryReceive();
        if (!result?.ok) {
          throw new Error('tryReceive did not return the sent value');
        }
      }
    },
  });

  bench({
    group: 'channel',
    name: 'buffered burst fill/drain (capacity 65536)',
    unit: 'message',
    note: 'fills and drains the whole buffer per batch; sensitive to queue shift cost',
    initialOps: 65536,
    maxOps: 4_000_000,
    fn: (ops) => {
      const capacity = 65536;
      const ch = channel<number>(capacity);
      let remaining = ops;
      while (remaining > 0) {
        const size = Math.min(remaining, capacity);
        remaining -= size;
        for (let i = 0; i < size; i += 1) {
          if (!ch.trySend(i)) throw new Error('trySend rejected a buffered value');
        }
        for (let i = 0; i < size; i += 1) {
          const result = ch.tryReceive();
          if (!result?.ok) throw new Error('tryReceive missed a buffered value');
        }
      }
    },
  });
}

function registerSelectBenchmarks(): void {
  bench({
    group: 'select',
    name: '2 ready receive cases',
    unit: 'select',
    initialOps: 1024,
    fn: async (ops) => {
      const even = channel<number>(1);
      const odd = channel<number>(1);
      let total = 0;

      for (let i = 0; i < ops; i += 1) {
        const target = i % 2 === 0 ? even : odd;
        target.trySend(i);
        const result = await select<number>([receive(even, 'even'), receive(odd, 'odd')]);
        if (result.value !== undefined) total += result.value;
      }

      if (total < 0) throw new Error('unreachable');
    },
  });

  bench({
    group: 'select',
    name: 'single ready receive case',
    unit: 'select',
    initialOps: 1024,
    fn: async (ops) => {
      const ch = channel<number>(1);
      let total = 0;

      for (let i = 0; i < ops; i += 1) {
        ch.trySend(i);
        const result = await select<number>([receive(ch, 'only')]);
        if (result.value !== undefined) total += result.value;
      }

      if (total < 0) throw new Error('unreachable');
    },
  });

  bench({
    group: 'select',
    name: 'async operation case (resolved promise)',
    unit: 'select',
    initialOps: 512,
    fn: async (ops) => {
      for (let i = 0; i < ops; i += 1) {
        const result = await select<number>([operation(() => Promise.resolve(i), 'op')]);
        if (result.name !== 'op') {
          throw new Error('unexpected select winner');
        }
      }
    },
  });

  bench({
    group: 'select',
    name: 'default branch only',
    unit: 'select',
    initialOps: 1024,
    fn: async (ops) => {
      let total = 0;
      for (let i = 0; i < ops; i += 1) {
        const result = await select<number>([otherwise('idle')]);
        if (result.name === 'idle') total += 1;
      }
      if (total < 0) throw new Error('unreachable');
    },
  });
}

function registerSemaphoreBenchmarks(): void {
  bench({
    group: 'semaphore',
    name: 'uncontended acquire/release',
    unit: 'acquire',
    initialOps: 4096,
    maxOps: 5_000_000,
    fn: async (ops) => {
      const sem = semaphore(1);
      for (let i = 0; i < ops; i += 1) {
        const release = await sem.acquire();
        release();
      }
    },
  });

  bench({
    group: 'semaphore',
    name: 'contended acquire/release (capacity 4, 16 callers)',
    unit: 'acquire',
    initialOps: 1024,
    maxOps: 2_000_000,
    fn: async (ops) => {
      const sem = semaphore(4);
      let next = 0;

      const caller = async () => {
        for (;;) {
          const index = next;
          next += 1;
          if (index >= ops) return;
          const release = await sem.acquire();
          release();
        }
      };

      const callers: Promise<void>[] = [];
      for (let i = 0; i < 16; i += 1) callers.push(caller());
      await Promise.all(callers);
    },
  });
}

function registerSynchronizationBenchmarks(): void {
  bench({
    group: 'waitGroup',
    name: 'add / wait / done cycle',
    unit: 'cycle',
    initialOps: 4096,
    maxOps: 5_000_000,
    fn: async (ops) => {
      const wg = waitGroup();
      for (let i = 0; i < ops; i += 1) {
        wg.add();
        const waiting = wg.wait();
        wg.done();
        await waiting;
      }
    },
  });

  bench({
    group: 'event',
    name: 'clear / wait / set cycle',
    unit: 'cycle',
    initialOps: 4096,
    maxOps: 5_000_000,
    fn: async (ops) => {
      const ev = event();
      for (let i = 0; i < ops; i += 1) {
        ev.clear();
        const waiting = ev.wait();
        ev.set();
        await waiting;
      }
    },
  });

  bench({
    group: 'barrier',
    name: '4 participants per generation',
    unit: 'arrival',
    initialOps: 256,
    maxOps: 2_000_000,
    fn: async (ops) => {
      const b = barrier(4);
      const generations = Math.floor(ops / 4);
      for (let i = 0; i < generations; i += 1) {
        await Promise.all([b.wait(), b.wait(), b.wait(), b.wait()]);
      }
    },
  });
}

function registerGroupBenchmarks(): void {
  bench({
    group: 'group',
    name: 'spawn + wait (sync children)',
    unit: 'child',
    initialOps: 1024,
    maxOps: 2_000_000,
    fn: async (ops) => {
      const work = group();
      const pending = new Array<Promise<number>>(ops);
      for (let i = 0; i < ops; i += 1) {
        pending[i] = work.spawn(() => i);
      }
      await work.wait();
      await Promise.all(pending);
    },
  });

  bench({
    group: 'group',
    name: 'bounded steady state (concurrency 8, one microtask each)',
    unit: 'child',
    initialOps: 1024,
    maxOps: 2_000_000,
    fn: async (ops) => {
      const work = group({ concurrency: 8 });
      let next = 0;

      const worker = async () => {
        for (;;) {
          const index = next;
          next += 1;
          if (index >= ops) return;
          await work.spawn(async () => {
            await Promise.resolve();
          });
        }
      };

      const workers: Promise<void>[] = [];
      for (let i = 0; i < 8; i += 1) workers.push(worker());
      await Promise.all(workers);
      await work.wait();
    },
  });

  bench({
    group: 'group',
    name: 'bounded queued batch (concurrency 8, one microtask each)',
    unit: 'child',
    note: 'runs in fixed 4096-child batches spawned upfront; per-op cost grows with queue length',
    initialOps: 4096,
    maxOps: 2_000_000,
    fn: async (ops) => {
      const batchSize = 4096;
      let remaining = ops;
      while (remaining > 0) {
        const size = Math.min(remaining, batchSize);
        remaining -= size;
        const work = group({ concurrency: 8 });
        const pending = new Array<Promise<void>>(size);
        for (let i = 0; i < size; i += 1) {
          pending[i] = work.spawn(async () => {
            await Promise.resolve();
          });
        }
        await work.wait();
        await Promise.all(pending);
      }
    },
  });

  bench({
    group: 'group',
    name: 'bounded queued batch 32768 (concurrency 8)',
    unit: 'child',
    note: 'large upfront queue; exposed quadratic Array.shift cost before the queue refactor',
    initialOps: 32768,
    maxOps: 4_000_000,
    fn: async (ops) => {
      const batchSize = 32768;
      let remaining = ops;
      while (remaining > 0) {
        const size = Math.min(remaining, batchSize);
        remaining -= size;
        const work = group({ concurrency: 8 });
        const pending = new Array<Promise<void>>(size);
        for (let i = 0; i < size; i += 1) {
          pending[i] = work.spawn(async () => {
            await Promise.resolve();
          });
        }
        await work.wait();
        await Promise.all(pending);
      }
    },
  });
}

function registerContextBenchmark(): void {
  bench({
    group: 'context',
    name: 'withCancel create + cancel (one abort listener)',
    unit: 'context',
    initialOps: 4096,
    maxOps: 5_000_000,
    fn: (ops) => {
      for (let i = 0; i < ops; i += 1) {
        const [ctx, cancel] = withCancel(background());
        ctx.signal.addEventListener('abort', () => {}, { once: true });
        cancel();
      }
    },
  });
}

function registerPipelineBenchmark(): void {
  const step = (delta: number): Runnable<number, number> => ({
    run: (value) => Promise.resolve(value + delta),
  });
  const chain = pipeline(step(1), step(2), step(3));

  bench({
    group: 'pipeline',
    name: '3 main-thread steps (sequential)',
    unit: 'run',
    initialOps: 1024,
    maxOps: 2_000_000,
    fn: async (ops) => {
      let value = 0;
      for (let i = 0; i < ops; i += 1) {
        value = await chain.run(value);
      }
      if (value < 0) throw new Error('unreachable');
    },
  });
}

export function registerCoordinationBenchmarks(): void {
  registerChannelBenchmarks();
  registerSelectBenchmarks();
  registerSemaphoreBenchmarks();
  registerSynchronizationBenchmarks();
  registerGroupBenchmarks();
  registerContextBenchmark();
  registerPipelineBenchmark();
}
