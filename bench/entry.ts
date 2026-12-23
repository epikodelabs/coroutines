import { runBenchmarks, type BenchDefinition, type BenchResult, type RunOptions } from './harness';
import { registerActorBenchmarks } from './suites/actors.bench';
import { registerCoordinationBenchmarks } from './suites/coordination.bench';
import { registerCoroutineBenchmarks } from './suites/coroutines.bench';

registerCoordinationBenchmarks();
registerCoroutineBenchmarks();
registerActorBenchmarks();

export interface BrowserEnvironment {
  userAgent: string;
  platform: string;
  hardwareConcurrency: number | null;
  deviceMemoryGiB: number | null;
  crossOriginIsolated: boolean;
}

export interface BenchRunResponse {
  environment: BrowserEnvironment;
  results: BenchResult[];
}

interface BenchApi {
  run(options: RunOptions): Promise<BenchRunResponse>;
}

function collectEnvironment(): BrowserEnvironment {
  const navigatorWithExtras = navigator as Navigator & {
    deviceMemory?: number;
    userAgentData?: { platform?: string };
  };

  return {
    userAgent: navigatorWithExtras.userAgent,
    platform: navigatorWithExtras.userAgentData?.platform ?? navigatorWithExtras.platform,
    hardwareConcurrency: navigatorWithExtras.hardwareConcurrency ?? null,
    deviceMemoryGiB: navigatorWithExtras.deviceMemory ?? null,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
  };
}

async function run(options: RunOptions): Promise<BenchRunResponse> {
  const results = await runBenchmarks(
    options,
    (definition: BenchDefinition, index: number, total: number) => {
      console.log(`[bench] (${index + 1}/${total}) ${definition.group} :: ${definition.name}`);
    },
  );

  return { environment: collectEnvironment(), results };
}

(globalThis as unknown as { __coroutinesBench?: BenchApi }).__coroutinesBench = {
  run,
};
