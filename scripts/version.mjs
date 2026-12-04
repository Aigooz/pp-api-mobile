#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifestPath = path.join(root, 'version.json');
const xcodeConfigPath = path.join(root, 'ios', 'Version.xcconfig');
const androidBuildPath = path.join(root, 'app', 'build.gradle');
const xcodeProjectPath = path.join(root, 'ios', 'PpApiMobile.xcodeproj', 'project.pbxproj');
const iosInfoPlistPath = path.join(root, 'ios', 'PpApiMobile', 'Info.plist');
const readmePath = path.join(root, 'README.md');
export const SEMVER_STANDARD = 'SemVer 2.0.0';
export const RELEASE_KINDS = Object.freeze({
  patch: 'backward-compatible bug, UI, performance or security fix',
  minor: 'backward-compatible feature or capability',
  major: 'breaking incompatibility'
});
const releaseKinds = new Set(Object.keys(RELEASE_KINDS));
const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const releaseTagPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const maxAndroidVersionCode = 2100000000;
const ZERO = 0n;
const ONE = 1n;

function fail(message) {
  throw new Error(message);
}

function normalizeNewlines(value) {
  return String(value).replace(/\r\n/g, '\n');
}

export function parseVersion(value, label = 'version') {
  const text = String(value || '');
  const match = semverPattern.exec(text);
  if (!match) {
    fail(`${label} must be exact ${SEMVER_STANDARD} MAJOR.MINOR.PATCH without leading zeroes: ${text || '(empty)'}`);
  }
  return match.slice(1).map(part => BigInt(part));
}

export function compareVersions(left, right) {
  const a = parseVersion(left, 'left version');
  const b = parseVersion(right, 'right version');
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export function releaseTag(version) {
  parseVersion(version, 'release version');
  return `v${version}`;
}

export function validateReleaseTag(tag, version) {
  const text = String(tag || '');
  const match = releaseTagPattern.exec(text);
  if (!match) fail(`Release tag must be vMAJOR.MINOR.PATCH without leading zeroes: ${text || '(empty)'}`);
  parseVersion(version, 'version.json version');
  if (text !== `v${version}`) fail(`Release tag ${text} must exactly match version.json (v${version})`);
  return text;
}

export function nextVersion(current, kind) {
  if (!releaseKinds.has(kind)) {
    fail(`Unknown release kind "${kind}". Use patch (fix), minor (feature) or major (breaking).`);
  }
  let [major, minor, patch] = parseVersion(current, 'current version');
  if (kind === 'major') {
    major += ONE;
    minor = ZERO;
    patch = ZERO;
  } else if (kind === 'minor') {
    minor += ONE;
    patch = ZERO;
  } else {
    patch += ONE;
  }
  const value = `${major}.${minor}.${patch}`;
  parseVersion(value, 'next version');
  return value;
}

function validateReleaseEntry(entry, index) {
  if (!entry || typeof entry !== 'object') fail(`history[${index}] must be an object`);
  parseVersion(entry.version, `history[${index}].version`);
  if (!Number.isSafeInteger(entry.versionCode) || entry.versionCode < 1 || entry.versionCode > maxAndroidVersionCode) {
    fail(`history[${index}].versionCode must be an integer from 1 to ${maxAndroidVersionCode}`);
  }
  if (!Number.isFinite(Date.parse(entry.releasedAt))) fail(`history[${index}].releasedAt must be an ISO-8601 timestamp`);
  if (typeof entry.reason !== 'string' || entry.reason.trim().length < 6) {
    fail(`history[${index}].reason must contain at least 6 characters`);
  }
  if (index === 0) {
    if (entry.kind !== 'baseline') fail('The first history entry must be the baseline');
  } else if (!releaseKinds.has(entry.kind)) {
    fail(`history[${index}].kind must be patch, minor or major`);
  }
}

export function validateVersionDocument(document) {
  if (!document || typeof document !== 'object') fail('version.json must contain an object');
  if (document.schemaVersion !== 1) fail('version.json schemaVersion must be 1');
  const current = parseVersion(document.version);
  if (!Number.isSafeInteger(document.versionCode) || document.versionCode < 1 ||
      document.versionCode > maxAndroidVersionCode) {
    fail(`versionCode must be an integer from 1 to ${maxAndroidVersionCode}`);
  }
  if (!Array.isArray(document.history) || !document.history.length) fail('version.json history must not be empty');

  const seenVersions = new Set();
  const seenCodes = new Set();
  let previous = null;
  document.history.forEach((entry, index) => {
    validateReleaseEntry(entry, index);
    if (seenVersions.has(entry.version)) fail(`Duplicate version in history: ${entry.version}`);
    if (seenCodes.has(entry.versionCode)) fail(`Duplicate versionCode in history: ${entry.versionCode}`);
    seenVersions.add(entry.version);
    seenCodes.add(entry.versionCode);
    if (previous) {
      const expectedVersion = nextVersion(previous.version, entry.kind);
      if (entry.version !== expectedVersion) {
        fail(`history[${index}] must be ${previous.version} plus one ${entry.kind} increment (${expectedVersion}), got ${entry.version}`);
      }
      if (compareVersions(previous.version, entry.version) >= 0) fail('History versions must increase');
      if (entry.versionCode !== previous.versionCode + 1) {
        fail(`history[${index}].versionCode must be exactly previous + 1 (${previous.versionCode + 1})`);
      }
    }
    previous = entry;
  });

  const latest = document.history.at(-1);
  if (latest.version !== document.version || latest.versionCode !== document.versionCode) {
    fail('version/versionCode must equal the latest history entry');
  }
  const latestParts = parseVersion(document.version);
  const currentParts = current;
  if (latestParts.length !== currentParts.length) fail('version formatting is invalid');
  return document;
}

async function readText(file) {
  return normalizeNewlines(await readFile(file, 'utf8'));
}

async function readManifest() {
  return validateVersionDocument(JSON.parse((await readText(manifestPath)).replace(/^\uFEFF/, '')));
}

function expectedXcodeConfig(document) {
  return `APP_VERSION = ${document.version}\nAPP_BUILD_NUMBER = ${document.versionCode}\n`;
}

function countOccurrences(text, token) {
  return text.split(token).length - 1;
}

async function validateDerivedFiles(document) {
  const android = await readText(androidBuildPath);
  if (!/rootProject\.file\('version\.json'\)/.test(android)) {
    fail('app/build.gradle must read version.json as its version source');
  }
  if (!/versionCode\s+appVersionCode\b/.test(android) || !/versionName\s+appVersionName\b/.test(android)) {
    fail('app/build.gradle must use appVersionCode and appVersionName from version.json');
  }

  const xcodeConfig = await readText(xcodeConfigPath);
  if (xcodeConfig !== expectedXcodeConfig(document)) {
    fail('ios/Version.xcconfig is out of sync with version.json; run the version bump command');
  }

  const xcodeProject = await readText(xcodeProjectPath);
  if (countOccurrences(xcodeProject, 'baseConfigurationReference = A00000000000000000000028') !== 2) {
    fail('Both iOS target configurations must use Version.xcconfig');
  }
  if (countOccurrences(xcodeProject, 'MARKETING_VERSION = "$(APP_VERSION)"') !== 2 ||
      countOccurrences(xcodeProject, 'CURRENT_PROJECT_VERSION = "$(APP_BUILD_NUMBER)"') !== 2) {
    fail('iOS version settings must reference APP_VERSION and APP_BUILD_NUMBER');
  }

  const infoPlist = await readText(iosInfoPlistPath);
  if (!infoPlist.includes('<string>$(MARKETING_VERSION)</string>') ||
      !infoPlist.includes('<string>$(CURRENT_PROJECT_VERSION)</string>')) {
    fail('Info.plist must preserve the MARKETING_VERSION and CURRENT_PROJECT_VERSION references');
  }

  const readme = await readText(readmePath);
  if (!readme.includes(`当前版本为 \`${document.version}\``) || !readme.includes(`v${document.version}`)) {
    fail('README.md version references are out of sync with version.json');
  }
}

export async function checkVersionState() {
  const document = await readManifest();
  await validateDerivedFiles(document);
  return document;
}

function gitHasTag(tag) {
  const result = spawnSync('git', ['tag', '--list', tag], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) fail(`Unable to inspect Git tags: ${result.stderr.trim()}`);
  return result.stdout.trim() === tag;
}

function git(args, label) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) fail(`${label}: ${result.stderr.trim() || result.stdout.trim() || 'Git command failed'}`);
  return result.stdout.trim();
}

function requireReleasedTagForBump(version) {
  const tag = releaseTag(version);
  if (!gitHasTag(tag)) {
    fail(`Current version ${tag} is not tagged yet. Create and release ${tag} before bumping again.`);
  }
  const type = git(['cat-file', '-t', `refs/tags/${tag}`], `Unable to inspect ${tag}`);
  if (type !== 'tag') fail(`${tag} must be an annotated SemVer release tag`);
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', `refs/tags/${tag}^{commit}`, 'HEAD'], {
    cwd: root,
    encoding: 'utf8'
  });
  if (ancestor.status !== 0) fail(`${tag} must point to the current release history (an ancestor of HEAD)`);
}

function parseBumpArguments(args) {
  const kind = args.find(argument => !argument.startsWith('-'));
  const reasonIndex = args.indexOf('--reason');
  const reason = reasonIndex >= 0 ? args[reasonIndex + 1] : '';
  const unknown = args.filter((argument, index) =>
    argument !== kind && argument !== '--reason' && argument !== reason &&
    argument !== '--dry-run');
  if (kind && !releaseKinds.has(kind)) fail(`Unknown release kind "${kind}". Use patch, minor or major.`);
  if (!kind) fail('Specify a release kind: patch, minor or major');
  if (!reason || reason.trim().length < 6) fail('Add a meaningful --reason with at least 6 characters');
  if (unknown.length) fail(`Unknown arguments: ${unknown.join(' ')}`);
  return { kind, reason: reason.trim(), dryRun: args.includes('--dry-run') };
}

async function bumpVersion(args) {
  const document = await checkVersionState();
  const { kind, reason, dryRun } = parseBumpArguments(args);
  requireReleasedTagForBump(document.version);
  const version = nextVersion(document.version, kind);
  const versionCode = document.versionCode + 1;
  const next = {
    schemaVersion: 1,
    version,
    versionCode,
    history: [
      ...document.history,
      {
        version,
        versionCode,
        kind,
        releasedAt: new Date().toISOString(),
        reason
      }
    ]
  };
  validateVersionDocument(next);
  if (dryRun) {
    process.stdout.write(`Would bump ${document.version} -> ${version} (versionCode ${versionCode})\n`);
    return;
  }
  await writeFile(manifestPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  await writeFile(xcodeConfigPath, expectedXcodeConfig(next), 'utf8');
  let readme = await readText(readmePath);
  readme = readme.split(`v${document.version}`).join(`v${version}`);
  readme = readme.split(document.version).join(version);
  await writeFile(readmePath, readme, 'utf8');
  process.stdout.write(`Bumped ${document.version} (${document.versionCode}) -> ${version} (${versionCode})\n`);
}

async function createVersionTag() {
  const document = await checkVersionState();
  const tag = releaseTag(document.version);
  if (gitHasTag(tag)) fail(`Release tag ${tag} already exists and must never be reused`);
  const trackedChanges = git(['status', '--porcelain', '--untracked-files=no'], 'Unable to inspect the worktree');
  if (trackedChanges) fail('Commit all tracked release changes before creating the version tag');
  git(['tag', '-a', tag, '-m', `Release ${tag}`], `Unable to create ${tag}`);
  process.stdout.write(`Created annotated release tag ${tag}\n`);
}

async function checkVersionTag(args) {
  if (args.length > 1) fail('Specify at most one release tag');
  const document = await checkVersionState();
  const tag = args[0] || process.env.GITHUB_REF_NAME || '';
  if (!tag) fail('Specify the release tag, for example v1.41.8');
  validateReleaseTag(tag, document.version);
  process.stdout.write(`Release tag ${tag} exactly matches ${SEMVER_STANDARD} version ${document.version}\n`);
}

function usage() {
  return 'Usage: node scripts/version.mjs check | bump <patch|minor|major> --reason "..." [--dry-run] | tag | check-tag <vX.Y.Z>';
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'check') {
    const document = await checkVersionState();
    process.stdout.write(`Version ${document.version} (${document.versionCode}) is consistent across Android, iOS, README and history.\n`);
    return;
  }
  if (command === 'bump') {
    await bumpVersion(args);
    return;
  }
  if (command === 'tag') {
    await createVersionTag();
    return;
  }
  if (command === 'check-tag') {
    await checkVersionTag(args);
    return;
  }
  fail(usage());
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    process.stderr.write(`Version error: ${error.message}\n`);
    process.exitCode = 1;
  });
}
