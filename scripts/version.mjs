#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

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
const isoUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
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

export function validateReleaseTagType(tag, objectType) {
  if (objectType !== 'tag') fail(`${tag} must be an annotated SemVer release tag`);
  return tag;
}

export function validateReleaseTagCommit(tag, tagCommit, headCommit) {
  if (!tagCommit || !headCommit || tagCommit !== headCommit) {
    fail(`Release tag ${tag} must point exactly to HEAD (${headCommit || '(unknown)'}), got ${tagCommit || '(unknown)'}`);
  }
  return tagCommit;
}

export function validateReleaseTagManifest(tag, taggedDocument, expectedVersion, expectedVersionCode) {
  validateVersionDocument(taggedDocument);
  validateReleaseTag(tag, taggedDocument.version);
  if (taggedDocument.version !== expectedVersion || taggedDocument.versionCode !== expectedVersionCode) {
    fail(`Release tag ${tag} version.json must match current ${expectedVersion} (${expectedVersionCode}), ` +
      `got ${taggedDocument.version} (${taggedDocument.versionCode})`);
  }
  return taggedDocument;
}

export function validateReleaseTagHistory(tag, taggedDocument, expectedDocument) {
  validateReleaseTagManifest(
    tag,
    taggedDocument,
    expectedDocument.version,
    expectedDocument.versionCode
  );
  if (!isDeepStrictEqual(taggedDocument, expectedDocument)) {
    fail(`Release tag ${tag} version.json history must exactly match the current immutable history`);
  }
  return taggedDocument;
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
  if (typeof entry.releasedAt !== 'string' || !isoUtcPattern.test(entry.releasedAt) ||
      !Number.isFinite(Date.parse(entry.releasedAt)) ||
      (entry.releasedAt !== new Date(entry.releasedAt).toISOString() &&
        entry.releasedAt !== new Date(entry.releasedAt).toISOString().replace(/\.000Z$/, 'Z'))) {
    fail(`history[${index}].releasedAt must be an ISO-8601 UTC timestamp`);
  }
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

function countMatches(text, pattern) {
  return [...text.matchAll(pattern)].length;
}

export function validateAndroidVersionSource(android) {
  const executableAndroid = android
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '');
  const requiredAndroidLines = [
    "def appVersion = new JsonSlurper().parse(rootProject.file('version.json'))",
    'def appVersionName = String.valueOf(appVersion.version)',
    'def appVersionCode = appVersion.versionCode as int',
    'versionCode appVersionCode',
    'versionName appVersionName'
  ];
  for (const line of requiredAndroidLines) {
    if (!executableAndroid.includes(line)) {
      fail(`app/build.gradle must contain active version line: ${line}`);
    }
  }
  if (countMatches(executableAndroid, /(?:^|\n)\s*(?:def\s+)?appVersionCode\s*=(?!=)/gm) !== 1 ||
      countMatches(executableAndroid, /(?:^|\n)\s*(?:def\s+)?appVersionName\s*=(?!=)/gm) !== 1 ||
      countOccurrences(executableAndroid, 'versionCode appVersionCode') !== 1 ||
      countOccurrences(executableAndroid, 'versionName appVersionName') !== 1) {
    fail('app/build.gradle must have exactly one active version source and one version assignment pair');
  }
  if (/^\s*versionCode\s+(?!appVersionCode\b)\S+/m.test(executableAndroid) ||
      /^\s*versionName\s+(?!appVersionName\b)\S+/m.test(executableAndroid)) {
    fail('app/build.gradle must not override versionCode or versionName with another active value');
  }
  return android;
}

async function validateDerivedFiles(document) {
  validateAndroidVersionSource(await readText(androidBuildPath));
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

function readGitFile(ref, file, label) {
  return git(['show', `${ref}:${file}`], label);
}

function readGitJson(ref, file, label) {
  const text = readGitFile(ref, file, label).replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${label}: invalid JSON (${error.message})`);
  }
}

function requireReleasedTagForBump(document) {
  const { version, versionCode } = document;
  const tag = releaseTag(version);
  if (!gitHasTag(tag)) {
    fail(`Current version ${tag} is not tagged yet. Create and release ${tag} before bumping again.`);
  }
  const type = git(['cat-file', '-t', `refs/tags/${tag}`], `Unable to inspect ${tag}`);
  validateReleaseTagType(tag, type);
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', `refs/tags/${tag}^{commit}`, 'HEAD'], {
    cwd: root,
    encoding: 'utf8'
  });
  if (ancestor.status !== 0) fail(`${tag} must point to the current release history (an ancestor of HEAD)`);
  const taggedDocument = readGitJson(tag, 'version.json', `Unable to read version.json from ${tag}`);
  validateReleaseTagHistory(tag, taggedDocument, document);
}

export function parseBumpArguments(args) {
  let kind = '';
  let reason = '';
  let reasonSeen = false;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--dry-run') {
      if (dryRun) fail('Specify --dry-run at most once');
      dryRun = true;
      continue;
    }
    if (argument === '--reason') {
      if (reasonSeen) fail('Specify --reason at most once');
      if (index + 1 >= args.length) fail('Add a meaningful --reason with at least 6 characters');
      reason = args[index + 1];
      if (reason.startsWith('-')) fail('Add a meaningful --reason with at least 6 characters');
      reasonSeen = true;
      index += 1;
      continue;
    }
    if (argument.startsWith('-')) fail(`Unknown argument: ${argument}`);
    if (kind) fail(`Specify the release kind at most once: ${kind}`);
    if (!releaseKinds.has(argument)) fail(`Unknown release kind "${argument}". Use patch, minor or major.`);
    kind = argument;
  }
  if (!kind) fail('Specify a release kind: patch, minor or major');
  if (!reasonSeen || reason.trim().length < 6) fail('Add a meaningful --reason with at least 6 characters');
  return { kind, reason: reason.trim(), dryRun };
}

async function bumpVersion(args) {
  const { kind, reason, dryRun } = parseBumpArguments(args);
  const document = await checkVersionState();
  requireReleasedTagForBump(document);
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
  const type = git(['cat-file', '-t', `refs/tags/${tag}`], `Unable to inspect ${tag}`);
  validateReleaseTagType(tag, type);
  const tagCommit = git(['rev-parse', `refs/tags/${tag}^{commit}`], `Unable to resolve ${tag} to a commit`);
  const headCommit = git(['rev-parse', 'HEAD'], 'Unable to resolve HEAD');
  validateReleaseTagCommit(tag, tagCommit, headCommit);
  const taggedDocument = readGitJson(tag, 'version.json', `Unable to read version.json from ${tag}`);
  validateReleaseTagHistory(tag, taggedDocument, document);
  process.stdout.write(`Release tag ${tag} exactly matches ${SEMVER_STANDARD} version ${document.version}\n`);
}

async function checkRelease(args) {
  if (args.length > 1) fail('Specify at most one release tag');
  const document = await checkVersionState();
  const tag = args[0] || process.env.GITHUB_REF_NAME || '';
  if (!tag) fail('Specify the release tag, for example v1.41.8');
  validateReleaseTag(tag, document.version);
  const type = git(['cat-file', '-t', `refs/tags/${tag}`], `Unable to inspect ${tag}`);
  validateReleaseTagType(tag, type);
  const tagCommit = git(['rev-parse', `refs/tags/${tag}^{commit}`], `Unable to resolve ${tag} to a commit`);
  const headCommit = git(['rev-parse', 'HEAD'], 'Unable to resolve HEAD');
  validateReleaseTagCommit(tag, tagCommit, headCommit);
  const taggedDocument = readGitJson(tag, 'version.json', `Unable to read version.json from ${tag}`);
  validateReleaseTagHistory(tag, taggedDocument, document);
  const trackedChanges = git(['status', '--porcelain', '--untracked-files=no'], 'Unable to inspect the worktree');
  if (trackedChanges) fail(`Release ${tag} cannot be built from a worktree with tracked changes`);
  process.stdout.write(`Release ${tag} is committed at HEAD ${headCommit} and is ready to build\n`);
}

function usage() {
  return 'Usage: node scripts/version.mjs check | bump <patch|minor|major> --reason "..." [--dry-run] | tag | check-tag <vX.Y.Z> | check-release <vX.Y.Z>';
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'check') {
    if (args.length) fail('The check command does not accept arguments');
    const document = await checkVersionState();
    process.stdout.write(`Version ${document.version} (${document.versionCode}) is consistent across Android, iOS, README and history.\n`);
    return;
  }
  if (command === 'bump') {
    await bumpVersion(args);
    return;
  }
  if (command === 'tag') {
    if (args.length) fail('The tag command does not accept arguments');
    await createVersionTag();
    return;
  }
  if (command === 'check-tag') {
    await checkVersionTag(args);
    return;
  }
  if (command === 'check-release') {
    await checkRelease(args);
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
