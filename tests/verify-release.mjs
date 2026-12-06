import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateReleaseTag, validateVersionDocument } from '../scripts/version.mjs';

const repo = process.env.PP_RELEASE_REPO || 'Aigooz/pp-api-mobile';
const packageName = process.env.PP_RELEASE_PACKAGE_NAME || 'com.ppapi.mobile';
const legacyReleaseCert = 'd9186624cfa4575aa965b67164fd473737acb6d633a249740532901b4876fdfd';
const requestTimeoutMs = Number(process.env.PP_RELEASE_REQUEST_TIMEOUT_MS || 120000);
const toolTimeoutMs = Number(process.env.PP_RELEASE_TOOL_TIMEOUT_MS || 120000);
const maxApiBytes = 2 * 1024 * 1024;
const maxArtifactBytes = Number(process.env.PP_RELEASE_MAX_ARTIFACT_BYTES || 256 * 1024 * 1024);
const trustedRedirectHosts = new Set([
  'api.github.com',
  'github.com',
  'github-releases.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
]);
const trustedArtifactHostPattern =
  /^https:\/\/(?:github-releases|objects|release-assets)\.githubusercontent\.com\//;

function fail(message) {
  throw new Error(message);
}

function requirePositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) fail(`${label} must be a positive integer`);
  return value;
}

function normalizeSha256(value, label = 'SHA-256 digest') {
  const text = String(value || '').trim();
  if (!text) fail(`${label} is required`);
  const digest = text
    .toLowerCase()
    .replace(/^sha256:/, '')
    .replace(/[\s:]/g, '');
  if (!/^[0-9a-f]{64}$/.test(digest)) fail(`${label} must contain exactly 64 hexadecimal characters`);
  return digest;
}

function findBuildTool(toolNames) {
  const explicit = process.env[`PP_RELEASE_${toolNames[0].toUpperCase()}_PATH`];
  if (explicit) {
    if (!existsSync(explicit)) fail(`Required release tool not found: ${explicit}`);
    return explicit;
  }

  const sdkRoot = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME;
  if (!sdkRoot) {
    fail(`Required release tool ${toolNames[0]} is unavailable: set ANDROID_SDK_ROOT/ANDROID_HOME or ` +
      `PP_RELEASE_${toolNames[0].toUpperCase()}_PATH`);
  }

  const buildToolsRoot = path.join(sdkRoot, 'build-tools');
  if (!existsSync(buildToolsRoot)) fail(`Android build-tools directory not found: ${buildToolsRoot}`);
  const versions = readdirSync(buildToolsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));

  for (const version of versions) {
    for (const name of toolNames) {
      const candidate = path.join(buildToolsRoot, version, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  fail(`Required release tool ${toolNames[0]} is unavailable under ${buildToolsRoot}`);
}

function runTool(tool, args, label) {
  const isWindowsBatch = process.platform === 'win32' && /\.bat$/i.test(tool);
  const command = isWindowsBatch ? (process.env.ComSpec || 'cmd.exe') : tool;
  const commandArgs = isWindowsBatch
    ? ['/d', '/s', '/c', 'call', tool, ...args]
    : args;
  const result = spawnSync(command, commandArgs, {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: toolTimeoutMs,
    killSignal: 'SIGKILL'
  });
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') fail(`${label} timed out after ${toolTimeoutMs} ms`);
    fail(`${label} could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`${label} failed with exit code ${result.status}: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return `${result.stdout || ''}\n${result.stderr || ''}`;
}

function verifyApk(document, apkPath) {
  const expectedCert = normalizeSha256(process.env.PP_RELEASE_CERT_SHA256, 'PP_RELEASE_CERT_SHA256');
  const apksigner = findBuildTool(['apksigner', 'apksigner.bat']);
  const aapt2 = findBuildTool(['aapt2', 'aapt2.exe']);

  const signatureOutput = runTool(apksigner, ['verify', '--verbose', '--print-certs', apkPath], 'apksigner');
  const signerDigestPattern =
    /^(?:Signer(?: #\d+)?(?:\s+\([^)]*\))?|V\d+(?:\.\d+)? Signer):?\s+certificate SHA-256 digest:\s*([0-9a-f:]+)\s*$/gmi;
  const signerDigests = [...signatureOutput.matchAll(signerDigestPattern)]
    .map(match => normalizeSha256(match[1], 'apksigner signer certificate'));
  if (!signerDigests.length) fail('apksigner did not report any signer certificate SHA-256 digest');
  if (new Set(signerDigests).size !== 1 || signerDigests.some(digest => digest !== expectedCert)) {
    fail('Every APK signer certificate must match PP_RELEASE_CERT_SHA256');
  }
  const signerIdentityPattern =
    /^(?:Signer(?: #\d+)?(?:\s+\([^)]*\))?|V\d+(?:\.\d+)? Signer):?\s+certificate DN:\s*(.+)$/gmi;
  const signerIdentities = [...signatureOutput.matchAll(signerIdentityPattern)]
    .map(match => match[1].trim());
  if (!signerIdentities.length) fail('apksigner did not report any signer certificate identity');
  const usesDebugIdentity = signerIdentities.some(identity =>
    /(?:^|,\s*)CN=Android Debug(?:,|$)/i.test(identity));
  if (usesDebugIdentity && expectedCert !== legacyReleaseCert) {
    fail('Only the pinned legacy Android certificate may use the compatibility signing path');
  }

  const badging = runTool(aapt2, ['dump', 'badging', apkPath], 'aapt2');
  const packageMatch = /^package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'/m.exec(badging);
  if (!packageMatch) fail('aapt2 did not report package metadata');
  assert.equal(packageMatch[1], packageName, 'APK package name mismatch');
  assert.equal(packageMatch[2], String(document.versionCode), 'APK versionCode mismatch');
  assert.equal(packageMatch[3], document.version, 'APK versionName mismatch');
}

async function fetchLimited(url, options, maxBytes, label) {
  let current = new URL(url);
  const deadline = Date.now() + requestTimeoutMs;
  for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
    if (current.protocol !== 'https:' || !trustedRedirectHosts.has(current.hostname)) {
      fail(`Release request left the trusted GitHub HTTPS hosts: ${current.toString()}`);
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) fail(`Release request timed out after ${requestTimeoutMs} ms: ${current}`);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), remainingMs);
    try {
      const response = await fetch(current, {
        ...options,
        redirect: 'manual',
        signal: controller.signal
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) fail(`Release request returned ${response.status} without Location`);
        await response.body?.cancel();
        current = new URL(location, current);
        continue;
      }

      const contentLength = response.headers.get('content-length');
      if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes)) {
        fail(`${label} exceeds the ${maxBytes}-byte limit (Content-Length ${contentLength})`);
      }
      const reader = response.body?.getReader();
      if (!reader) {
        return { status: response.status, finalUrl: current.toString(), bytes: Buffer.alloc(0) };
      }
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            fail(`${label} exceeds the ${maxBytes}-byte limit`);
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // The abort path can invalidate the reader before cleanup.
        }
      }
      return { status: response.status, finalUrl: current.toString(), bytes: Buffer.concat(chunks, total) };
    } catch (error) {
      if (error?.name === 'AbortError') {
        fail(`Release request timed out after ${requestTimeoutMs} ms while reading ${current}`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
  fail('Release request exceeded the five-redirect limit');
}

async function createApkSnapshot(apkPath) {
  const apkStat = await stat(apkPath);
  if (apkStat.size > maxArtifactBytes) fail(`Local APK exceeds the ${maxArtifactBytes}-byte limit`);
  const apkBytes = await readFile(apkPath);
  assert.equal(apkBytes.length, apkStat.size, 'Local APK changed while it was being read');

  const snapshotRoot = await mkdtemp(path.join(tmpdir(), 'pp-release-verify-'));
  const snapshotPath = path.join(snapshotRoot, 'app-release.apk');
  await writeFile(snapshotPath, apkBytes, { mode: 0o600 });
  const snapshotBytes = await readFile(snapshotPath);
  const sourceDigest = 'sha256:' + createHash('sha256').update(apkBytes).digest('hex');
  const snapshotDigest = 'sha256:' + createHash('sha256').update(snapshotBytes).digest('hex');
  assert.equal(snapshotDigest, sourceDigest, 'APK snapshot changed while it was being created');
  return {
    snapshotRoot,
    snapshotPath,
    snapshotBytes,
    digest: snapshotDigest
  };
}

async function main() {
  const args = process.argv.slice(2);
  const localOnly = args.includes('--local');
  const invalidArgs = args.filter(argument => argument !== '--local' && argument.startsWith('--'));
  if (invalidArgs.length) fail(`Unknown release verifier arguments: ${invalidArgs.join(' ')}`);
  const positional = args.filter(argument => argument !== '--local');
  const tag = positional[0];
  const apk = positional[1] || 'app/build/outputs/apk/release/app-release.apk';
  if (!tag) fail('Specify the release tag, for example: node tests/verify-release.mjs v1.41.9');
  if (positional.length > 2) fail('Specify at most one release tag and one APK path');

  requirePositiveInteger(requestTimeoutMs, 'PP_RELEASE_REQUEST_TIMEOUT_MS');
  requirePositiveInteger(toolTimeoutMs, 'PP_RELEASE_TOOL_TIMEOUT_MS');
  requirePositiveInteger(maxArtifactBytes, 'PP_RELEASE_MAX_ARTIFACT_BYTES');
  const manifest = validateVersionDocument(JSON.parse(await readFile(new URL('../version.json', import.meta.url), 'utf8')));
  validateReleaseTag(tag, manifest.version);

  const snapshot = await createApkSnapshot(apk);
  try {
    verifyApk(manifest, snapshot.snapshotPath);
    if (localOnly) {
      console.log(`Local release ${tag}: signed APK snapshot, manifest and SHA-256 verified`);
      return;
    }

    const apiUrl =
      `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}?verify=${Date.now()}`;
    const apiResponse = await fetchLimited(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'PpAPI-release-verification',
        'X-GitHub-Api-Version': '2022-11-28'
      }
    }, maxApiBytes, 'GitHub release metadata');
    assert.equal(apiResponse.status, 200, 'requested GitHub release is unavailable');
    const release = JSON.parse(apiResponse.bytes.toString('utf8'));
    assert.equal(release.tag_name, tag);
    assert.equal(release.draft, false);
    assert.equal(release.prerelease, false);
    assert.ok(Array.isArray(release.assets), 'GitHub release assets are missing');

    const asset = release.assets.find(item => item.name === 'Pp-API-android.apk');
    assert.ok(asset, 'APK missing');
    assert.equal(asset.state, 'uploaded');
    assert.equal(asset.size, snapshot.snapshotBytes.length);
    assert.equal(asset.browser_download_url, `https://github.com/${repo}/releases/download/${tag}/Pp-API-android.apk`);
    assert.equal(normalizeSha256(asset.digest, 'GitHub asset digest'), normalizeSha256(snapshot.digest, 'Local APK digest'),
      'GitHub asset digest does not match the local APK');

    const download = await fetchLimited(asset.browser_download_url, {
      headers: { Accept: 'application/octet-stream' }
    }, maxArtifactBytes, 'downloaded APK');
    assert.equal(download.status, 200, 'public download unavailable');
    assert.match(download.finalUrl, trustedArtifactHostPattern,
      'download did not end on a trusted GitHub asset host');
    assert.equal(download.bytes.length, snapshot.snapshotBytes.length, 'downloaded APK size mismatch');
    assert.equal(
      'sha256:' + createHash('sha256').update(download.bytes).digest('hex'),
      snapshot.digest,
      'downloaded APK SHA-256 mismatch'
    );
    console.log(`Public release ${tag}: signed APK, manifest, SHA-256, bounded download and redirects verified`);
  } finally {
    try {
      await rm(snapshot.snapshotRoot, { recursive: true, force: true });
    } catch (error) {
      process.stderr.write(`Warning: unable to remove temporary APK snapshot: ${error.message}\n`);
    }
  }
}

main().catch(error => {
  process.stderr.write(`Release verification error: ${error.message}\n`);
  process.exitCode = 1;
});
