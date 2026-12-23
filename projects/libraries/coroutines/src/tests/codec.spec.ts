import {
  actor,
  compose,
  coroutine,
  group,
  main,
  type ActorBusMessage,
  type MessageCodec,
} from "../public-api";
import { idescribe } from "./env";

const jsonCodec: MessageCodec = {
  name: "json",
  encode(message) {
    return { payload: JSON.stringify(message) };
  },
  decode(payload) {
    return typeof payload === "string" ? JSON.parse(payload) : payload;
  },
};

const binaryWorkerSource = `
export function encode(message) {
  return new TextEncoder().encode(JSON.stringify(message));
}
export function decode(payload) {
  return JSON.parse(new TextDecoder().decode(payload));
}
`;

const binaryCodec: MessageCodec = {
  name: "binary-json",
  encode(message) {
    const payload = new TextEncoder().encode(JSON.stringify(message));
    return { payload, transfer: [payload.buffer as ArrayBuffer] };
  },
  decode(payload) {
    return JSON.parse(new TextDecoder().decode(payload as Uint8Array | ArrayBuffer));
  },
  worker: { source: binaryWorkerSource, raw: true },
};

describe("message codec validation", () => {
  it("rejects invalid codec shapes", () => {
    const def = coroutine((value: number) => value + 1);
    const pool = group();

    expect(() =>
      pool.executor(def, { codec: {} as unknown as MessageCodec }),
    ).toThrowError(TypeError);
    expect(() =>
      pool.executor(def, {
        codec: {
          encode: (value) => ({ payload: value }),
          decode: (payload) => payload,
          worker: {} as never,
        },
      }),
    ).toThrowError(TypeError);
  });
});

idescribe("message codec", () => {
  let actorSequence = 0;
  const nextActorName = (label: string) => `codec-${label}-${++actorSequence}`;
  const pause = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
      }
      await pause(5);
    }
  };

  it("round-trips coroutine inputs and outputs through a self-contained codec", async () => {
    const add = coroutine<{ a: number; b: number }, { sum: number }>(function (data) {
      return { sum: data.a + data.b };
    });
    const pool = group();
    const executor = pool.executor(add, { codec: jsonCodec });

    try {
      expect(await executor.run({ a: 2, b: 3 })).toEqual({ sum: 5 });
      expect(await executor.run({ a: -7, b: 10 })).toEqual({ sum: 3 });
    } finally {
      await pool.settle();
    }
  });

  it("round-trips composed coroutine stages through a codec", async () => {
    const plusOne = coroutine<number, number>(function (value) {
      return value + 1;
    });
    const double = coroutine<number, number>(function (value) {
      return value * 2;
    });
    const composed = compose(plusOne, double);
    const pool = group();
    const executor = pool.executor(composed, { codec: binaryCodec });

    try {
      expect(await executor.run(5)).toBe(12);
    } finally {
      await pool.settle();
    }
  });

  it("round-trips coroutine traffic through a raw binary worker module with transfers", async () => {
    const double = coroutine<number, number>(function (value) {
      return value * 2;
    });
    const pool = group();
    const executor = pool.executor(double, { codec: binaryCodec });

    try {
      expect(await executor.run(21)).toBe(42);
      expect(await executor.run(0)).toBe(0);
    } finally {
      await pool.settle();
    }
  });

  it("round-trips actor requests, state, and outbox notifications through a codec", async () => {
    const seen: ActorBusMessage[] = [];
    const name = nextActorName("actor");
    const counter = actor(
      name,
      function (message: any, state: number, utils: any) {
        if (message && message.kind === "actor-bus") {
          if (message.topic === "inc") {
            return state + (typeof message.payload === "number" ? message.payload : 0);
          }
          if (message.topic === "echo") {
            utils.outbox.send("main", "echoed", message.payload);
          }
        }
        return state;
      },
      0,
      { codec: binaryCodec },
    );

    const unsubscribe = main.inbox.subscribe((message) => {
      if (message.to === "main" && message.topic === "echoed") {
        seen.push(message);
      }
    });

    try {
      expect(await main.outbox.request<number, number>(counter, "inc", 5)).toBe(5);
      expect(await main.outbox.request<number, number>(counter, "inc", 2)).toBe(7);

      main.outbox.send(counter, "echo", { nested: { values: [1, 2, 3] } });
      await pause(30);
      expect(seen.length).toBe(1);
      expect(seen[0].payload).toEqual({ nested: { values: [1, 2, 3] } });
      expect(seen[0].from).toBe(name);
    } finally {
      unsubscribe();
      await main.outbox.stop(counter);
    }
  });

  it("supports different codecs for actor-to-actor bus delivery", async () => {
    const receiverName = "codec-relay-receiver";
    const senderName = "codec-relay-sender";

    const receiver = actor(
      receiverName,
      function (message: any, state: number, utils: any) {
        if (message && message.kind === "actor-bus" && message.topic === "relay") {
          utils.outbox.send("main", "relayed", message.payload);
        }
        return state;
      },
      0,
      { codec: jsonCodec },
    );

    const sender = actor(
      senderName,
      function (message: any, state: number, utils: any) {
        if (message && message.kind === "actor-bus" && message.topic === "relay") {
          utils.outbox.send("codec-relay-receiver", "relay", message.payload);
        }
        return state;
      },
      0,
      { codec: binaryCodec },
    );

    const seen: unknown[] = [];
    const unsubscribe = main.inbox.subscribe((message) => {
      if (message.to === "main" && message.topic === "relayed") {
        seen.push(message.payload);
      }
    });

    try {
      expect(await main.outbox.request<number, number>(receiver, "ping", 0)).toBe(0);
      expect(await main.outbox.request<number, number>(sender, "ping", 0)).toBe(0);
      main.outbox.send(sender, "relay", { cross: true, items: [1, 2] });
      await waitFor(() => seen.length >= 1);
      expect(seen).toEqual([{ cross: true, items: [1, 2] }]);
    } finally {
      unsubscribe();
      await Promise.all([main.outbox.stop(sender), main.outbox.stop(receiver)]);
    }
  });
});
