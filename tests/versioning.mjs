import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareVersions,
  nextVersion,
  parseBumpArguments,
  parseVersion,
  releaseTag,
  validateAndroidVersionSource,
  validateReleaseTag,
  validateReleaseTagCommit,
  validateReleaseTagHistory,
  validateReleaseTagManifest,
  validateReleaseTagType,
  validateVersionDocument
} from '../scripts/version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(new URL('../version.json', import.meta.url), 'utf8'));
const androidSource = await readFile(new URL('../app/build.gradle', import.meta.url), 'utf8');

assert.equal(nextVersion('1.41.4', 'patch'), '1.41.5');
assert.equal(nextVersion('1.41.4', 'minor'), '1.42.0');
assert.equal(nextVersion('1.41.4', 'major'), '2.0.0');
assert.equal(nextVersion('0.0.0', 'patch'), '0.0.1');
assert.equal(nextVersion('1.99.999', 'minor'), '1.100.0');
assert.equal(nextVersion('1.99.999', 'major'), '2.0.0');
assert.throws(() => nextVersion('1.41.4', 'feature'), /Unknown release kind/);
assert.deepEqual(parseVersion('0.0.0').map(String), ['0', '0', '0']);
assert.deepEqual(parseVersion('999999999999999999999.2.3').map(String), ['999999999999999999999', '2', '3']);
for (const invalid of ['', '1', '1.2', '1.2.3.4', '1.02.3', '01.2.3', '1.2.03', 'v1.2.3',
  '1.2.3-beta', '1.2.3+build', ' 1.2.3', '1.2.3 ', '-1.2.3', '1.-2.3', '1.2.3.']) {
  assert.throws(() => parseVersion(invalid), /SemVer 2\.0\.0 MAJOR\.MINOR\.PATCH/);
}
assert.equal(compareVersions('999999999999999999999.0.0', '999999999999999999998.999.999'), 1);
assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
assert.equal(releaseTag('1.41.8'), 'v1.41.8');
assert.equal(validateReleaseTag('v1.41.8', '1.41.8'), 'v1.41.8');
assert.equal(validateReleaseTagType('v1.41.8', 'tag'), 'v1.41.8');
assert.throws(() => validateReleaseTagType('v1.41.8', 'commit'), /must be an annotated SemVer release tag/);
assert.equal(validateReleaseTagCommit('v1.41.8', 'aaa', 'aaa'), 'aaa');
assert.throws(() => validateReleaseTagCommit('v1.41.8', 'aaa', 'bbb'), /must point exactly to HEAD/);
const currentTag = releaseTag(manifest.version);
const differentVersion = nextVersion(manifest.version, 'patch');
const differentVersionCode = manifest.versionCode + 1;
assert.equal(validateReleaseTagManifest(currentTag, manifest, manifest.version, manifest.versionCode), manifest);
assert.equal(validateReleaseTagHistory(currentTag, manifest, manifest), manifest);
assert.throws(() => validateReleaseTagManifest(currentTag, manifest, differentVersion, differentVersionCode),
  /version\.json must match current/);
const rewrittenHistory = structuredClone(manifest);
rewrittenHistory.history[0].reason = 'rewritten historical release reason';
assert.throws(() => validateReleaseTagHistory(currentTag, rewrittenHistory, manifest),
  /history must exactly match the current immutable history/);
for (const invalidTag of ['1.41.8', 'V1.41.8', 'v1.41', 'v1.41.8.0', 'v1.041.8', 'v1.41.8-beta',
  'v1.41.8+build', 'release-v1.41.8']) {
  assert.throws(() => validateReleaseTag(invalidTag, '1.41.8'), /Release tag must be vMAJOR\.MINOR\.PATCH/);
}
assert.throws(() => validateReleaseTag(currentTag, differentVersion), /must exactly match version\.json/);
assert.throws(() => validateVersionDocument({
  schemaVersion: 1,
  version: '1.01.0',
  versionCode: 55,
  history: [{ version: '1.01.0', versionCode: 55, kind: 'baseline', releasedAt: new Date().toISOString(), reason: 'invalid format' }]
}), /SemVer 2\.0\.0 MAJOR\.MINOR\.PATCH/);
assert.throws(() => validateVersionDocument({
  schemaVersion: 1,
  version: '1.43.0',
  versionCode: 56,
  history: [
    { version: '1.41.4', versionCode: 54, kind: 'baseline', releasedAt: '2026-11-30T18:54:24Z', reason: 'baseline release' },
    { version: '1.43.0', versionCode: 56, kind: 'minor', releasedAt: new Date().toISOString(), reason: 'skipped version' }
  ]
}), /plus one minor increment/);
assert.throws(() => validateVersionDocument({
  schemaVersion: 1,
  version: '1.41.5',
  versionCode: 56,
  history: [
    { version: '1.41.4', versionCode: 54, kind: 'baseline', releasedAt: '2026-11-30T18:54:24Z', reason: 'baseline release' },
    { version: '1.41.5', versionCode: 56, kind: 'patch', releasedAt: new Date().toISOString(), reason: 'skipped build number' }
  ]
}), /versionCode must be exactly previous \+ 1/);
for (const releasedAt of ['2026-02-30T00:00:00Z', '2026-01-01', '12', '2026-01-01T00:00:00+08:00']) {
  assert.throws(() => validateVersionDocument({
    schemaVersion: 1,
    version: '1.41.5',
    versionCode: 55,
    history: [
      { version: '1.41.4', versionCode: 54, kind: 'baseline', releasedAt: '2026-11-30T18:54:24Z', reason: 'baseline release' },
      { version: '1.41.5', versionCode: 55, kind: 'patch', releasedAt, reason: 'invalid timestamp test' }
    ]
  }), /releasedAt must be an ISO-8601 UTC timestamp/);
}
assert.deepEqual(parseBumpArguments(['patch', '--reason', '修复兼容问题', '--dry-run']), {
  kind: 'patch',
  reason: '修复兼容问题',
  dryRun: true
});
assert.throws(() => parseBumpArguments(['patch', '--reason', '修复兼容问题', 'patch']), /at most once/);
assert.throws(() => parseBumpArguments(['patch', '--reason', '修复兼容问题', '--reason', '再次修复']), /at most once/);
assert.throws(() => parseBumpArguments(['patch', '--reason', '修复兼容问题', '--dry-run', '--dry-run']), /at most once/);
assert.throws(() => parseBumpArguments(['patch', '--reason', '-dry-run']), /meaningful --reason/);
assert.throws(() => parseBumpArguments(['feature', '--reason', '修复兼容问题']), /Unknown release kind/);
assert.throws(() => parseBumpArguments(['patch', '--reason', '短']), /meaningful --reason/);
assert.throws(() => parseBumpArguments(['patch', '--reason', '--dry-run']), /meaningful --reason/);
assert.throws(() => parseBumpArguments(['patch', '--reason', '修复兼容问题', '--unknown']), /Unknown argument/);
assert.equal(validateAndroidVersionSource(androidSource), androidSource);
validateAndroidVersionSource(`${androidSource}\n// versionCode 999`);
assert.throws(() => validateAndroidVersionSource(`${androidSource}\nversionCode 999`), /must not override versionCode/);
assert.throws(() => validateAndroidVersionSource(`${androidSource}\nversionCode appVersionCode`),
  /exactly one active version source/);

const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'version.mjs'), 'check'], {
  cwd: root,
  encoding: 'utf8'
});
assert.equal(result.status, 0, result.stderr || result.stdout);
assert.match(result.stdout, /is consistent across Android, iOS, README and history/);
const extraCheckArgument = spawnSync(process.execPath, [
  path.join(root, 'scripts', 'version.mjs'),
  'check',
  '--help'
], {
  cwd: root,
  encoding: 'utf8'
});
assert.notEqual(extraCheckArgument.status, 0);
assert.match(extraCheckArgument.stderr, /does not accept arguments/);
const invalidTagResult = spawnSync(process.execPath, [
  path.join(root, 'scripts', 'version.mjs'),
  'check-tag',
  `${currentTag}-invalid`
], {
  cwd: root,
  encoding: 'utf8'
});
assert.notEqual(invalidTagResult.status, 0);
assert.match(invalidTagResult.stderr, /Release tag must be vMAJOR\.MINOR\.PATCH/);
console.log(
  'Versioning: strict SemVer, tag manifest/HEAD gates, monotonic versionCode, bump arguments and source sync passed'
);
