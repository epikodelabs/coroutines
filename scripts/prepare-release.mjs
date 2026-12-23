#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist', 'coroutines');
const releaseDir = path.join(root, 'dist', 'release');
const packPath = path.join(releaseDir, 'pack.json');
const packageName = '@epikodelabs/coroutines';

const errors = [];

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function fail(message) {
  errors.push(message);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectExportTargets(value, targets) {
  if (typeof value === 'string') {
    targets.push(value);
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectExportTargets(item, targets);
    }
    return;
  }

  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) {
      collectExportTargets(item, targets);
    }
  }
}

let packOutput;
try {
  packOutput = await readJson(packPath);
} catch (error) {
  console.error(
    `error: cannot read ${path.relative(root, packPath)} (${error.message}). Run "npm pack ./dist/coroutines --pack-destination dist/release --json > dist/release/pack.json" first.`,
  );
  process.exit(1);
}

const entry = Array.isArray(packOutput) ? packOutput[0] : Object.values(packOutput)[0];

if (!entry || typeof entry !== 'object') {
  console.error(`error: ${path.relative(root, packPath)} does not contain a npm pack result.`);
  process.exit(1);
}

const distManifest = await readJson(path.join(distDir, 'package.json'));
const expectedVersion = process.env.RELEASE_VERSION || distManifest.version;

if (distManifest.name !== packageName) {
  fail(`dist/coroutines/package.json is named "${distManifest.name}", expected "${packageName}".`);
}

if (distManifest.private === true) {
  fail('dist/coroutines/package.json is private; a private package cannot be published to npm.');
}

if (entry.name !== distManifest.name) {
  fail(`npm pack produced "${entry.name}", expected "${distManifest.name}".`);
}

if (distManifest.version !== expectedVersion) {
  fail(
    `dist/coroutines/package.json has version "${distManifest.version}", expected "${expectedVersion}". Rebuild after updating the version.`,
  );
}

if (entry.version !== expectedVersion) {
  fail(`npm pack produced version "${entry.version}", expected "${expectedVersion}".`);
}

const expectedFilename = `${distManifest.name.replace(/^@/, '').replace(/\//g, '-')}-${expectedVersion}.tgz`;

if (entry.filename !== expectedFilename) {
  fail(`npm pack produced "${entry.filename}", expected "${expectedFilename}".`);
}

const tarballPath = path.join(releaseDir, entry.filename);
let tarball;
let tarballStat;

try {
  tarballStat = await stat(tarballPath);
  tarball = await readFile(tarballPath);
} catch (error) {
  console.error(
    `error: cannot read the packed tarball ${path.relative(root, tarballPath)} (${error.message}).`,
  );
  process.exit(1);
}

const files = new Set(
  (Array.isArray(entry.files) ? entry.files : [])
    .map((file) => file?.path)
    .filter((file) => typeof file === 'string'),
);

if (files.size === 0) {
  fail('npm pack reported no files; refusing to release an empty package.');
}

const bundleBase = 'epikodelabs-coroutines';
const requiredFiles = [
  'package.json',
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  `fesm2022/${bundleBase}.mjs`,
  `fesm2022/${bundleBase}.mjs.map`,
  `types/${bundleBase}.d.ts`,
];

for (const file of requiredFiles) {
  if (!files.has(file)) {
    fail(`missing required file in the tarball: ${file}`);
  }
}

for (const key of ['.', './package.json']) {
  if (!distManifest.exports || !(key in distManifest.exports)) {
    fail(`missing package export: ${key}`);
  }
}

const exportTargets = [];
collectExportTargets(distManifest.exports ?? {}, exportTargets);

for (const target of new Set(exportTargets)) {
  if (!target.startsWith('./')) {
    fail(`the exports map target must start with "./": ${target}`);
    continue;
  }

  const normalized = path.posix.normalize(target.slice(2));

  if (normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    fail(`export target escapes the package: ${target}`);
    continue;
  }

  if (!files.has(normalized)) {
    fail(`export target is not present in the tarball: ${target}`);
  }
}

const legacyTargets = ['main', 'module', 'typings', 'types']
  .map((field) => distManifest[field])
  .filter((target) => typeof target === 'string');

for (const target of new Set(legacyTargets)) {
  const normalized = path.posix.normalize(
    target.startsWith('./') ? target.slice(2) : target,
  );

  if (normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    fail(`legacy entry point escapes the package: ${target}`);
    continue;
  }

  if (!files.has(normalized)) {
    fail(`legacy entry point is not present in the tarball: ${target}`);
  }
}

const forbiddenFiles = [
  [/^src\//, 'source directory'],
  [/^projects\//, 'workspace source'],
  [/^bench\//, 'benchmark harness'],
  [/^docs\//, 'workspace documentation'],
  [/^node_modules\//, 'node_modules'],
  [/^\.git(?:\/|$)/, 'git metadata'],
  [/^\.gitignore$/, 'git metadata'],
  [/^\.npmignore$/, '.npmignore'],
  [/^\.npmrc$/, 'npm config'],
  [/(?:^|\/)\.env(?:\.|$)/, 'environment file'],
  [/\.(?:pem|key|p12|pfx)$/, 'private key material'],
  [/\.tgz$/, 'nested tarball'],
  [/^package-lock\.json$/, 'lockfile'],
  [/(?:^|\/)\.DS_Store$/, 'OS metadata'],
  [/^tsconfig(?:\.[^/]+)?\.json$/, 'TypeScript config'],
];

for (const file of files) {
  for (const [pattern, label] of forbiddenFiles) {
    if (pattern.test(file)) {
      fail(`forbidden ${label} in the package: ${file}`);
    }
  }
}

let changelog = '';
try {
  changelog = await readFile(path.join(distDir, 'CHANGELOG.md'), 'utf8');
} catch (error) {
  fail(`cannot read dist/coroutines/CHANGELOG.md: ${error.message}`);
}

if (
  changelog &&
  !new RegExp(`^##\\s+\\[?${escapeRegExp(expectedVersion)}\\]?(?:\\s|$)`, 'm').test(changelog)
) {
  fail(
    `CHANGELOG.md has no "## ${expectedVersion}" heading. Move the Unreleased notes under a released version heading before tagging.`,
  );
}

const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
const sha256 = createHash('sha256').update(tarball).digest('hex');

if (!entry.integrity?.startsWith('sha512-')) {
  fail('npm pack did not report a sha512 integrity value.');
} else if (entry.integrity !== integrity) {
  fail(`npm pack integrity (${entry.integrity}) does not match the tarball on disk (${integrity}).`);
}

if (errors.length > 0) {
  for (const message of errors) {
    console.error(`error: ${message}`);
  }
  process.exit(1);
}

await writeFile(path.join(releaseDir, 'SHA256SUMS'), `${sha256}  ${entry.filename}\n`);

const relativeTarball = path.relative(root, tarballPath).split(path.sep).join('/');

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    [
      `tarball=${relativeTarball}`,
      `tarball_name=${entry.filename}`,
      `integrity=${integrity}`,
      `sha256=${sha256}`,
      `size=${tarballStat.size}`,
      `file_count=${files.size}`,
      '',
    ].join('\n'),
  );
}

console.log(
  `Verified ${distManifest.name}@${expectedVersion}: ${entry.filename} (${files.size} files, ${(tarballStat.size / 1024).toFixed(0)} KB).`,
);
console.log(`  integrity: ${integrity}`);
console.log(`  sha256:    ${sha256}`);
