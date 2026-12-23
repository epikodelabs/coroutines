/**
 * Tiny browser-side benchmark harness.
 *
 * Each benchmark exposes `fn(n)`, which performs `n` units of work. The
 * harness calibrates `n` so one call runs for at least `minSampleMs`, then
 * collects several timed samples and reports per-op statistics.
 */

export type BenchFn = (ops: number) => Promise<void> | void;

export interface BenchDefinition {
  /** Report group heading. */
  readonly group: string;
  /** Benchmark name inside the group. */
  readonly name: string;
  /** Performs `ops` units of the measured work. */
  readonly fn: BenchFn;
  /** Runs once before calibration; resources are shared by all samples. */
  readonly setup?: () => Promise<void> | void;
  /** Runs once after measurement, even when the benchmark failed. */
  readonly teardown?: () => Promise<void> | void;
  /** Label for one unit of work (default: "op"). */
  readonly unit?: string;
  /** First op count tried during calibration (default: 1). */
  readonly initialOps?: number;
  /** Upper bound for ops per measured call (default: 100,000,000). */
  readonly maxOps?: number;
  /** Bytes processed per op, enables throughput reporting in MiB/s. */
  readonly bytesPerUnit?: number;
  /** Optional free-form configuration note. */
  readonly note?: string;
}

export interface RunOptions {
  /** Case-insensitive substring matched against "group / name". */
  readonly filter?: string;
  /** Case-insensitive substring matched against the group. */
  readonly group?: string;
  /** Number of measured samples (default: 5). */
  readonly samples?: number;
  /** Minimum duration of one measured call in ms (default: 100). */
  readonly minSampleMs?: number;
}

export interface BenchResult {
  group: string;
  name: string;
  unit: string;
  note?: string;
  bytesPerUnit?: number;
  opsPerSample: number;
  samples: number;
  /** Throughput derived from the median per-op time. */
  opsPerSecond: number;
  meanMsPerOp: number;
  p50MsPerOp: number;
  p95MsPerOp: number;
  minMsPerOp: number;
  maxMsPerOp: number;
  /** Relative standard deviation of per-op time across samples, in %. */
  rsdPercent: number;
  /** Set when `bytesPerUnit` is provided. */
  mibPerSecond?: number;
  calibrationMs: number;
  durationMs: number;
  error?: string;
}

const definitions: BenchDefinition[] = [];

export function bench(definition: BenchDefinition): void {
  definitions.push(definition);
}

export function getBenchDefinitions(): readonly BenchDefinition[] {
  return definitions;
}

export function selectBenchmarks(options: RunOptions): BenchDefinition[] {
  const filter = options.filter?.toLowerCase();
  const group = options.group?.toLowerCase();

  return definitions.filter((definition) => {
    if (group && !definition.group.toLowerCase().includes(group)) return false;
    if (filter) {
      const haystack = `${definition.group} / ${definition.name}`.toLowerCase();
      if (!haystack.includes(filter)) return false;
    }
    return true;
  });
}

export function percentile(sortedValues: readonly number[], fraction: number): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0];
  const position = (sortedValues.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = sortedValues[lower];
  const upperValue = sortedValues[upper];
  return lowerValue + (upperValue - lowerValue) * (position - lower);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function measure(definition: BenchDefinition, options: RunOptions): Promise<BenchResult> {
  const minSampleMs = options.minSampleMs ?? 100;
  const sampleCount = Math.max(1, Math.floor(options.samples ?? 5));
  const maxOps = Math.max(1, Math.floor(definition.maxOps ?? 100_000_000));
  const unit = definition.unit ?? 'op';
  const startedAt = performance.now();
  let calibrationMs = 0;
  let setupCompleted = false;
  let failure: unknown;

  let result: BenchResult | undefined;

  try {
    await definition.setup?.();
    setupCompleted = true;

    let ops = Math.min(Math.max(1, Math.floor(definition.initialOps ?? 1)), maxOps);
    let calibrationElapsed = 0;

    // Calibration doubles as warmup: grow the batch until one call is
    // long enough to be measured reliably above timer resolution.
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const t0 = performance.now();
      await definition.fn(ops);
      calibrationElapsed = performance.now() - t0;
      calibrationMs += calibrationElapsed;

      if (calibrationElapsed >= minSampleMs || ops >= maxOps) break;

      let next: number;
      if (calibrationElapsed > 0) {
        const ideal = Math.ceil((ops * minSampleMs) / calibrationElapsed);
        next = Math.max(ops * 2, Math.min(ideal, ops * 32));
      } else {
        next = ops * 2;
      }
      if (next <= ops) next = ops * 2;
      ops = Math.min(maxOps, next);
    }

    const perOpSamples: number[] = [];
    for (let sample = 0; sample < sampleCount; sample += 1) {
      const t0 = performance.now();
      await definition.fn(ops);
      const elapsed = performance.now() - t0;
      perOpSamples.push(elapsed / ops);
    }

    const sorted = [...perOpSamples].sort((a, b) => a - b);
    const mean = perOpSamples.reduce((sum, value) => sum + value, 0) / perOpSamples.length;
    const variance =
      perOpSamples.reduce((sum, value) => sum + (value - mean) ** 2, 0) / perOpSamples.length;
    const stdDev = Math.sqrt(variance);
    const p50 = percentile(sorted, 0.5);
    const p95 = percentile(sorted, 0.95);
    const opsPerSecond = p50 > 0 ? 1000 / p50 : 0;

    result = {
      group: definition.group,
      name: definition.name,
      unit,
      note: definition.note,
      bytesPerUnit: definition.bytesPerUnit,
      opsPerSample: ops,
      samples: sampleCount,
      opsPerSecond,
      meanMsPerOp: mean,
      p50MsPerOp: p50,
      p95MsPerOp: p95,
      minMsPerOp: sorted[0],
      maxMsPerOp: sorted[sorted.length - 1],
      rsdPercent: mean > 0 ? (stdDev / mean) * 100 : 0,
      mibPerSecond:
        definition.bytesPerUnit !== undefined
          ? (definition.bytesPerUnit * opsPerSecond) / (1024 * 1024)
          : undefined,
      calibrationMs,
      durationMs: 0,
    };
  } catch (error) {
    failure = error;
  } finally {
    if (setupCompleted) {
      try {
        await definition.teardown?.();
      } catch (error) {
        if (failure === undefined) failure = error;
      }
    }
  }

  const durationMs = performance.now() - startedAt;
  if (failure !== undefined) {
    return {
      group: definition.group,
      name: definition.name,
      unit,
      note: definition.note,
      bytesPerUnit: definition.bytesPerUnit,
      opsPerSample: 0,
      samples: 0,
      opsPerSecond: 0,
      meanMsPerOp: 0,
      p50MsPerOp: 0,
      p95MsPerOp: 0,
      minMsPerOp: 0,
      maxMsPerOp: 0,
      rsdPercent: 0,
      calibrationMs,
      durationMs,
      error: errorMessage(failure),
    };
  }

  result!.durationMs = durationMs;
  return result!;
}

export async function runBenchmarks(
  options: RunOptions,
  onStart?: (definition: BenchDefinition, index: number, total: number) => void,
): Promise<BenchResult[]> {
  const selected = selectBenchmarks(options);
  const results: BenchResult[] = [];

  for (let index = 0; index < selected.length; index += 1) {
    const definition = selected[index];
    onStart?.(definition, index, selected.length);
    results.push(await measure(definition, options));
  }

  return results;
}
