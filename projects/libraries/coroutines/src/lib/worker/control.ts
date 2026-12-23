import type { TaskRunControl, TaskRunOptions } from "../utils/transfer";

const EMPTY_TRANSFER: Transferable[] = Object.freeze([]) as unknown as Transferable[];
const NO_CONTROL = { signal: undefined, transfer: EMPTY_TRANSFER };

const assertUniqueTransferables = (items: readonly Transferable[]): void => {
  const seen = new Set<Transferable>();
  for (const item of items) {
    if (seen.has(item)) {
      throw new TypeError("transfer list contains the same transferable more than once");
    }
    seen.add(item);
  }
};

/** @internal */
export function normalizeTaskRunControl(control: TaskRunControl): {
  signal?: AbortSignal;
  transfer: Transferable[];
} {
  if (control === undefined || control === null) {
    return NO_CONTROL;
  }

  if (
    typeof control === "object" &&
    "aborted" in control &&
    typeof (control as AbortSignal).addEventListener === "function"
  ) {
    return { signal: control as AbortSignal, transfer: EMPTY_TRANSFER };
  }

  const options = control as TaskRunOptions;
  const transfer = options.transfer;
  if (transfer === undefined || transfer.length === 0) {
    return { signal: options.signal, transfer: EMPTY_TRANSFER };
  }

  const transferables = [...transfer];
  if (transferables.length > 1) {
    assertUniqueTransferables(transferables);
  }
  return { signal: options.signal, transfer: transferables };
}
