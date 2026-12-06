import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const lockfile = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'));
const template = readFileSync(resolve(root, '.github/PULL_REQUEST_TEMPLATE.md'), 'utf8');
const release = readFileSync(resolve(root, '.github/workflows/release.yml'), 'utf8');
const contributing = readFileSync(resolve(root, 'CONTRIBUTING.md'), 'utf8');
const expectedFiles = [
  'LICENSE', 'README.md', 'cordis.patch.yml', 'icon.svg', 'lib/client.js',
  'lib/index.js', 'lib/session.js', 'lib/updater.js', 'package.json',
];

function verifyRepository() {
  assert.equal(manifest.name, 'dsh-market-automation');
  assert.equal(manifest.version, '1.1.1');
  assert.equal(lockfile.name, manifest.name);
  assert.equal(lockfile.version, manifest.version);
  assert.equal(lockfile.packages?.['']?.name, manifest.name);
  assert.equal(lockfile.packages?.['']?.version, manifest.version);
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.repository?.url, 'https://github.com/dieWehmut/dsh-market-automation.git');
  assert.equal(manifest.homepage, 'https://github.com/dieWehmut/dsh-market-automation#readme');
  assert.equal(manifest.bugs?.url, 'https://github.com/dieWehmut/dsh-market-automation/issues');
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(manifest.dsh?.client?.platform, 'web');
  assert.equal(manifest.dsh?.client?.immediately, true);
  assert.match(readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8'), /name: ['"]dsh-market-automation['"]/);
  assert.match(contributing, /at most three change entries/);
  assert.match(template, /## Release tarball/);
  assert.match(template, /no more than 3 concrete changes/);
  const changeList = template.split('## Change list')[1]?.split('\n## ')[0] ?? '';
  const itemNumbers = [...changeList.matchAll(/^([1-9]\d*)\.\s*$/gm)].map(match => Number(match[1]));
  assert.deepEqual(itemNumbers, [1, 2, 3], 'PR template must provide exactly three change slots');
  assert.match(release, /npm ci/);
  assert.match(release, /npm test/);
  assert.match(release, /npm run verify:release/);
  assert.match(release, /files:\s*dist\/dsh-market-automation-1\.1\.1\.tgz(?:\s|$)/);
  assert.ok(!/npm publish|softprops\/action-gh-release[^]*npm publish/.test(release));
}

function verifyPackReport(packReport) {
  assert.equal(packReport.length, 1, 'npm pack must produce one package');
  const tarball = packReport[0];
  assert.equal(tarball.id, `${manifest.name}@${manifest.version}`);
  assert.equal(tarball.name, manifest.name);
  assert.equal(tarball.version, manifest.version);
  assert.equal(tarball.filename, `${manifest.name}-${manifest.version}.tgz`);
  assert.equal(tarball.entryCount, tarball.files.length);
  assert.deepEqual(tarball.files.map(file => file.path).sort(), [...expectedFiles].sort());
  assert.ok(tarball.integrity.startsWith('sha512-'));
  assert.ok(tarball.shasum);
  return tarball;
}

export function verifyPullRequest(pullRequestBody) {
  const bodyChangeList = pullRequestBody.split('## Change list')[1]?.split('\n## ')[0] ?? '';
  const changes = bodyChangeList.split('\n').filter(line => /^[1-9]\d*\.\s+\S/.test(line));
  assert.ok(changes.length > 0 && changes.length <= 3, 'PR body must contain between one and three change entries');
  assert.match(pullRequestBody, /- \[x\] `npm ci`, `npm test`, and `npm run verify:package` pass\./i);
  assert.match(pullRequestBody, /- \[x\] The release workflow uploads the exact tarball verified by `npm run verify:package`\./i);
  const manifestChanges = pullRequestBody.match(/^- Package manifest changes, if any:\s*(.+)$/m)?.[1]?.trim();
  assert.ok(manifestChanges, 'PR body must declare package manifest changes');
  if (!/^(none|n\/a|no changes)\b/i.test(manifestChanges)) {
    assert.match(manifestChanges, /dsh-market-automation/);
    assert.match(manifestChanges, /1\.1\.1/);
    assert.match(pullRequestBody, /dsh-market-automation-1\.1\.1\.tgz/);
  }
}

function packManifest() {
  const report = process.argv.includes('--release') ? 'release-pack.json' : 'pack.json';
  return JSON.parse(readFileSync(resolve(root, report), 'utf8'));
}

export function verifyReleaseBoundary(tag, artifacts) {
  assert.ok(tag, 'RELEASE_TAG is required for release verification');
  assert.equal(tag, `v${manifest.version}`, 'release tag must match package.json version');
  const filename = `${manifest.name}-${manifest.version}.tgz`;
  assert.deepEqual(artifacts, [filename], 'release directory must contain exactly one versioned tarball');
  return resolve(root, 'dist', filename);
}

async function main() {
  verifyRepository();
  const releaseMode = process.argv.includes('--release');
  const tarball = verifyPackReport(packManifest());
  if (releaseMode) assert.ok(existsSync(resolve(root, 'dist', tarball.filename)), 'npm pack did not create the expected release tarball');
  const releaseTarball = resolve(root, 'dist', tarball.filename);
  if (releaseMode) {
    const releaseTag = process.env.RELEASE_TAG ?? `v${manifest.version}`;
    verifyReleaseBoundary(releaseTag, readdirSync(dirname(releaseTarball)).filter(file => file.endsWith('.tgz')).sort());
  }
  if (existsSync(releaseTarball)) {
    const contents = readFileSync(releaseTarball);
    assert.equal(contents.length, tarball.size, 'release tarball size differs from the verified pack');
    const digest = createHash('sha512').update(contents).digest('base64');
    assert.equal(`sha512-${digest}`, tarball.integrity, 'release tarball differs from the verified pack');
    const packedManifest = JSON.parse((await execute('tar', ['-xOf', releaseTarball, 'package/package.json'], { encoding: 'utf8' })).stdout);
    assert.equal(packedManifest.name, manifest.name);
    assert.equal(packedManifest.version, manifest.version);
    assert.equal(packedManifest.license, manifest.license);
    assert.deepEqual(packedManifest.dsh, manifest.dsh);
    assert.deepEqual(packedManifest.files, manifest.files);
  }
  if (process.argv.includes('--pr')) verifyPullRequest(process.env.PR_BODY ?? '');
  console.log(`Verified ${tarball.id}: ${tarball.entryCount} release files; PR template allows 3 change entries.`);
}

verifyRepository();
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
