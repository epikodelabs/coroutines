/**
 * Worker-side concurrency runtime injected into actor worker scripts.
 *
 * This remains self-contained by design: each actor definition produces one
 * module-worker blob shared by its worker generation, while the runtime source
 * itself is authored and reviewed separately from actor lifecycle code.
 */
export const ACTOR_CONCURRENCY_RUNTIME = `
class __channelClosedError extends Error {
  constructor(message = "channel is closed") {
    super(message);
    this.name = "ChannelClosedError";
  }
}

class __contextCancelledError extends Error {
  constructor(message = "context cancelled") {
    super(message);
    this.name = "ContextCancelledError";
  }
}

const __createAbortError = (signal) => {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new __contextCancelledError(reason ? String(reason) : undefined);
};

const __channelInternals = Symbol("coroutines.channelInternals");

class __Queue {
  constructor() {
    this.items = [];
    this.head = 0;
    this.count = 0;
    this.removed = undefined;
  }
  get length() {
    return this.count;
  }
  push(value) {
    this.items.push(value);
    this.count += 1;
  }
  shift() {
    const items = this.items;
    if (this.count === 0) {
      if (items.length !== 0) {
        items.length = 0;
        this.head = 0;
        if (this.removed !== undefined) this.removed.clear();
      }
      return undefined;
    }
    if (this.count === 1 && this.head === 0 && items.length === 1 && this.removed === undefined) {
      const value = items[0];
      items.length = 0;
      this.count = 0;
      return value;
    }
    let index = this.head;
    if (this.removed !== undefined) {
      while (this.removed.has(index)) {
        this.removed.delete(index);
        index += 1;
      }
    }
    const value = items[index];
    this.head = index + 1;
    this.count -= 1;
    if (this.count === 0) {
      items.length = 0;
      this.head = 0;
      if (this.removed !== undefined) this.removed.clear();
    } else if (this.head > 64 && this.head * 2 >= items.length) {
      this.compact();
    }
    return value;
  }
  remove(value) {
    const items = this.items;
    const removed = this.removed;
    for (let index = this.head; index < items.length; index += 1) {
      if (removed !== undefined && removed.has(index)) continue;
      if (items[index] === value) {
        if (this.removed === undefined) this.removed = new Set();
        this.removed.add(index);
        this.count -= 1;
        if (this.count === 0) {
          items.length = 0;
          this.head = 0;
          if (this.removed !== undefined) this.removed.clear();
        }
        return true;
      }
    }
    return false;
  }
  drain() {
    if (this.count === 0) {
      if (this.items.length !== 0) {
        this.items.length = 0;
        this.head = 0;
        if (this.removed !== undefined) this.removed.clear();
      }
      return [];
    }
    const result = [];
    const items = this.items;
    const removed = this.removed;
    for (let index = this.head; index < items.length; index += 1) {
      if (removed !== undefined && removed.has(index)) continue;
      result.push(items[index]);
    }
    this.items = [];
    this.head = 0;
    this.count = 0;
    if (this.removed !== undefined) this.removed.clear();
    return result;
  }
  compact() {
    const items = this.items;
    this.items = items.slice(this.head);
    if (this.removed !== undefined) {
      const shifted = new Set();
      for (const index of this.removed) {
        if (index >= this.head) shifted.add(index - this.head);
      }
      this.removed = shifted.size > 0 ? shifted : undefined;
    }
    this.head = 0;
  }
}

const __channel = (capacity = 0) => {
  if (!Number.isInteger(capacity) || capacity < 0) {
    throw new RangeError("channel capacity must be a non-negative integer");
  }

  const buffer = new __Queue();
  let isClosed = false;
  let receiverHead = null;
  let receiverTail = null;
  let receiverCount = 0;
  let senderHead = null;
  let senderTail = null;
  let senderCount = 0;

  const cleanupReceiver = (receiver) => {
    if (receiver.signal && receiver.abort) {
      receiver.signal.removeEventListener("abort", receiver.abort);
    }
  };

  const cleanupSender = (sender) => {
    if (sender.signal && sender.abort) {
      sender.signal.removeEventListener("abort", sender.abort);
    }
  };

  const pushReceiver = (receiver) => {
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

  const unlinkReceiver = (receiver) => {
    if (!receiver.linked) return;
    receiver.linked = false;
    if (receiver.prev) {
      receiver.prev.next = receiver.next;
    } else {
      receiverHead = receiver.next || null;
    }
    if (receiver.next) {
      receiver.next.prev = receiver.prev;
    } else {
      receiverTail = receiver.prev || null;
    }
    receiver.prev = null;
    receiver.next = null;
    receiverCount -= 1;
  };

  const shiftReceiver = () => {
    const receiver = receiverHead;
    if (!receiver) return undefined;
    unlinkReceiver(receiver);
    return receiver;
  };

  const pushSender = (sender) => {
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

  const unlinkSender = (sender) => {
    if (!sender.linked) return;
    sender.linked = false;
    if (sender.prev) {
      sender.prev.next = sender.next;
    } else {
      senderHead = sender.next || null;
    }
    if (sender.next) {
      sender.next.prev = sender.prev;
    } else {
      senderTail = sender.prev || null;
    }
    sender.prev = null;
    sender.next = null;
    senderCount -= 1;
  };

  const shiftSender = () => {
    const sender = senderHead;
    if (!sender) return undefined;
    unlinkSender(sender);
    return sender;
  };

  const removeReceiver = (receiver) => {
    unlinkReceiver(receiver);
    cleanupReceiver(receiver);
  };

  const removeSender = (sender) => {
    unlinkSender(sender);
    cleanupSender(sender);
  };

  const settleSelectedReceive = (receiver, value, ok) =>
    receiver.select.registration.settle({
      index: receiver.select.meta.index,
      caseRef: receiver.select.meta.caseRef,
      op: "receive",
      name: receiver.select.meta.name,
      value,
      ok,
    });

  const settleSelectedSend = (sender) =>
    sender.select.registration.settle({
      index: sender.select.meta.index,
      caseRef: sender.select.meta.caseRef,
      op: "send",
      name: sender.select.meta.name,
      ok: true,
    });

  const rejectSelectedWaiter = (waiter, error) =>
    waiter.select.registration.reject(error);

  const tryDispatchToWaitingReceiver = (value, senderSelectId) => {
    let receiver = receiverHead;
    while (receiver) {
      const next = receiver.next || null;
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
        if (!settleSelectedReceive(receiver, value, true)) {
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

  const tryAcquireFromWaitingSender = (receiverSelectId) => {
    let sender = senderHead;
    while (sender) {
      const next = sender.next || null;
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

  const tryBufferWaitingSender = () => {
    let sender = senderHead;
    while (sender) {
      const next = sender.next || null;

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

  const tryPairWaitingSenderToReceiver = () => {
    let sender = senderHead;
    while (sender) {
      const next = sender.next || null;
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

  const sendValue = (value, signal) => {
    if (isClosed) return Promise.reject(new __channelClosedError());
    if (signal?.aborted) return Promise.reject(__createAbortError(signal));

    if (tryDispatchToWaitingReceiver(value)) {
      return Promise.resolve();
    }

    if (capacity > 0 && buffer.length < capacity) {
      buffer.push(value);
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const sender = { value, resolve, reject, signal };
      if (signal) {
        sender.abort = () => {
          removeSender(sender);
          reject(__createAbortError(signal));
        };
        signal.addEventListener("abort", sender.abort, { once: true });
      }
      pushSender(sender);
    });
  };

  const waitForReceiver = (signal) =>
    new Promise((resolve, reject) => {
      const receiver = { resolve, reject, signal };
      if (signal) {
        receiver.abort = () => {
          removeReceiver(receiver);
          reject(__createAbortError(signal));
        };
        signal.addEventListener("abort", receiver.abort, { once: true });
      }
      pushReceiver(receiver);
    });

  const receiveValue = (signal) => {
    if (buffer.length > 0) {
      const value = buffer.shift();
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

    if (signal?.aborted) return Promise.reject(__createAbortError(signal));

    return waitForReceiver(signal);
  };

  const receiveBuffered = async (signal) => {
    if (buffer.length > 0) {
      const value = buffer.shift();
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

    if (signal?.aborted) throw __createAbortError(signal);

    return waitForReceiver(signal);
  };

  return {
    get capacity() {
      return capacity;
    },
    get size() {
      return buffer.length;
    },
    get closed() {
      return isClosed;
    },
    send: sendValue,
    receive: capacity === 0 ? receiveValue : receiveBuffered,
    trySend(value) {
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
        const value = buffer.shift();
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
        const receiver = shiftReceiver();
        cleanupReceiver(receiver);
        if (receiver.select) {
          settleSelectedReceive(receiver, undefined, false);
        } else {
          receiver.resolve({ ok: false, value: undefined });
        }
      }

      while (senderHead) {
        const sender = shiftSender();
        cleanupSender(sender);
        const error = new __channelClosedError();
        if (sender.select) {
          rejectSelectedWaiter(sender, error);
        } else {
          sender.reject(error);
        }
      }
    },
    [__channelInternals]: {
      registerSelectReceive(registration, meta) {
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

        const receiver = {
          resolve() {},
          reject() {},
          select: { registration, meta },
        };
        pushReceiver(receiver);
        flushSenders();
        return () => removeReceiver(receiver);
      },
      registerSelectSend(value, registration, meta) {
        if (registration.isSettled()) {
          return () => {};
        }

        if (isClosed) {
          registration.reject(new __channelClosedError());
          return () => {};
        }

        const sender = {
          value,
          resolve() {},
          reject() {},
          select: { registration, meta },
        };
        pushSender(sender);
        flushSenders();
        return () => removeSender(sender);
      },
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        const item = await receiveValue();
        if (!item.ok) return;
        yield item.value;
      }
    },
  };
};

const __createContext = (controller) => {
  const signal = controller.signal;
  let done;
  const getDone = () => {
    if (done === undefined) {
      done = new Promise((resolve) => {
        if (signal.aborted) {
          resolve();
        } else {
          signal.addEventListener("abort", () => resolve(), { once: true });
        }
      });
    }
    return done;
  };

  return {
    signal,
    get done() {
      return getDone();
    },
    get reason() {
      return signal.reason;
    },
  };
};

const __backgroundContext =
  __createContext(new AbortController());
const __background = () => __backgroundContext;

const __withCancel = (parent = __background()) => {
  const controller = new AbortController();
  const onParentAbort = () =>
    controller.abort(parent.reason ?? new __contextCancelledError());

  const tracksParent = parent !== __backgroundContext;
  if (tracksParent) {
    if (parent.signal.aborted) {
      onParentAbort();
    } else {
      parent.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const ctx = __createContext(controller);
  const cancel = (reason = new __contextCancelledError()) => {
    if (tracksParent) {
      parent.signal.removeEventListener("abort", onParentAbort);
    }
    if (!controller.signal.aborted) controller.abort(reason);
  };

  return [ctx, cancel];
};

const __withTimeout = (parent, ms) => {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError("timer duration must be a finite non-negative number");
  }

  const [ctx, cancel] = __withCancel(parent);
  let watchdog;

  try {
    // Keep structural parity with the main-thread withTimeout: the worker's
    // own timer is the primary scheduling path, and a host-timer watchdog
    // acts as a lifecycle backstop. (There is deliberately no
    // scheduleWorkerTimer here — this runtime already executes inside the
    // actor worker, so both timers share its event loop.)
    const timer = setTimeout(() => cancel(new __contextCancelledError("context timeout after " + ms + "ms")), ms);
    watchdog = setTimeout(() => cancel(new __contextCancelledError("context timeout after " + ms + "ms")), ms);
    ctx.done.finally(() => {
      clearTimeout(timer);
      if (watchdog !== undefined) clearTimeout(watchdog);
    });
    return [ctx, cancel];
  } catch (error) {
    if (watchdog !== undefined) clearTimeout(watchdog);
    cancel(error);
    throw error;
  }
};

const __withDeadline = (parent, deadline) => {
  const time = typeof deadline === "number" ? deadline : deadline.getTime();
  const remaining = time - Date.now();

  if (remaining <= 0) {
    const [ctx, cancel] = __withCancel(parent);
    cancel(new __contextCancelledError("context deadline exceeded"));
    return [ctx, cancel];
  }

  return __withTimeout(parent, remaining);
};

const __sleep = (ms, signal) => {
  if (!Number.isFinite(ms) || ms < 0) {
    return Promise.reject(new RangeError("timer duration must be a finite non-negative number"));
  }
  if (signal?.aborted) {
    return Promise.reject(__createAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    const abort = () => {
      clearTimeout(timer);
      cleanup();
      reject(__createAbortError(signal));
    };

    const cleanup = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
  });
};

const __recv = (ch, name) => ({ op: "receive", channel: ch, name });
const __send = (ch, value, name) => ({ op: "send", channel: ch, value, name });
const __otherwise = (name = "default") => ({ op: "default", name });
const __operation = (run, name) => ({ op: "operation", run, name });

const __shuffleInPlace = (values) => {
  for (let index = values.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    const swap = values[index];
    values[index] = values[swapIndex];
    values[swapIndex] = swap;
  }
};

const __select = async (cases, ctx = __background()) => {
  if (ctx.signal.aborted) throw __createAbortError(ctx.signal);
  const count = cases.length;
  if (count === 0) {
    throw new RangeError("select requires at least one case");
  }

  let defaultIndex = -1;
  let firstChannelIndex = -1;
  let secondChannelIndex = -1;
  let channelIndices;
  let channelCount = 0;

  for (let index = 0; index < count; index += 1) {
    const item = cases[index];
    if (item.op === "default") {
      if (defaultIndex >= 0) {
        throw new RangeError("select accepts at most one default case");
      }
      defaultIndex = index;
    } else if (item.op === "receive" || item.op === "send") {
      channelCount += 1;
      if (channelCount === 1) {
        firstChannelIndex = index;
      } else if (channelCount === 2) {
        secondChannelIndex = index;
      } else {
        if (channelIndices === undefined) {
          channelIndices = [firstChannelIndex, secondChannelIndex];
        }
        channelIndices.push(index);
      }
    }
  }

  const tryReady = (index) => {
    const item = cases[index];
    if (item.op === "receive") {
      const result = item.channel.tryReceive();
      if (result) {
        return { index, case: item, op: item.op, name: item.name, value: result.value, ok: result.ok };
      }
      return undefined;
    }
    if (item.op === "send") {
      if (item.channel.closed) {
        throw new __channelClosedError();
      }
      if (item.channel.trySend(item.value)) {
        return { index, case: item, op: item.op, name: item.name, ok: true };
      }
    }
    return undefined;
  };

  if (channelCount === 1) {
    const ready = tryReady(firstChannelIndex);
    if (ready) return ready;
  } else if (channelCount === 2) {
    const first = Math.random() < 0.5 ? firstChannelIndex : secondChannelIndex;
    const second = first === firstChannelIndex ? secondChannelIndex : firstChannelIndex;
    const ready = tryReady(first) ?? tryReady(second);
    if (ready) return ready;
  } else if (channelCount > 2) {
    __shuffleInPlace(channelIndices);
    for (const index of channelIndices) {
      const ready = tryReady(index);
      if (ready) return ready;
    }
  }

  if (defaultIndex >= 0) {
    const item = cases[defaultIndex];
    return { index: defaultIndex, case: item, op: item.op, name: item.name, ok: true };
  }

  let randomOrder;
  if (count === 1) {
    randomOrder = [0];
  } else {
    randomOrder = [];
    for (let index = 0; index < count; index += 1) {
      if (cases[index].op !== "default") randomOrder.push(index);
    }
    __shuffleInPlace(randomOrder);
  }

  const isBackgroundContext = ctx === __background();
  let settled = false;
  let winnerIndex = -1;
  const cleanupFns = [];
  let operationStarts;
  let registration;

  const abortLosingOperations = (reason) => {
    if (operationStarts === undefined) return;
    for (const entry of operationStarts) {
      if (entry.index !== winnerIndex && !entry.controller.signal.aborted) {
        entry.controller.abort(reason);
      }
    }
  };

  try {
    return await new Promise((resolve, reject) => {
      const settle = (result) => {
        if (settled) return false;
        settled = true;
        winnerIndex = result.index;
        abortLosingOperations(new __contextCancelledError("select case lost"));
        resolve(result);
        return true;
      };

      const rejectSelection = (error, index = -1) => {
        if (settled) return false;
        settled = true;
        winnerIndex = index;
        abortLosingOperations(error);
        reject(error);
        return true;
      };

      const getRegistration = () => {
        if (registration === undefined) {
          registration = {
            id: Symbol("coroutines.select"),
            isSettled: () => settled,
            settle: (outcome) => settle({
              index: outcome.index,
              case: outcome.caseRef,
              op: outcome.op,
              name: outcome.name,
              value: outcome.value,
              ok: outcome.ok,
            }),
            reject: (error) => rejectSelection(error),
          };
        }
        return registration;
      };

      if (!isBackgroundContext) {
        const onContextAbort = () => {
          rejectSelection(__createAbortError(ctx.signal));
        };
        ctx.signal.addEventListener("abort", onContextAbort, { once: true });
        cleanupFns.push(() => ctx.signal.removeEventListener("abort", onContextAbort));
      }

      for (const index of randomOrder) {
        if (settled) break;

        const item = cases[index];
        if (item.op === "operation") {
          const controller = new AbortController();
          if (operationStarts === undefined) operationStarts = [];
          operationStarts.push({ index, item, controller });
          continue;
        }

        if (item.op !== "receive" && item.op !== "send") continue;

        const internals = item.channel[__channelInternals];
        if (!internals) {
          rejectSelection(new RangeError("channel does not support select"));
          break;
        }

        const meta = { index, caseRef: item, name: item.name };
        const activeRegistration = getRegistration();
        const unregister =
          item.op === "receive"
            ? internals.registerSelectReceive(activeRegistration, meta)
            : internals.registerSelectSend(item.value, activeRegistration, meta);

        cleanupFns.push(unregister);
      }

      if (settled) return;

      if (operationStarts !== undefined && operationStarts.length > 0) {
        const starts = operationStarts;
        void Promise.resolve().then(() => {
          if (settled) {
            return;
          }
          if (ctx.signal.aborted) {
            rejectSelection(__createAbortError(ctx.signal));
            return;
          }

          const startedOperations = starts.map(({ index, item, controller }) => {
            try {
              return {
                index,
                item,
                promise: Promise.resolve(item.run(controller.signal)),
              };
            } catch (error) {
              return {
                index,
                item,
                promise: Promise.reject(error),
              };
            }
          });

          for (const { index, item, promise } of startedOperations) {
            void promise.then(
              (value) => {
                settle({
                  index,
                  case: item,
                  op: item.op,
                  name: item.name,
                  value,
                  ok: true,
                });
              },
              (error) => {
                rejectSelection(
                  error instanceof Error ? error : new Error(error ? String(error) : "select operation failed"),
                  index
                );
              }
            );
          }
        });
      }
    });
  } finally {
    while (cleanupFns.length > 0) {
      cleanupFns.pop()();
    }
    abortLosingOperations(new __contextCancelledError("select completed"));
  }
};

const __concurrency = Object.freeze({
  channel: __channel,
  receive: __recv,
  send: __send,
  otherwise: __otherwise,
  operation: __operation,
  select: __select,
  background: __background,
  withCancel: __withCancel,
  withTimeout: __withTimeout,
  withDeadline: __withDeadline,
  sleep: __sleep,
  ChannelClosedError: __channelClosedError,
  ContextCancelledError: __contextCancelledError,
});

`;