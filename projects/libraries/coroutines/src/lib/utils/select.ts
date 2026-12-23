import {
    CHANNEL_INTERNALS,
    ChannelClosedError,
    type Channel,
} from "./channel";
import { background, Context, ContextCancelledError, createAbortError } from "./context";

/**
 * Internal outcome payload used when a registered `select(...)` case wins.
 *
 * The outer `select(...)` call maps this low-level result back into the public
 * `SelectResult` shape.
 *
 * @internal
 */
export type SelectOutcome<T> = {
  index: number;
  caseRef: unknown;
  op: "receive" | "send";
  name?: string;
  value?: T;
  ok?: boolean;
};

/**
 * Internal select registration shared between `channel(...)` and `select(...)`.
 *
 * A registration owns the winner/loser state for one `select(...)` call so the
 * channel can settle exactly one branch atomically.
 *
 * @internal
 */
export type SelectRegistration<T> = {
  id: symbol;
  isSettled: () => boolean;
  settle: (outcome: SelectOutcome<T>) => boolean;
  reject: (error: Error) => boolean;
};

/**
 * Internal metadata carried with each registered channel case.
 *
 * @internal
 */
export type SelectCaseMeta = {
  index: number;
  caseRef: unknown;
  name?: string;
};

/**
 * Internal hooks exposed by a channel so `select(...)` can register atomic send
 * and receive contenders directly against the waiting queues.
 *
 * @internal
 */
export type ChannelSelectInternals<T> = {
  registerSelectReceive: (
    registration: SelectRegistration<T>,
    meta: SelectCaseMeta
  ) => () => void;
  registerSelectSend: (
    value: T,
    registration: SelectRegistration<T>,
    meta: SelectCaseMeta
  ) => () => void;
};

/**
 * Represents a `select` case that receives a value from a channel.
 *
 * @template T The type of value received from the channel.
 */
export type SelectReceiveCase<T = any> = {
  op: "receive";
  channel: Channel<T>;
  name?: string;
};

/**
 * Represents a `select` case that sends a value into a channel.
 *
 * @template T The type of value sent to the channel.
 */
export type SelectSendCase<T = any> = {
  op: "send";
  channel: Channel<T>;
  value: T;
  name?: string;
};

/**
 * Represents a default `select` case that fires when no other case is ready.
 */
export type SelectDefaultCase = {
  op: "default";
  name?: string;
};

/**
 * Represents a cancellable asynchronous operation that can participate in
 * `select(...)` alongside channel sends and receives.
 *
 * The operation receives an `AbortSignal`. When another case wins, Coroutines
 * aborts this signal so cooperative work can stop promptly.
 */
export type SelectOperationCase<T = any> = {
  op: "operation";
  run: (signal: AbortSignal) => T | Promise<T>;
  name?: string;
};

/**
 * A union of all possible `select` cases.
 *
 * @template T The selected value type.
 */
export type SelectCase<T = any> =
  | SelectReceiveCase<T>
  | SelectSendCase<T>
  | SelectOperationCase<T>
  | SelectDefaultCase;

/**
 * Result of a `select` operation indicating which case was chosen.
 *
 * @template T The channel value type.
 */
export type SelectResult<T = any> = {
  index: number;
  case: SelectCase<T>;
  op: SelectCase<T>["op"];
  name?: string;
  value?: T;
  ok?: boolean;
};

/**
 * Builds a receive case for use with `select(...)`.
 *
 * @template T The channel value type.
 * @param ch The channel to receive from.
 * @param name Optional identifier for this case.
 * @returns A `SelectReceiveCase`.
 */
export const receive = <T>(ch: Channel<T>, name?: string): SelectReceiveCase<T> => ({ op: "receive", channel: ch, name });

/**
 * Builds a send case for use with `select(...)`.
 *
 * @template T The channel value type.
 * @param ch The channel to send into.
 * @param value The value to send.
 * @param name Optional identifier for this case.
 * @returns A `SelectSendCase`.
 */
export const send = <T>(ch: Channel<T>, value: T, name?: string): SelectSendCase<T> => ({ op: "send", channel: ch, value, name });

/**
 * Builds a default case for use with `select(...)`.
 *
 * @param name Optional identifier for this case.
 * @returns A `SelectDefaultCase`.
 */
export const otherwise = (name = "default"): SelectDefaultCase => ({ op: "default", name });

/**
 * Builds a cancellable async operation for use with `select(...)`.
 *
 * The callback is started only when selection must block. If another case wins,
 * its signal is aborted. With an `otherwise(...)` case present, operations are
 * not started when no channel case is immediately ready.
 *
 * @template T The operation result type.
 * @param run Work to execute when the select blocks.
 * @param name Optional identifier for this case.
 * @returns A `SelectOperationCase`.
 */
export const operation = <T>(
  run: (signal: AbortSignal) => T | Promise<T>,
  name?: string
): SelectOperationCase<T> => ({ op: "operation", run, name });


/**
 * Fisher-Yates shuffle in place for randomizing select case order.
 */
function shuffleInPlace<T>(values: T[]): void {
  for (let index = values.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    const swap = values[index];
    values[index] = values[swapIndex];
    values[swapIndex] = swap;
  }
}

/**
 * Waits on channel operations and cancellable async operations simultaneously,
 * returning the first contender that completes.
 *
 * Losing async operations are aborted through the signal passed to `operation(...)`.
 * If a default case is provided and no channel operation is immediately available,
 * the default case is selected without starting async operations.
 *
 * @template T The selected value type.
 * @param cases An array of receive, send, operation, or default cases.
 * @param ctx A cancellation context. Defaults to `background()`.
 * @returns A `SelectResult` describing which case was chosen and its value.
 */
export async function select<T = any>(
  cases: SelectCase<T>[],
  ctx: Context = background()
): Promise<SelectResult<T>> {
  if (ctx.signal.aborted) throw createAbortError(ctx.signal);
  const count = cases.length;
  if (count === 0) {
    throw new RangeError("select requires at least one case");
  }

  let defaultIndex = -1;
  let firstChannelIndex = -1;
  let secondChannelIndex = -1;
  let channelIndices: number[] | undefined;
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

  const tryReady = (index: number): SelectResult<T> | undefined => {
    const item = cases[index];
    if (item.op === "receive") {
      const result = item.channel.tryReceive();
      if (result) {
        return {
          index,
          case: item,
          op: item.op,
          name: item.name,
          value: result.value,
          ok: result.ok,
        };
      }
      return undefined;
    }
    if (item.op === "send") {
      if (item.channel.closed) {
        throw new ChannelClosedError();
      }
      if (item.channel.trySend(item.value)) {
        return { index, case: item, op: item.op, name: item.name, ok: true };
      }
    }
    return undefined;
  };

  // Fast path: channel readiness can be observed without starting any work.
  if (channelCount === 1) {
    const ready = tryReady(firstChannelIndex);
    if (ready) return ready;
  } else if (channelCount === 2) {
    const first = Math.random() < 0.5 ? firstChannelIndex : secondChannelIndex;
    const second = first === firstChannelIndex ? secondChannelIndex : firstChannelIndex;
    const ready = tryReady(first) ?? tryReady(second);
    if (ready) return ready;
  } else if (channelCount > 2) {
    const order = channelIndices!;
    shuffleInPlace(order);
    for (const index of order) {
      const ready = tryReady(index);
      if (ready) return ready;
    }
  }

  // A default branch is deliberately non-starting: arbitrary operations have
  // no side-effect-free readiness probe, so we must not launch them just to
  // discover that the default branch should win.
  if (defaultIndex >= 0) {
    const item = cases[defaultIndex];
    return { index: defaultIndex, case: item, op: item.op, name: item.name, ok: true };
  }

  let randomOrder: number[];
  if (count === 1) {
    randomOrder = [0];
  } else {
    randomOrder = [];
    for (let index = 0; index < count; index += 1) {
      if (cases[index].op !== "default") randomOrder.push(index);
    }
    shuffleInPlace(randomOrder);
  }

  const isBackgroundContext = ctx === background();
  let settled = false;
  let winnerIndex = -1;
  const cleanupFns: Array<() => void> = [];
  let operationStarts:
    | Array<{
        index: number;
        item: SelectOperationCase<T>;
        controller: AbortController;
      }>
    | undefined;
  let registration: SelectRegistration<T> | undefined;

  const abortLosingOperations = (reason: unknown) => {
    if (operationStarts === undefined) return;
    for (const entry of operationStarts) {
      if (entry.index !== winnerIndex && !entry.controller.signal.aborted) {
        entry.controller.abort(reason);
      }
    }
  };

  try {
    return await new Promise<SelectResult<T>>((resolve, reject) => {
      const settle = (result: SelectResult<T>): boolean => {
        if (settled) return false;
        settled = true;
        winnerIndex = result.index;
        abortLosingOperations(new ContextCancelledError("select case lost"));
        resolve(result);
        return true;
      };

      const rejectSelection = (error: Error, index = -1): boolean => {
        if (settled) return false;
        settled = true;
        winnerIndex = index;
        abortLosingOperations(error);
        reject(error);
        return true;
      };

      // One registration coordinates all channel contenders for this select call.
      // It is built lazily so operation-only selects do not pay for it.
      const getRegistration = (): SelectRegistration<T> => {
        if (registration === undefined) {
          registration = {
            id: Symbol("coroutines.select"),
            isSettled: () => settled,
            settle: (outcome) =>
              settle({
                index: outcome.index,
                case: outcome.caseRef as SelectCase<T>,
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
          rejectSelection(createAbortError(ctx.signal));
        };
        ctx.signal.addEventListener("abort", onContextAbort, { once: true });
        cleanupFns.push(() => ctx.signal.removeEventListener("abort", onContextAbort));
      }

      for (const index of randomOrder) {
        if (settled) break;

        const item = cases[index];
        if (item.op === "operation") {
          const controller = new AbortController();
          (operationStarts ??= []).push({ index, item, controller });
          continue;
        }

        if (item.op !== "receive" && item.op !== "send") continue;

        const internals = (item.channel as Channel<T> & {
          [CHANNEL_INTERNALS]?: ChannelSelectInternals<T>;
        })[CHANNEL_INTERNALS];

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
            rejectSelection(createAbortError(ctx.signal));
            return;
          }

          type StartedOperation = {
            index: number;
            item: SelectOperationCase<T>;
            promise: Promise<T>;
          };

          // Phase 2: invoke every operation before observing any completion. This
          // guarantees that a synchronous failure in one contender still has real
          // started siblings to cancel.
          const startedOperations: StartedOperation[] = starts.map(
            ({ index, item, controller }) => {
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
            }
          );

          // Phase 3: observe operation completion/failure only after all contenders
          // have started.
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
                  error instanceof Error
                    ? error
                    : new Error(error ? String(error) : "select operation failed"),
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
      cleanupFns.pop()!();
    }
    abortLosingOperations(new ContextCancelledError("select completed"));
  }
}
