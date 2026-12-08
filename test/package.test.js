import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyPullRequest, verifyReleaseBoundary } from '../scripts/verify-package.mjs';

const releaseSection = `## Release tarball

- Package manifest changes, if any: dsh-market-automation 1.1.2 metadata.
- [x] \`npm ci\`, \`npm test\`, and \`npm run verify:package\` pass.
- [x] The release workflow uploads the exact tarball verified by \`npm run verify:package\`.
`;

test('package and release verification accepts a compliant three-entry PR', () => {
  verifyPullRequest(`## Change list

1. Rename the package to dsh-market-automation 1.1.2.
2. Preserve compatible configuration and automatic updates.
3. Align the PR template and release tarball dsh-market-automation-1.1.2.tgz.

${releaseSection}`);
});


test('package and release verification accepts fewer than three PR entries', () => {
  verifyPullRequest(`## Change list

1. Preserve omitted legacy configuration.
2.
3.

## Release tarball

- Package manifest changes, if any: none.
- [x] \`npm ci\`, \`npm test\`, and \`npm run verify:package\` pass.
- [x] The release workflow uploads the exact tarball verified by \`npm run verify:package\`.
`);
});

test('package and release verification rejects more than three PR changes', () => {
  assert.throws(() => verifyPullRequest(`## Change list

1. One.
2. Two.
3. Three.
4. Four.

${releaseSection}`), /between one and three change entries/);
});

test('package and release verification requires completed tarball checks', () => {
  assert.throws(() => verifyPullRequest(`## Change list

1. One.

## Release tarball

- Package manifest changes, if any: none.
- [ ] \`npm ci\`, \`npm test\`, and \`npm run verify:package\` pass.
- [ ] The release workflow uploads the exact tarball verified by \`npm run verify:package\`.
`), /npm ci/);
});

test('release verification binds the tag, artifact directory, and upload to one version', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const filename = 'dsh-market-automation-1.1.2.tgz';
  assert.doesNotThrow(() => verifyReleaseBoundary('v1.1.2', [filename]));
  assert.throws(() => verifyReleaseBoundary(undefined, [filename]), /RELEASE_TAG/);
  assert.throws(() => verifyReleaseBoundary('v1.1.1', [filename]), /release tag must match/);
  assert.throws(() => verifyReleaseBoundary('v1.1.2', [filename, 'old.tgz']), /exactly one/);
  assert.throws(() => verifyReleaseBoundary('v1.1.2', []), /exactly one/);
  assert.match(workflow, new RegExp(`files:\\s*dist/${filename.replaceAll('.', '\\.')}(?:\\s|$)`));
});

test('package metadata stays aligned with the new package identity', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.name, 'dsh-market-automation');
  assert.equal(manifest.version, '1.1.2');
  assert.equal(manifest.license, 'MIT');
});
