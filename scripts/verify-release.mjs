#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageName = '@epikodelabs/coroutines';
const libraryManifestPath = 'projects/libraries/coroutines/package.json';
const semverPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const errors = [];

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function fail(message) {
  errors.push(message);
}

const [rootManifest, libraryManifest, lockfile] = await Promise.all([
  readJson(path.join(root, 'package.json')),
  readJson(path.join(root, libraryManifestPath)),
  readJson(path.join(root, 'package-lock.json')),
]);

const version = libraryManifest.version;

if (libraryManifest.name !== packageName) {
  fail(`${libraryManifestPath} must be named "${packageName}", found "${libraryManifest.name}".`);
}

if (!semverPattern.test(version)) {
  fail(
    `${libraryManifestPath} has an invalid version "${version}". Use an exact semver release version.`,
  );
}

if (rootManifest.version !== version) {
  fail(
    `The root package version (${rootManifest.version}) and the published package version (${version}) must match.`,
  );
}

if (rootManifest.private !== true) {
  fail('The root package.json must set "private": true so a release can only publish dist/coroutines.');
}

for (const lockVersion of [lockfile.version, lockfile.packages?.['']?.version].filter(Boolean)) {
  if (lockVersion !== version) {
    fail(
      `package-lock.json records version ${lockVersion}, but the release version is ${version}. Run npm install and commit the lockfile.`,
    );
  }
}

const expectedRepository = `https://github.com/${process.env.GITHUB_REPOSITORY ?? 'epikodelabs/coroutines'}`;
const declaredRepository = libraryManifest.repository?.url
  ?.replace(/\.git$/, '')
  .replace(/\/+$/, '');

if (libraryManifest.repository?.type !== 'git') {
  fail(`${libraryManifestPath} must declare repository.type as "git" for npm provenance.`);
}

if (declaredRepository !== expectedRepository) {
  fail(
    `The published package repository (${declaredRepository ?? 'missing'}) must match ${expectedRepository} for npm provenance.`,
  );
}

const refType = process.env.GITHUB_REF_TYPE;
const refName = process.env.GITHUB_REF_NAME;

if (refType === 'tag') {
  const tagVersion = refName?.replace(/^v/, '');

  if (!tagVersion || !semverPattern.test(tagVersion)) {
    fail(
      `The release tag "${refName ?? ''}" is not an exact semver version. Tag the release as "<version>" or "v<version>".`,
    );
  } else if (tagVersion !== version) {
    fail(
      `The release tag "${refName}" does not match the package version "${version}". Update both package.json files before tagging.`,
    );
  }
}

if (errors.length > 0) {
  for (const message of errors) {
    console.error(`error: ${message}`);
  }
  process.exit(1);
}

const npmTag = version.includes('-') ? 'next' : 'latest';

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\nnpm_tag=${npmTag}\n`);
}

console.log(`Verified release metadata for ${packageName}@${version} (npm dist-tag: ${npmTag}).`);

if (refType === 'tag') {
  console.log(`Tag ${refName} matches the package version.`);
} else {
  console.log(
    'No release tag context; tag/version matching is enforced when this workflow runs on a tag.',
  );
}
