import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareVersions,
  nextVersion,
  parseVersion,
  releaseTag,
  validateReleaseTag,
  validateVersionDocument
} from '../scripts/version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(new URL('../version.json', import.meta.url), 'utf8'));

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
for (const invalidTag of ['1.41.8', 'V1.41.8', 'v1.41', 'v1.41.8.0', 'v1.041.8', 'v1.41.8-beta',
  'v1.41.8+build', 'release-v1.41.8']) {
  assert.throws(() => validateReleaseTag(invalidTag, '1.41.8'), /Release tag must be vMAJOR\.MINOR\.PATCH/);
}
assert.throws(() => validateReleaseTag('v1.41.9', '1.41.8'), /must exactly match version\.json/);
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

const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'version.mjs'), 'check'], {
  cwd: root,
  encoding: 'utf8'
});
assert.equal(result.status, 0, result.stderr || result.stdout);
assert.match(result.stdout, /is consistent across Android, iOS, README and history/);
const tagResult = spawnSync(process.execPath, [path.join(root, 'scripts', 'version.mjs'), 'check-tag', `v${manifest.version}`], {
  cwd: root,
  encoding: 'utf8'
});
assert.equal(tagResult.status, 0, tagResult.stderr || tagResult.stdout);
assert.match(tagResult.stdout, /exactly matches SemVer 2\.0\.0/);
console.log('Versioning: strict SemVer 2.0.0 X.Y.Z progression, vX.Y.Z tags, monotonic versionCode and native sync passed');
