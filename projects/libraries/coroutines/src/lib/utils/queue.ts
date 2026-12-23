/**
 * Internal FIFO queue with O(1) amortized push/shift.
 *
 * `Array.prototype.shift()` is O(n) on large arrays, which makes buffered
 * channels and bounded task-group queues quadratic under load. This queue
 * tracks a head index and compacts lazily. Arbitrary removals (for aborted
 * waiters) are tracked in a lazily allocated index set, so the backing array
 * never stores a tombstone value that would degrade the elements kind of
 * hot numeric buffers.
 */
export class Queue<T> {
  private items: T[] = [];
  private head = 0;
  private count = 0;
  private removed: Set<number> | undefined;

  get length(): number {
    return this.count;
  }

  push(value: T): void {
    this.items.push(value);
    this.count += 1;
  }

  shift(): T | undefined {
    const items = this.items;
    if (this.count === 0) {
      if (items.length !== 0) {
        items.length = 0;
        this.head = 0;
        this.removed?.clear();
      }
      return undefined;
    }

    if (
      this.count === 1 &&
      this.head === 0 &&
      items.length === 1 &&
      this.removed === undefined
    ) {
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
      this.removed?.clear();
    } else if (this.head > 64 && this.head * 2 >= items.length) {
      this.compact();
    }

    return value;
  }

  remove(value: T): boolean {
    const items = this.items;
    let removed = this.removed;
    for (let index = this.head; index < items.length; index += 1) {
      if (removed?.has(index)) continue;
      if (items[index] === value) {
        if (removed === undefined) {
          removed = new Set<number>();
          this.removed = removed;
        }
        removed.add(index);
        this.count -= 1;
        if (this.count === 0) {
          items.length = 0;
          this.head = 0;
          removed.clear();
        }
        return true;
      }
    }
    return false;
  }

  /** Removes and returns every queued value in FIFO order. */
  drain(): T[] {
    if (this.count === 0) {
      if (this.items.length !== 0) {
        this.items.length = 0;
        this.head = 0;
        this.removed?.clear();
      }
      return [];
    }

    const result: T[] = [];
    const items = this.items;
    const removed = this.removed;
    for (let index = this.head; index < items.length; index += 1) {
      if (removed?.has(index)) continue;
      result.push(items[index]);
    }
    this.items = [];
    this.head = 0;
    this.count = 0;
    this.removed?.clear();
    return result;
  }

  private compact(): void {
    const items = this.items;
    this.items = items.slice(this.head);
    if (this.removed !== undefined) {
      const shifted = new Set<number>();
      for (const index of this.removed) {
        if (index >= this.head) shifted.add(index - this.head);
      }
      this.removed = shifted.size > 0 ? shifted : undefined;
    }
    this.head = 0;
  }
}
