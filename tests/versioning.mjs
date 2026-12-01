import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextVersion, validateVersionDocument } from '../scripts/version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

assert.equal(nextVersion('1.41.4', 'patch'), '1.41.5');
assert.equal(nextVersion('1.41.4', 'minor'), '1.42.0');
assert.equal(nextVersion('1.41.4', 'major'), '2.0.0');
assert.throws(() => nextVersion('1.41.4', 'feature'), /Unknown release kind/);
assert.throws(() => validateVersionDocument({
  schemaVersion: 1,
  version: '1.01.0',
  versionCode: 55,
  history: [{ version: '1.01.0', versionCode: 55, kind: 'baseline', releasedAt: new Date().toISOString(), reason: 'invalid format' }]
}), /canonical X\.Y\.Z/);
assert.throws(() => validateVersionDocument({
  schemaVersion: 1,
  version: '1.43.0',
  versionCode: 56,
  history: [
    { version: '1.41.4', versionCode: 54, kind: 'baseline', releasedAt: '2026-11-30T18:54:24Z', reason: 'baseline release' },
    { version: '1.43.0', versionCode: 56, kind: 'minor', releasedAt: new Date().toISOString(), reason: 'skipped version' }
  ]
}), /plus one minor increment/);

const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'version.mjs'), 'check'], {
  cwd: root,
  encoding: 'utf8'
});
assert.equal(result.status, 0, result.stderr || result.stdout);
assert.match(result.stdout, /is consistent across Android, iOS, README and history/);
console.log('Versioning: canonical X.Y.Z progression, monotonic versionCode, native sync and policy checks passed');
