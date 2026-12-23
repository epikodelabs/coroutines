#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const options = {
  packageName: '@epikodelabs/coroutines',
  version: '',
  tarball: '',
  mode: '',
  timeoutSeconds: 300,
  intervalSeconds: 15,
};

function usage() {
  return [
    'Usage: node scripts/verify-registry.mjs --tarball <file> --version <version> <mode>',
    '',
    'Modes:',
    '  --check-existing  Fail unless an existing version is byte-identical to the tarball and carries npm provenance.',
    '  --verify          Wait for the published version, then verify integrity, signatures, provenance, and tarball bytes.',
    '',
    'Options:',
    '  --package <name>  Package name (default: @epikodelabs/coroutines).',
    '  --timeout <s>     Verification timeout in seconds (default: 300).',
    '  --interval <s>    Poll interval in seconds (default: 15).',
  ].join('\n');
}

for (let index = 2; index < process.argv.length; index += 1) {
  const argument = process.argv[index];

  switch (argument) {
    case '--package':
      options.packageName = process.argv[++index];
      break;
    case '--version':
      options.version = process.argv[++index];
      break;
    case '--tarball':
      options.tarball = process.argv[++index];
      break;
    case '--check-existing':
      options.mode = 'check';
      break;
    case '--verify':
      options.mode = 'verify';
      break;
    case '--timeout':
      options.timeoutSeconds = Number(process.argv[++index]);
      break;
    case '--interval':
      options.intervalSeconds = Number(process.argv[++index]);
      break;
    case '--help':
    case '-h':
      console.log(usage());
      process.exit(0);
      break;
    default:
      throw new Error(`unknown argument: ${argument}\n\n${usage()}`);
  }
}

if (options.mode !== 'check' && options.mode !== 'verify') {
  throw new Error(`exactly one of --check-existing or --verify is required.\n\n${usage()}`);
}

if (!options.version || !options.tarball) {
  throw new Error(`--version and --tarball are required.\n\n${usage()}`);
}

if (
  !Number.isFinite(options.timeoutSeconds) ||
  options.timeoutSeconds <= 0 ||
  !Number.isFinite(options.intervalSeconds) ||
  options.intervalSeconds <= 0
) {
  throw new Error('--timeout and --interval must be positive numbers.');
}

const tarballPath = path.resolve(options.tarball);
let tarball;

try {
  tarball = await readFile(tarballPath);
} catch (error) {
  console.error(
    `error: cannot read the release tarball ${tarballPath} (${error.message}).`,
  );
  process.exit(1);
}

const localIntegrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
const registryUrl = `https://registry.npmjs.org/${encodeURIComponent(
  options.packageName,
)}/${encodeURIComponent(options.version)}`;

function writeOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  } else {
    console.log(`${name}=${value}`);
  }
}

async function fetchMetadata() {
  const response = await fetch(registryUrl, {
    headers: {
      accept: 'application/json',
      'user-agent': 'coroutines-release-verifier',
    },
  });

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw new Error(
      `the npm registry returned ${response.status} ${response.statusText} for ${options.packageName}@${options.version}.`,
    );
  }

  return response.json();
}

function assertIdentityAndIntegrity(metadata) {
  if (metadata.name && metadata.name !== options.packageName) {
    throw new Error(
      `the registry returned package "${metadata.name}", expected "${options.packageName}".`,
    );
  }

  if (metadata.version && metadata.version !== options.version) {
    throw new Error(
      `the registry returned version "${metadata.version}", expected "${options.version}".`,
    );
  }

  const publishedIntegrity = metadata.dist?.integrity;

  if (!publishedIntegrity) {
    throw new Error('the registry metadata has no dist.integrity value.');
  }

  if (publishedIntegrity !== localIntegrity) {
    throw new Error(
      `the registry integrity (${publishedIntegrity}) does not match the local tarball (${localIntegrity}). A published version cannot be replaced; bump the version and release again.`,
    );
  }
}

function assertSignaturesAndProvenance(metadata) {
  const signatures = metadata.dist?.signatures;

  if (!Array.isArray(signatures) || signatures.length === 0) {
    throw new Error(
      'the registry metadata has no dist.signatures; the package was not published with a registry signature.',
    );
  }

  const attestations = metadata.dist?.attestations;

  if (!attestations?.provenance) {
    throw new Error(
      'the registry metadata has no npm provenance attestation. This version was not published by the trusted GitHub Actions workflow; bump the version and release again.',
    );
  }

  return attestations;
}

async function downloadPublishedTarball(metadata, deadline) {
  const tarballUrl = metadata.dist?.tarball;

  if (!tarballUrl) {
    throw new Error('the registry metadata has no dist.tarball URL.');
  }

  let lastError;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(tarballUrl, {
        headers: { 'user-agent': 'coroutines-release-verifier' },
      });

      if (!response.ok) {
        throw new Error(
          `the tarball download returned ${response.status} ${response.statusText}.`,
        );
      }

      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      await sleep(options.intervalSeconds * 1000);
    }
  }

  throw new Error(
    `timed out downloading the published tarball: ${lastError?.message ?? 'no response'}`,
  );
}

async function checkExisting() {
  const metadata = await fetchMetadata();

  if (!metadata) {
    writeOutput('already_published', 'false');
    console.log(
      `${options.packageName}@${options.version} is not published yet; the workflow will publish it.`,
    );
    return;
  }

  assertIdentityAndIntegrity(metadata);
  assertSignaturesAndProvenance(metadata);
  writeOutput('already_published', 'true');
  console.log(
    `${options.packageName}@${options.version} is already published with matching bytes, registry signatures, and npm provenance; skipping npm publish.`,
  );
}

async function verifyPublished() {
  const deadline = Date.now() + options.timeoutSeconds * 1000;
  let metadata;
  let lastError;

  while (Date.now() < deadline) {
    try {
      const nextMetadata = await fetchMetadata();

      if (nextMetadata) {
        metadata = nextMetadata;
      }
    } catch (error) {
      lastError = error;
    }

    if (metadata) {
      // Integrity is immutable once the version exists; fail immediately
      // instead of waiting out the timeout for a genuine mismatch.
      assertIdentityAndIntegrity(metadata);

      try {
        assertSignaturesAndProvenance(metadata);
        break;
      } catch (error) {
        lastError = error;
      }
    }

    await sleep(options.intervalSeconds * 1000);
  }

  if (!metadata) {
    throw new Error(
      `timed out waiting for ${options.packageName}@${options.version} to appear in the registry: ${lastError?.message ?? 'not found'}`,
    );
  }

  const attestations = assertSignaturesAndProvenance(metadata);
  const publishedTarball = await downloadPublishedTarball(metadata, deadline);
  const publishedIntegrity = `sha512-${createHash('sha512')
    .update(publishedTarball)
    .digest('base64')}`;

  if (publishedIntegrity !== localIntegrity) {
    throw new Error(
      `the published tarball (${publishedIntegrity}) is not byte-identical to the release artifact (${localIntegrity}).`,
    );
  }

  console.log(
    `Verified ${options.packageName}@${options.version}: registry bytes match the release artifact.`,
  );
  console.log(
    `  registry signatures: ${metadata.dist.signatures.length}`,
  );
  console.log(
    `  npm provenance: ${attestations.url ?? 'present'}${
      attestations.provenance?.predicateType
        ? ` (${attestations.provenance.predicateType})`
        : ''
    }`,
  );
}

try {
  if (options.mode === 'check') {
    await checkExisting();
  } else {
    await verifyPublished();
  }
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
