import { actor, main, type Actor } from '@epikodelabs/coroutines';
import { bench } from '../harness';

type CounterMessage = {
  kind?: string;
  topic?: string;
  payload?: unknown;
};

type FrameNode = { id: number; text: string };
type Frame = { type: 'frame'; seq: number; nodes: FrameNode[] };

function buildFrame(): Frame {
  const nodes: FrameNode[] = [];
  for (let i = 0; i < 64; i += 1) {
    nodes.push({ id: i, text: `node-${i}` });
  }
  return { type: 'frame', seq: 0, nodes };
}

function counterBehavior(message: CounterMessage, state: number): number {
  if (message && message.kind === 'actor-bus' && message.topic === 'inc') {
    const amount = typeof message.payload === 'number' ? message.payload : 0;
    return state + amount;
  }
  return state;
}

function frameBehavior(message: CounterMessage, state: number): number {
  if (message && message.kind === 'actor-bus') {
    if (message.topic === 'frame') return state + 1;
    if (message.topic === 'inc') {
      return state + (typeof message.payload === 'number' ? message.payload : 0);
    }
  }
  return state;
}

function frameProducerBehavior(message: CounterMessage, state: number, utils: any): number {
  if (message?.kind === 'actor-bus' && message.topic === 'render') {
    const count = typeof message.payload === 'number' ? message.payload : 0;
    const payload = {
      type: 'frame',
      seq: 0,
      nodes: [] as Array<{ id: number; text: string }>,
    };
    for (let i = 0; i < 64; i += 1) {
      payload.nodes.push({ id: i, text: `node-${i}` });
    }
    for (let i = 0; i < count; i += 1) {
      utils.outbox.send('main', 'frame', payload);
    }
    utils.outbox.send('main', 'frames-done', count);
  }
  return state;
}

let actorSequence = 0;

function nextActorName(kind: string): string {
  actorSequence += 1;
  return `bench-${kind}-${actorSequence}`;
}

function registerColdStartBenchmark(): void {
  bench({
    group: 'actor / worker',
    name: 'cold start: create, first request, stop',
    unit: 'startup',
    initialOps: 1,
    maxOps: 16,
    fn: async (ops) => {
      for (let i = 0; i < ops; i += 1) {
        const counter = actor(nextActorName('cold'), counterBehavior, 0);
        const value = await main.outbox.request<number, number>(counter, 'inc', 1);
        if (value !== 1) {
          throw new Error(`unexpected actor state: ${value}`);
        }
        await main.outbox.stop(counter);
      }
    },
  });
}

function registerRoundTripBenchmark(): void {
  let counter: Actor | undefined;

  bench({
    group: 'actor / worker',
    name: 'warm round-trip: sequential request',
    unit: 'request',
    initialOps: 16,
    maxOps: 50_000,
    setup: async () => {
      counter = actor(nextActorName('warm'), counterBehavior, 0);
      await main.outbox.request<number, number>(counter, 'inc', 1);
    },
    teardown: async () => {
      if (counter) await main.outbox.stop(counter);
    },
    fn: async (ops) => {
      const target = counter!;
      for (let i = 0; i < ops; i += 1) {
        const value = await main.outbox.request<number, number>(target, 'inc', 1);
        if (typeof value !== 'number') {
          throw new Error('unexpected actor response');
        }
      }
    },
  });
}

function registerPipelinedRequestsBenchmark(): void {
  let counter: Actor | undefined;

  bench({
    group: 'actor / worker',
    name: 'pipelined requests (all in flight)',
    unit: 'request',
    initialOps: 32,
    maxOps: 100_000,
    setup: async () => {
      counter = actor(nextActorName('pipelined'), counterBehavior, 0);
      await main.outbox.request<number, number>(counter, 'inc', 0);
    },
    teardown: async () => {
      if (counter) await main.outbox.stop(counter);
    },
    fn: async (ops) => {
      const target = counter!;
      const pending = new Array<Promise<number>>(ops);
      for (let i = 0; i < ops; i += 1) {
        pending[i] = main.outbox.request<number, number>(target, 'inc', 1);
      }
      await Promise.all(pending);
    },
  });
}

function registerOneWaySendBenchmark(): void {
  let counter: Actor | undefined;

  bench({
    group: 'actor / worker',
    name: 'one-way sends (barrier-synced)',
    unit: 'message',
    initialOps: 256,
    maxOps: 200_000,
    setup: async () => {
      counter = actor(nextActorName('send'), counterBehavior, 0);
      await main.outbox.request<number, number>(counter, 'inc', 0);
    },
    teardown: async () => {
      if (counter) await main.outbox.stop(counter);
    },
    fn: async (ops) => {
      const target = counter!;
      const before = await main.outbox.request<number, number>(target, 'inc', 0);
      for (let i = 0; i < ops; i += 1) {
        main.outbox.send(target, 'inc', 1);
      }
      const after = await main.outbox.request<number, number>(target, 'inc', 0);
      if (after - before !== ops) {
        throw new Error(`actor processed ${after - before} of ${ops} sends`);
      }
    },
  });
}

function registerBusBenchmarks(): void {
  let unsubscribe: (() => void) | undefined;
  let received = 0;
  const frame = buildFrame();

  bench({
    group: 'actor bus / dispatch',
    name: 'publish frame to 1 sync subscriber (no actors)',
    unit: 'frame',
    note: 'isolates bus notification path with no worker targets registered',
    initialOps: 1024,
    maxOps: 2_000_000,
    setup: () => {
      received = 0;
      unsubscribe = main.inbox.subscribe((message) => {
        if (message.topic === 'frame') received += 1;
      });
    },
    teardown: () => {
      unsubscribe?.();
      unsubscribe = undefined;
    },
    fn: (ops) => {
      const before = received;
      for (let i = 0; i < ops; i += 1) {
        main.outbox.publish('frame', frame);
      }
      if (received - before !== ops) {
        throw new Error(`subscriber saw ${received - before} of ${ops} publishes`);
      }
    },
  });

  bench({
    group: 'actor bus / dispatch',
    name: "send frame to 'main' with 1 sync subscriber",
    unit: 'frame',
    note: 'isolates targeted bus routing and notification',
    initialOps: 1024,
    maxOps: 2_000_000,
    setup: () => {
      received = 0;
      unsubscribe = main.inbox.subscribe((message) => {
        if (message.topic === 'frame') received += 1;
      });
    },
    teardown: () => {
      unsubscribe?.();
      unsubscribe = undefined;
    },
    fn: (ops) => {
      const before = received;
      for (let i = 0; i < ops; i += 1) {
        main.outbox.send('main', 'frame', frame);
      }
      if (received - before !== ops) {
        throw new Error(`subscriber saw ${received - before} of ${ops} sends`);
      }
    },
  });

  let counter: Actor | undefined;
  bench({
    group: 'actor bus / dispatch',
    name: 'main → actor: frame sends (barrier-synced)',
    unit: 'frame',
    note: '64-node vdom-style frame payload, one-way, barrier request confirms delivery',
    initialOps: 64,
    maxOps: 100_000,
    setup: async () => {
      counter = actor(nextActorName('bus-frames'), frameBehavior, 0);
      await main.outbox.request<number, number>(counter, 'inc', 0);
    },
    teardown: async () => {
      if (counter) await main.outbox.stop(counter);
      counter = undefined;
    },
    fn: async (ops) => {
      const target = counter!;
      const before = await main.outbox.request<number, number>(target, 'inc', 0);
      for (let i = 0; i < ops; i += 1) {
        main.outbox.send(target, 'frame', frame);
      }
      const after = await main.outbox.request<number, number>(target, 'inc', 0);
      if (after - before !== ops) {
        throw new Error(`actor processed ${after - before} of ${ops} frames`);
      }
    },
  });

  let producer: Actor | undefined;
  let doneResolver: (() => void) | undefined;
  bench({
    group: 'actor bus / dispatch',
    name: 'actor → main: frame sends to 1 sync subscriber (barrier-synced)',
    unit: 'frame',
    note: 'worker-produced 64-node vdom-style frames cross the bus to a main subscriber',
    initialOps: 16,
    maxOps: 50_000,
    setup: async () => {
      received = 0;
      unsubscribe = main.inbox.subscribe((message) => {
        if (message.topic === 'frame') {
          received += 1;
        } else if (message.topic === 'frames-done') {
          doneResolver?.();
          doneResolver = undefined;
        }
      });
      producer = actor(nextActorName('bus-producer'), frameProducerBehavior, 0);
      await main.outbox.request<number, number>(producer, 'inc', 0);
    },
    teardown: async () => {
      unsubscribe?.();
      unsubscribe = undefined;
      doneResolver = undefined;
      if (producer) await main.outbox.stop(producer);
      producer = undefined;
    },
    fn: async (ops) => {
      const target = producer!;
      const completed = new Promise<void>((resolve) => {
        doneResolver = resolve;
      });
      main.outbox.send(target, 'render', ops);
      await completed;
      if (received < 0) throw new Error('unreachable');
    },
  });
}

export function registerActorBenchmarks(): void {
  registerColdStartBenchmark();
  registerRoundTripBenchmark();
  registerPipelinedRequestsBenchmark();
  registerOneWaySendBenchmark();
  registerBusBenchmarks();
}
