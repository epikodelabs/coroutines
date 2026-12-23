#!/usr/bin/env node
/**
 * Browser benchmark runner for @epikodelabs/coroutines.
 *
 * Bundles bench/entry.ts with esbuild, serves it from a local HTTP server, and
 * drives it in Chromium through Playwright so coroutine and actor benchmarks
 * run against real module Web Workers.
 */

import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const benchDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(benchDir, '..');
const libraryEntry = path.join(
  projectRoot,
  'projects',
  'libraries',
  'coroutines',
  'src',
  'public-api.ts',
);

const DEFAULT_OUT_DIR = path.join(benchDir, 'results');

const HELP = `Usage: node bench/run.mjs [options] [filter]

Runs @epikodelabs/coroutines benchmarks in a real browser (Chromium).

Options:
  --headed            Show the browser window (default: headless)
  --filter <text>     Only run benchmarks whose "group / name" contains text
  --group <text>      Only run benchmarks whose group contains text
  --samples <n>       Measured samples per benchmark (default: 5)
  --min-ms <n>        Minimum duration of one measured call in ms (default: 100)
  --out <dir>         Report directory (default: bench/results)
  --no-save           Do not write report files
  -h, --help          Show this help

Examples:
  node bench/run.mjs
  node bench/run.mjs --group channel
  node bench/run.mjs --filter "cold start" --samples 7
  node bench/run.mjs --headed --filter select
`;

function fail(message) {
  console.error(message);
  console.error('');
  console.error(HELP);
  process.exit(1);
}

function parsePositiveNumber(raw, flag) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    fail(`Invalid value for ${flag}: ${raw}`);
  }
  return value;
}

function parseArgs(argv) {
  const options = {
    headed: false,
    filter: undefined,
    group: undefined,
    samples: undefined,
    minSampleMs: undefined,
    outDir: DEFAULT_OUT_DIR,
    save: true,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      console.log(HELP);
      process.exit(0);
    } else if (arg === '--headed') {
      options.headed = true;
    } else if (arg === '--no-save') {
      options.save = false;
    } else if (
      arg === '--filter' ||
      arg === '--group' ||
      arg === '--samples' ||
      arg === '--min-ms' ||
      arg === '--out'
    ) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        fail(`Missing value for ${arg}`);
      }
      i += 1;
      if (arg === '--filter') options.filter = value;
      else if (arg === '--group') options.group = value;
      else if (arg === '--samples') options.samples = parsePositiveNumber(value, arg);
      else if (arg === '--min-ms') options.minSampleMs = parsePositiveNumber(value, arg);
      else if (arg === '--out') options.outDir = path.resolve(process.cwd(), value);
    } else if (arg.startsWith('--filter=')) {
      options.filter = arg.slice('--filter='.length);
    } else if (arg.startsWith('--group=')) {
      options.group = arg.slice('--group='.length);
    } else if (arg.startsWith('--samples=')) {
      options.samples = parsePositiveNumber(arg.slice('--samples='.length), '--samples');
    } else if (arg.startsWith('--min-ms=')) {
      options.minSampleMs = parsePositiveNumber(arg.slice('--min-ms='.length), '--min-ms');
    } else if (arg.startsWith('--out=')) {
      options.outDir = path.resolve(process.cwd(), arg.slice('--out='.length));
    } else if (arg.startsWith('-')) {
      fail(`Unknown option: ${arg}`);
    } else if (options.filter === undefined) {
      options.filter = arg;
    } else {
      fail(`Unexpected argument: ${arg}`);
    }
  }

  return options;
}

function formatOps(value) {
  if (!Number.isFinite(value) || value <= 0) return 'n/a';
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)} G`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)} M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(2)} k`;
  if (value >= 100) return value.toFixed(0);
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'n/a';
  if (ms < 1e-3) return `${(ms * 1e6).toFixed(1)} ns`;
  if (ms < 1) return `${(ms * 1e3).toFixed(1)} us`;
  if (ms < 10) return `${ms.toFixed(3)} ms`;
  return `${ms.toFixed(2)} ms`;
}

function formatMib(mibPerSecond) {
  if (!Number.isFinite(mibPerSecond) || mibPerSecond <= 0) return 'n/a';
  if (mibPerSecond >= 1024) return `${(mibPerSecond / 1024).toFixed(2)} GiB/s`;
  if (mibPerSecond >= 1) return `${mibPerSecond.toFixed(1)} MiB/s`;
  return `${(mibPerSecond * 1024).toFixed(1)} KiB/s`;
}

function formatThroughput(result) {
  if (result.error) return 'FAILED';
  const ops = `${formatOps(result.opsPerSecond)} ${result.unit}/s`;
  return result.mibPerSecond !== undefined ? `${ops} (${formatMib(result.mibPerSecond)})` : ops;
}

function groupResults(results) {
  const groups = new Map();
  for (const result of results) {
    const list = groups.get(result.group);
    if (list) list.push(result);
    else groups.set(result.group, [result]);
  }
  return groups;
}

function printConsoleReport(results) {
  for (const [group, list] of groupResults(results)) {
    console.log('');
    console.log(`== ${group} ==`);
    const rows = list.map((result) => ({
      result,
      name: result.name,
      throughput: formatThroughput(result),
      p50: result.error ? 'n/a' : formatDuration(result.p50MsPerOp),
      p95: result.error ? 'n/a' : formatDuration(result.p95MsPerOp),
      rsd: result.error ? 'n/a' : `${result.rsdPercent.toFixed(1)}%`,
      samples: result.error ? 'n/a' : result.samples,
    }));

    const nameWidth = Math.max(9, ...rows.map((row) => row.name.length));
    const throughputWidth = Math.max(10, ...rows.map((row) => row.throughput.length));
    const header = [
      'Benchmark'.padEnd(nameWidth),
      'Throughput'.padEnd(throughputWidth),
      'p50/op'.padStart(10),
      'p95/op'.padStart(10),
      'RSD'.padStart(7),
      'n'.padStart(3),
    ].join('  ');
    console.log(header);
    console.log('-'.repeat(header.length));

    for (const row of rows) {
      console.log(
        [
          row.name.padEnd(nameWidth),
          row.throughput.padEnd(throughputWidth),
          row.p50.padStart(10),
          row.p95.padStart(10),
          String(row.rsd).padStart(7),
          String(row.samples).padStart(3),
        ].join('  '),
      );
      if (row.result.error) {
        console.log(`  ERROR: ${row.result.error}`);
      }
    }
  }
}

function markdownEscape(text) {
  return String(text).replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function buildMarkdownReport(report) {
  const { meta, environment, results } = report;
  const lines = [];

  lines.push('# Coroutines benchmark results');
  lines.push('');
  lines.push(`- Generated: ${meta.generatedAt}`);
  lines.push(`- Library: coroutines@${meta.libraryVersion}`);
  lines.push(`- Browser: Chromium ${meta.browserVersion}`);
  lines.push(`- OS: ${meta.os}`);
  lines.push(
    `- CPU: ${meta.cpu} (${meta.cpuCount} logical cores, navigator.hardwareConcurrency=${environment.hardwareConcurrency ?? 'n/a'})`,
  );
  lines.push(`- Node.js: ${meta.node}`);
  lines.push(
    `- Options: samples=${meta.samples ?? 'default'}, minSampleMs=${meta.minSampleMs ?? 'default'}, filter=${meta.filter ? `"${meta.filter}"` : 'none'}, group=${meta.group ? `"${meta.group}"` : 'none'}`,
  );
  lines.push('');

  for (const [group, list] of groupResults(results)) {
    lines.push(`## ${group}`);
    lines.push('');
    lines.push('| Benchmark | Throughput | p50 time/op | p95 time/op | RSD | Samples |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');

    for (const result of list) {
      if (result.error) {
        lines.push(`| ${markdownEscape(result.name)} | FAILED | n/a | n/a | n/a | n/a |`);
        continue;
      }
      lines.push(
        `| ${markdownEscape(result.name)} | ${markdownEscape(formatThroughput(result))} | ${formatDuration(result.p50MsPerOp)} | ${formatDuration(result.p95MsPerOp)} | ${result.rsdPercent.toFixed(1)}% | ${result.samples} |`,
      );
    }

    const failed = list.filter((result) => result.error);
    if (failed.length > 0) {
      lines.push('');
      for (const result of failed) {
        lines.push(`- **${markdownEscape(result.name)}** failed: ${markdownEscape(result.error)}`);
      }
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function timestampLabel(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!existsSync(libraryEntry)) {
    fail(`Cannot find library entry at ${libraryEntry}`);
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'coroutines-bench-'));
  const bundlePath = path.join(tempDir, 'bench.js');
  let server;
  let browser;

  try {
    await build({
      entryPoints: [path.join(benchDir, 'entry.ts')],
      outfile: bundlePath,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      sourcemap: 'inline',
      logLevel: 'warning',
      alias: {
        '@epikodelabs/coroutines': libraryEntry,
      },
    });

    const bundleSource = await readFile(bundlePath);
    const indexHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Coroutines benchmark</title>
</head>
<body>
<pre id="log">Running benchmarks...</pre>
<script type="module" src="/bench.js"></script>
</body>
</html>`;

    server = createServer((request, response) => {
      const url = (request.url ?? '/').split('?')[0];
      if (url === '/' || url === '/index.html') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(indexHtml);
        return;
      }
      if (url === '/bench.js') {
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        response.end(bundleSource);
        return;
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('failed to bind benchmark server to a local port');
    }
    const url = `http://127.0.0.1:${address.port}/`;

    browser = await chromium.launch({
      headless: !options.headed,
      args: [
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
      ],
    });

    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];

    page.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('[bench]')) {
        console.log(text);
      } else if (message.type() === 'error' || message.type() === 'warning') {
        console.error(`[browser ${message.type()}] ${text}`);
      }
    });
    page.on('pageerror', (error) => {
      pageErrors.push(error);
      console.error(`[browser pageerror] ${error.message ?? error}`);
    });

    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => Boolean(globalThis.__coroutinesBench), null, {
      timeout: 30_000,
    });

    const runOptions = {};
    if (options.filter !== undefined) runOptions.filter = options.filter;
    if (options.group !== undefined) runOptions.group = options.group;
    if (options.samples !== undefined) runOptions.samples = options.samples;
    if (options.minSampleMs !== undefined) runOptions.minSampleMs = options.minSampleMs;

    const startedAt = Date.now();
    const response = await page.evaluate(
      (runArguments) => globalThis.__coroutinesBench.run(runArguments),
      runOptions,
    );
    const elapsedMs = Date.now() - startedAt;

    if (pageErrors.length > 0) {
      console.error(`[bench] page reported ${pageErrors.length} uncaught error(s)`);
    }
    if (response.results.length === 0) {
      console.error('[bench] no benchmarks matched the selection');
      process.exitCode = 1;
      return;
    }

    const packageJson = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
    const generatedAt = new Date();
    const report = {
      meta: {
        generatedAt: generatedAt.toISOString(),
        libraryVersion: packageJson.version,
        browserVersion: browser.version(),
        node: process.version,
        os: `${os.platform()} ${os.release()}`,
        cpu: os.cpus()[0]?.model?.trim() ?? 'unknown',
        cpuCount: os.cpus().length,
        samples: options.samples,
        minSampleMs: options.minSampleMs,
        filter: options.filter,
        group: options.group,
        wallTimeMs: elapsedMs,
      },
      environment: response.environment,
      results: response.results,
    };

    printConsoleReport(response.results);

    const failed = response.results.filter((result) => result.error);
    console.log('');
    console.log(
      `Ran ${response.results.length} benchmark(s) in ${(elapsedMs / 1000).toFixed(1)}s` +
        (failed.length > 0 ? ` — ${failed.length} failed` : ' — all completed'),
    );

    if (options.save) {
      const markdown = buildMarkdownReport(report);
      const stamp = timestampLabel(generatedAt);
      await mkdir(options.outDir, { recursive: true });

      const jsonPath = path.join(options.outDir, `bench-${stamp}.json`);
      const markdownPath = path.join(options.outDir, `bench-${stamp}.md`);
      await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      await writeFile(markdownPath, markdown, 'utf8');
      await writeFile(
        path.join(options.outDir, 'latest.json'),
        `${JSON.stringify(report, null, 2)}\n`,
        'utf8',
      );
      await writeFile(path.join(options.outDir, 'latest.md'), markdown, 'utf8');

      console.log(`Saved report: ${markdownPath}`);
      console.log(`Saved JSON:   ${jsonPath}`);
    }

    if (failed.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await new Promise((resolve) => server.close(resolve));
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
