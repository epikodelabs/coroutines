import { createAbortError } from "./context";
import { Queue } from "./queue";
import type {
    ChannelSelectInternals,
    SelectCaseMeta,
    SelectOutcome,
    SelectRegistration,
} from "./select";

/**
 * Thrown when sending to or receiving from a closed channel.
 */
export class ChannelClosedError extends Error {
  constructor(message = "channel is closed") {
    super(message);
    this.name = "ChannelClosedError";
  }
}

/**
 * Result of a channel receive operation.
 * `ok: true` when a value was available, `ok: false` when the channel is closed and empty.
 */
export type ReceiveResult<T> =
  | { ok: true; value: T }
  | { ok: false; value: undefined };

/**
 * Internal symbol used by `select(...)` to access atomic wait-list hooks on a channel.
 *
 * This is exported so `select.ts` can coordinate with the channel implementation,
 * but it is not part of the normal end-user API surface.
 *
 * @internal
 */
export const CHANNEL_INTERNALS = Symbol("coroutines.channelInternals");

type WaitingReceiver<T> = {
  resolve: (result: ReceiveResult<T>) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  abort?: () => void;
  select?: {
    registration: SelectRegistration<T>;
    meta: SelectCaseMeta;
  };
  prev?: WaitingReceiver<T> | null;
  next?: WaitingReceiver<T> | null;
  linked?: boolean;
};

type WaitingSender<T> = {
  value: T;
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  abort?: () => void;
  select?: {
    registration: SelectRegistration<T>;
    meta: SelectCaseMeta;
  };
  prev?: WaitingSender<T> | null;
  next?: WaitingSender<T> | null;
  linked?: boolean;
};

type SelectableChannel<T> = Channel<T> & {
  [CHANNEL_INTERNALS]: ChannelSelectInternals<T>;
};

/**
 * An async channel for passing values between concurrent operations.
 *
 * - `capacity = 0` creates an unbuffered channel (send blocks until receive is ready).
 * - `capacity > 0` creates a buffered channel (send succeeds while buffer has space).
 *
 * Channels are async iterables; use `for await...of` to consume values until closed.
 */
export type Channel<T> = AsyncIterable<T> & {
  /** Maximum number of values that can be buffered. */
  readonly capacity: number;
  /** Current number of buffered values. */
  readonly size: number;
  /** Whether the channel has been closed. */
  readonly closed: boolean;
  /** Sends a value. Blocks if the channel is unbuffered and no receiver is waiting, or if the buffer is full. Rejects if the channel is closed. */
  send(value: T, signal?: AbortSignal): Promise<void>;
  /** Receives one channel result. `ok: false` means the channel is closed and drained. */
  receive(signal?: AbortSignal): Promise<ReceiveResult<T>>;
  /** Non-blocking send. Returns `true` if the value was accepted immediately. */
  trySend(value: T): boolean;
  /** Non-blocking receive. Returns the result immediately, or `undefined` if nothing is available. */
  tryReceive(): ReceiveResult<T> | undefined;
  /** Closes the channel. Pending receivers resolve with `{ ok: false }`; pending senders reject. */
  close(): void;
};

/**
 * Creates a new async channel with the given buffer capacity.
 *
 * @param capacity - Buffer size. `0` means unbuffered (hand-off semantics). Must be a non-negative integer.
 * @returns A new channel.
 */
export function channel<T>(capacity = 0): Channel<T> {
  if (!Number.isInteger(capacity) || capacity < 0) {
    throw new RangeError("channel capacity must be a non-negative integer");
  }

  const buffer = new Queue<T>();
  let isClosed = false;

  let receiverHead: WaitingReceiver<T> | null = null;
  let receiverTail: WaitingReceiver<T> | null = null;
  let receiverCount = 0;
  let senderHead: WaitingSender<T> | null = null;
  let senderTail: WaitingSender<T> | null = null;
  let senderCount = 0;

  const cleanupReceiver = (receiver: WaitingReceiver<T>) => {
    if (receiver.signal && receiver.abort) {
      receiver.signal.removeEventListener("abort", receiver.abort);
    }
  };

  const cleanupSender = (sender: WaitingSender<T>) => {
    if (sender.signal && sender.abort) {
      sender.signal.removeEventListener("abort", sender.abort);
    }
  };

  const pushReceiver = (receiver: WaitingReceiver<T>): void => {
    receiver.prev = receiverTail;
    receiver.next = null;
    receiver.linked = true;
    if (receiverTail) {
      receiverTail.next = receiver;
    } else {
      receiverHead = receiver;
    }
    receiverTail = receiver;
    receiverCount += 1;
  };

  const unlinkReceiver = (receiver: WaitingReceiver<T>): void => {
    if (!receiver.linked) return;
    receiver.linked = false;
    if (receiver.prev) {
      receiver.prev.next = receiver.next;
    } else {
      receiverHead = receiver.next ?? null;
    }
    if (receiver.next) {
      receiver.next.prev = receiver.prev;
    } else {
      receiverTail = receiver.prev ?? null;
    }
    receiver.prev = null;
    receiver.next = null;
    receiverCount -= 1;
  };

  const shiftReceiver = (): WaitingReceiver<T> | undefined => {
    const receiver = receiverHead;
    if (!receiver) return undefined;
    unlinkReceiver(receiver);
    return receiver;
  };

  const pushSender = (sender: WaitingSender<T>): void => {
    sender.prev = senderTail;
    sender.next = null;
    sender.linked = true;
    if (senderTail) {
      senderTail.next = sender;
    } else {
      senderHead = sender;
    }
    senderTail = sender;
    senderCount += 1;
  };

  const unlinkSender = (sender: WaitingSender<T>): void => {
    if (!sender.linked) return;
    sender.linked = false;
    if (sender.prev) {
      sender.prev.next = sender.next;
    } else {
      senderHead = sender.next ?? null;
    }
    if (sender.next) {
      sender.next.prev = sender.prev;
    } else {
      senderTail = sender.prev ?? null;
    }
    sender.prev = null;
    sender.next = null;
    senderCount -= 1;
  };

  const shiftSender = (): WaitingSender<T> | undefined => {
    const sender = senderHead;
    if (!sender) return undefined;
    unlinkSender(sender);
    return sender;
  };

  const removeReceiver = (receiver: WaitingReceiver<T>) => {
    unlinkReceiver(receiver);
    cleanupReceiver(receiver);
  };

  const removeSender = (sender: WaitingSender<T>) => {
    unlinkSender(sender);
    cleanupSender(sender);
  };

  /**
   * Settles a waiting receive-side select case with the value it won.
   */
  const settleSelectedReceive = (
    receiver: WaitingReceiver<T>,
    result: ReceiveResult<T>
  ): boolean => {
    const outcome: SelectOutcome<T> = {
      index: receiver.select!.meta.index,
      caseRef: receiver.select!.meta.caseRef,
      op: "receive",
      name: receiver.select!.meta.name,
      ok: result.ok,
    };

    if (result.ok) {
      outcome.value = result.value;
    }

    return receiver.select!.registration.settle(outcome);
  };

  /**
   * Settles a waiting send-side select case after its value has been accepted.
   */
  const settleSelectedSend = (sender: WaitingSender<T>): boolean =>
    sender.select!.registration.settle({
      index: sender.select!.meta.index,
      caseRef: sender.select!.meta.caseRef,
      op: "send",
      name: sender.select!.meta.name,
      ok: true,
    } satisfies SelectOutcome<T>);

  /**
   * Rejects a select waiter when the channel is closed.
   */
  const rejectSelectedWaiter = (
    waiter: WaitingReceiver<T> | WaitingSender<T>,
    error: Error
  ): boolean => waiter.select!.registration.reject(error);

  /**
   * Tries to hand a value directly to the first compatible waiting receiver.
   *
   * When called from a select-managed sender we must avoid matching the sender
   * with a receiver owned by the same outer select registration.
   */
  const tryDispatchToWaitingReceiver = (
    value: T,
    senderSelectId?: symbol
  ): boolean => {
    let receiver = receiverHead;
    while (receiver) {
      const next = receiver.next ?? null;
      const receiverSelectId = receiver.select?.registration.id;

      if (receiver.select?.registration.isSettled()) {
        unlinkReceiver(receiver);
        cleanupReceiver(receiver);
        receiver = next;
        continue;
      }

      if (senderSelectId && receiverSelectId === senderSelectId) {
        receiver = next;
        continue;
      }

      unlinkReceiver(receiver);
      cleanupReceiver(receiver);

      if (receiver.select) {
        if (!settleSelectedReceive(receiver, { ok: true, value })) {
          receiver = next;
          continue;
        }
      } else {
        receiver.resolve({ ok: true, value });
      }

      return true;
    }

    return false;
  };

  /**
   * Tries to pull one waiting sender out of the queue and complete it.
   *
   * When called from a select-managed receiver we must avoid matching the
   * receiver with a sender owned by the same outer select registration.
   */
  const tryAcquireFromWaitingSender = (
    receiverSelectId?: symbol
  ): ReceiveResult<T> | undefined => {
    let sender = senderHead;
    while (sender) {
      const next = sender.next ?? null;
      const senderSelectId = sender.select?.registration.id;

      if (sender.select?.registration.isSettled()) {
        unlinkSender(sender);
        cleanupSender(sender);
        sender = next;
        continue;
      }

      if (receiverSelectId && senderSelectId === receiverSelectId) {
        sender = next;
        continue;
      }

      unlinkSender(sender);
      cleanupSender(sender);

      if (sender.select) {
        if (!settleSelectedSend(sender)) {
          sender = next;
          continue;
        }
      } else {
        sender.resolve();
      }

      return { ok: true, value: sender.value };
    }

    if (isClosed) {
      return { ok: false, value: undefined };
    }

    return undefined;
  };

  /**
   * Moves the next waiting sender into the channel buffer when space is available.
   */
  const tryBufferWaitingSender = (): boolean => {
    let sender = senderHead;
    while (sender) {
      const next = sender.next ?? null;

      if (sender.select?.registration.isSettled()) {
        unlinkSender(sender);
        cleanupSender(sender);
        sender = next;
        continue;
      }

      unlinkSender(sender);
      cleanupSender(sender);

      if (sender.select) {
        if (!settleSelectedSend(sender)) {
          sender = next;
          continue;
        }
      } else {
        sender.resolve();
      }

      buffer.push(sender.value);
      return true;
    }

    return false;
  };

  /**
   * Pairs queued senders with queued receivers while preserving select atomicity.
   */
  const tryPairWaitingSenderToReceiver = (): boolean => {
    let sender = senderHead;
    while (sender) {
      const next = sender.next ?? null;
      const senderSelectId = sender.select?.registration.id;

      if (sender.select?.registration.isSettled()) {
        unlinkSender(sender);
        cleanupSender(sender);
        sender = next;
        continue;
      }

      if (!tryDispatchToWaitingReceiver(sender.value, senderSelectId)) {
        sender = next;
        continue;
      }

      unlinkSender(sender);
      cleanupSender(sender);

      if (sender.select) {
        if (!settleSelectedSend(sender)) {
          sender = next;
          continue;
        }
      } else {
        sender.resolve();
      }

      return true;
    }

    return false;
  };

  /**
   * Advances queued senders after a receive frees space or a receiver becomes available.
   */
  const flushSenders = () => {
    while (senderCount > 0) {
      if (receiverCount > 0) {
        if (!tryPairWaitingSenderToReceiver()) {
          break;
        }
        continue;
      }

      if (capacity > 0 && buffer.length < capacity) {
        if (!tryBufferWaitingSender()) {
          break;
        }
        continue;
      }

      break;
    }
  };

  const send = (value: T, signal?: AbortSignal): Promise<void> => {
    if (isClosed) return Promise.reject(new ChannelClosedError());
    if (signal?.aborted) return Promise.reject(createAbortError(signal));

    if (tryDispatchToWaitingReceiver(value)) {
      return Promise.resolve();
    }

    if (capacity > 0 && buffer.length < capacity) {
      buffer.push(value);
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const sender: WaitingSender<T> = { value, resolve, reject, signal };
      if (signal) {
        sender.abort = () => {
          removeSender(sender);
          reject(createAbortError(signal));
        };
        signal.addEventListener("abort", sender.abort, { once: true });
      }
      pushSender(sender);
    });
  };

  const waitForReceiver = (signal?: AbortSignal): Promise<ReceiveResult<T>> =>
    new Promise<ReceiveResult<T>>((resolve, reject) => {
      const receiver: WaitingReceiver<T> = { resolve, reject, signal };
      if (signal) {
        receiver.abort = () => {
          removeReceiver(receiver);
          reject(createAbortError(signal));
        };
        signal.addEventListener("abort", receiver.abort, { once: true });
      }
      pushReceiver(receiver);
    });

  const receive = (signal?: AbortSignal): Promise<ReceiveResult<T>> => {
    if (buffer.length > 0) {
      const value = buffer.shift()!;
      flushSenders();
      return Promise.resolve({ ok: true, value });
    }

    const matchedSender = tryAcquireFromWaitingSender();
    if (matchedSender) {
      return Promise.resolve(matchedSender);
    }

    if (isClosed) {
      return Promise.resolve({ ok: false, value: undefined });
    }

    if (signal?.aborted) return Promise.reject(createAbortError(signal));

    return waitForReceiver(signal);
  };

  // Buffered channels keep an async body so a blocked receive yields one
  // extra microtask, letting producers fill the buffer; unbuffered handoff
  // stays on the direct promise path to avoid promise adoption overhead.
  const receiveBuffered = async (signal?: AbortSignal): Promise<ReceiveResult<T>> => {
    if (buffer.length > 0) {
      const value = buffer.shift()!;
      flushSenders();
      return { ok: true, value };
    }

    const matchedSender = tryAcquireFromWaitingSender();
    if (matchedSender) {
      return matchedSender;
    }

    if (isClosed) {
      return { ok: false, value: undefined };
    }

    if (signal?.aborted) throw createAbortError(signal);

    return waitForReceiver(signal);
  };

  const receiveForCapacity = capacity === 0 ? receive : receiveBuffered;

  const instance: SelectableChannel<T> = {
    get capacity() {
      return capacity;
    },
    get size() {
      return buffer.length;
    },
    get closed() {
      return isClosed;
    },
    send,
    receive: receiveForCapacity,
    trySend(value: T) {
      if (isClosed) return false;
      if (tryDispatchToWaitingReceiver(value)) {
        return true;
      }
      if (capacity > 0 && buffer.length < capacity) {
        buffer.push(value);
        return true;
      }
      return false;
    },
    tryReceive() {
      if (buffer.length > 0) {
        const value = buffer.shift()!;
        flushSenders();
        return { ok: true, value };
      }
      const matchedSender = tryAcquireFromWaitingSender();
      if (matchedSender) {
        return matchedSender;
      }
      if (isClosed) return { ok: false, value: undefined };
      return undefined;
    },
    close() {
      if (isClosed) return;
      isClosed = true;

      while (receiverHead) {
        const receiver = shiftReceiver()!;
        cleanupReceiver(receiver);
        if (receiver.select) {
          settleSelectedReceive(receiver, { ok: false, value: undefined });
        } else {
          receiver.resolve({ ok: false, value: undefined });
        }
      }

      while (senderHead) {
        const sender = shiftSender()!;
        cleanupSender(sender);
        const error = new ChannelClosedError();
        if (sender.select) {
          rejectSelectedWaiter(sender, error);
        } else {
          sender.reject(error);
        }
      }
    },
    [CHANNEL_INTERNALS]: {
      registerSelectReceive(
        registration: SelectRegistration<T>,
        meta: SelectCaseMeta
      ) {
        if (registration.isSettled()) {
          return () => {};
        }

        if (isClosed) {
          registration.settle({
            index: meta.index,
            caseRef: meta.caseRef,
            op: "receive",
            name: meta.name,
            ok: false,
          });
          return () => {};
        }

        const receiver: WaitingReceiver<T> = {
          resolve: () => {},
          reject: () => {},
          select: { registration, meta },
        };
        pushReceiver(receiver);

        // Reconcile against any sender that may already be waiting. Public
        // select normally catches this in its fast path, but the internal hook
        // remains atomic and correct on its own.
        flushSenders();

        return () => removeReceiver(receiver);
      },
      registerSelectSend(
        value: T,
        registration: SelectRegistration<T>,
        meta: SelectCaseMeta
      ) {
        if (registration.isSettled()) {
          return () => {};
        }

        if (isClosed) {
          registration.reject(new ChannelClosedError());
          return () => {};
        }

        const sender: WaitingSender<T> = {
          value,
          resolve: () => {},
          reject: () => {},
          select: { registration, meta },
        };
        pushSender(sender);

        // Reconcile immediately with a compatible receiver or available buffer
        // capacity instead of relying on some later channel operation to flush.
        flushSenders();

        return () => removeSender(sender);
      },
    } satisfies ChannelSelectInternals<T>,
    async *[Symbol.asyncIterator]() {
      while (true) {
        const result = await this.receive();
        if (!result.ok) return;
        yield result.value;
      }
    },
  };

  return instance;
}