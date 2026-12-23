# Benchmarks

Browser benchmarks for `@epikodelabs/coroutines`. They run against the real
library source in Chromium (via Playwright), so coroutine and actor benchmarks
use actual module Web Workers and structured-clone/transfer semantics.

## Run

```sh
npm run bench                 # headless Chromium, full suite
npm run bench:headed          # visible browser window
node bench/run.mjs --group channel
node bench/run.mjs --filter "cold start" --samples 7
node bench/run.mjs --help
```

`--group` and `--filter` are case-insensitive substring matches. `--samples`
(default 5) and `--min-ms` (default 100) control measurement stability.

Reports are written to `bench/results/` (`bench-<timestamp>.{json,md}` and
`latest.{json,md}`). The directory is git-ignored; pass `--no-save` to skip it.

## Methodology

- Each benchmark defines `fn(ops)`, which performs exactly `ops` units of work.
- Calibration (which doubles as warmup) grows `ops` until one call takes at
  least `--min-ms`, then several timed samples are collected.
- Reported throughput and p50/p95 come from per-op time across samples; RSD is
  the relative standard deviation (%) — lower is more stable.
- Worker benchmarks keep a warm pool in `setup` unless they measure cold start.
- Browser flags disable background timer/window throttling. Run benchmarks on an
  otherwise idle machine, and prefer comparing results from the same machine.
- Browsers expose coarsened `performance.now()` when the page is not
  cross-origin isolated; calibration to `--min-ms` keeps that noise small.

## What is measured

### Coordination primitives (main thread)

| Group | Benchmark |
| --- | --- |
| `channel` | Unbuffered handoff, buffered send/receive (capacity 64), synchronous `trySend`/`tryReceive`, buffered burst fill/drain (capacity 65536) |
| `select` | Two ready receive cases, single ready receive case, one async `operation` case, default-only branch |
| `semaphore` | Uncontended acquire/release, contended (capacity 4, 16 callers) |
| `waitGroup` | `add` / `wait` / `done` cycle |
| `event` | `clear` / `wait` / `set` cycle |
| `barrier` | 4 participants per generation |
| `group` | Spawn + wait for sync children, bounded steady state, bounded queued batches (fixed 4096-child and 32768-child batches) |
| `context` | `withCancel` creation + cancellation with one abort listener |
| `pipeline` | Three-step main-thread chain |

### Coroutine workers

| Group | Benchmark |
| --- | --- |
| `coroutine / worker` | Cold start (fresh executor, first run, settle); warm sequential round-trip; parallel tiny tasks across a worker pool |
| `coroutine / worker payload` | 1 MiB and 8 MiB `ArrayBuffer` echo: structured clone vs transferable ownership in both directions |
| `worker pool / CPU task` | Main-thread baseline vs 1/2/4/… worker pools on a fixed CPU-bound task; shows parallel scaling |
| `compose / pipeline` | Three fused stages in one worker task vs three separate worker round-trips |

### Actors

| Group | Benchmark |
| --- | --- |
| `actor / worker` | Cold start (create, first request, stop); warm sequential request round-trip; pipelined in-flight requests; barrier-synced one-way sends |
| `actor bus / dispatch` | Main-thread bus dispatch with one synchronous subscriber (`publish` and targeted `send`), and actor-bound frame transport in both directions using a 64-node vdom-style payload |

## Notes

- Payload throughput counts the nominal payload in both directions (send +
  return). For transferables no copy occurs, so the figure represents ownership
  movement, not memory bandwidth.
- The bounded queued-batch group benchmark spawns a fixed 4096-child batch
  upfront; its per-op cost includes time spent waiting behind the queue.
- Transfers use a ping-pong buffer that is transferred to the worker and back
  on every call; clone benchmarks reuse the sender's buffer because structured
  clone leaves it intact.
