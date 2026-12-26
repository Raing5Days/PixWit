import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  readReleaseBase,
  releaseBaseUrl,
  releaseTag,
  updateArchiveName,
  validateReleaseVersion,
  validateUpdaterConfig,
  verifyUpdate,
} from './release-checks.mjs';

const base = { id: 'io.github.raing5days.pixwit', version: '2.1.8', build: 3 };
const version = '2.1.9';
const candidate = { ...base, version, build: 4 };

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pixwit-release-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('compare numeric components and require both version and build to advance', () => {
  validateReleaseVersion(candidate, base);
  validateReleaseVersion({ ...candidate, version: '2.1.10' }, { ...base, version: '2.1.9' });
  for (const build of [0, 3, 4.5, '4', 2 ** 53]) {
    assert.throws(() => validateReleaseVersion({ ...candidate, build }, base), /正安全整数/);
  }
  for (const invalidVersion of ['2.1.8', '2.0.99', '2.1.9-rc', '2.01.9']) {
    assert.throws(() => validateReleaseVersion({ ...candidate, version: invalidVersion }, base), /版本/);
  }
  for (const prev of [null, {}, { ...base, build: -1 }, { ...base, id: 'other' }]) {
    assert.throws(() => validateReleaseVersion(candidate, prev), /基线无效/);
  }
});

test('exported source needs an explicit, readable baseline', t => {
  const dir = temp(t);
  const file = join(dir, 'base.json');
  assert.throws(() => readReleaseBase(dir, ''), /PIXWIT_RELEASE_BASE/);
  writeFileSync(file, '{');
  assert.throws(() => readReleaseBase(dir, file), /无法读取发布基线/);
  writeFileSync(file, '\uFEFF' + JSON.stringify(base));
  assert.deepEqual(readReleaseBase(dir, file), base);
});

test('git baseline skips older upstream tags that predate app/nsh.json', t => {
  const dir = temp(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), 'old upstream\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'upstream');
  git('tag', 'v1.22.3');
  mkdirSync(join(dir, 'app'), { recursive: true });
  writeFileSync(join(dir, 'app', 'nsh.json'), JSON.stringify(base));
  git('add', 'app/nsh.json');
  git('commit', '-q', '-m', 'nsh release');
  git('tag', 'v2.1.8-nsh.3');
  assert.deepEqual(readReleaseBase(dir), base);
});

const zip = updateArchiveName(version);
const entry = {
  url: `${releaseBaseUrl(version)}/${zip}`,
  size: 3,
  sha256: createHash('sha256').update('zip').digest('hex'),
};
const manifest = { id: base.id, version, platforms: { 'windows-x86_64': entry } };

function fixture(dir) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x;
  const updater = {
    github: 'Raing5Days/PixWit',
    publicKey: Buffer.from(x, 'base64url').toString('base64'),
  };
  function issue(value = manifest, prefix = 'nsh-updater-manifest\0') {
    const json = JSON.stringify(value, null, 2) + '\n';
    const sig = sign(null, Buffer.from(prefix + json), privateKey);
    writeFileSync(join(dir, 'latest.json'), json);
    writeFileSync(join(dir, 'latest.json.sig'), sig.toString('base64') + '\r\n');
  }
  writeFileSync(join(dir, zip), 'zip');
  issue();
  return { nsh: { ...candidate, updater }, issue };
}

test('NSH frame and exact bytes are required even for equivalent JSON', t => {
  const dir = temp(t);
  const { nsh, issue } = fixture(dir);
  const verify = () => verifyUpdate(nsh, dir);
  verify();
  const other = fixture(temp(t));
  assert.throws(() => verifyUpdate(other.nsh, dir), /签名验证失败/);
  appendFileSync(join(dir, 'latest.json'), ' ');
  assert.throws(verify, /签名验证失败/);
  issue(manifest, '');
  assert.throws(verify, /签名验证失败/);
  appendFileSync(join(dir, 'latest.json.sig'), '!');
  assert.throws(verify, /Base64/);
});

test('reject inconsistent signed metadata and same-length archive corruption', t => {
  const dir = temp(t);
  const { nsh, issue } = fixture(dir);
  const verify = () => verifyUpdate(nsh, dir);
  for (const [change, reason] of [
    [{ id: 'other' }, /应用 ID/],
    [{ version: '2.1.10' }, /版本/],
    [{ platforms: {} }, /windows-x86_64/],
    [{ platforms: { 'windows-x86_64': { ...entry, url: entry.url + '?other' } } }, /URL/],
  ]) {
    issue({ ...manifest, ...change });
    assert.throws(verify, reason);
  }
  issue();
  writeFileSync(join(dir, zip), 'shortened');
  assert.throws(verify, /大小/);
  writeFileSync(join(dir, zip), 'zap');
  assert.throws(verify, /SHA-256/);
});

test('reject unsafe release tags and misconfigured updater github repo', t => {
  for (const bad of ['v2.1.9/../evil', 'v2.1.9?x=1', 'v2.1.9#frag', 'v2.1.9 beta']) {
    assert.throws(() => releaseTag(version, bad), /发布标签格式非法/);
  }
  assert.equal(releaseTag(version, 'v2.1.9-nsh.4'), 'v2.1.9-nsh.4');
  const dir = temp(t);
  const { nsh } = fixture(dir);
  assert.throws(
    () => validateUpdaterConfig({ ...nsh, updater: { ...nsh.updater, github: 'other/repo' } }),
    /updater\.github/,
  );
});
