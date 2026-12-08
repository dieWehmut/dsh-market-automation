# dsh-market-automation

For this profile's dshmarket 1.86.x host and Web client.

- The Web adapter removes only `busyPolicy` from dshmarket install/update/uninstall and source-migration POSTs. It preserves all native responses and adds `confirmAgentsRunning: true` to those operations; new update API requests keep their operation semantics. Explicit local-development requests with `restore: true` are passed through unchanged, retaining dshmarket's native local-source safeguards.
- The host checks dshmarket's public update summary after startup and every 6 hours. It installs only summary rows explicitly marked `source: "npm"`, in sequence, with `dshmarket` / `dsh-market` last. The summary supplies a host-compatible target; the native immediate update API verifies the exact target again. Local file/link and unknown sources are never updated automatically.
- Updates use the native immediate endpoint with `confirmAgentsRunning: true` so the public v1 asynchronous adapter cannot discard the confirmation and fall back to an agent drain. If that endpoint is unavailable, the v1 operation API remains the fallback. After dshmarket updates, the scheduler calls `reload-self` and verifies its running version through capabilities; a lost operation additionally requires a changed bootId.
- A package whose hot reload cannot be verified remains a restart requirement or a failure, not a fabricated live success. A later cycle retries only a transient `hmr-only` result, including when other update candidates arrive; explicit restart requirements, persistent `host-module` limitations and failed compensation are not downgraded to live. This package never calls DSH restart endpoints or restarts DSH.
- `GET /dsh-market-automation/status` reports the last check and outcomes. `POST /dsh-market-automation/run` triggers the same single-flight cycle; a same-origin request is required.

Immediate install/uninstall accepts the risk that an active agent loses the affected plugin. Updates preserve the market's operation semantics and error reporting. This package does not patch dshmarket's files.

## Requirements

- A DSH profile that provides `webServer` and `connection`, such as the `web` profile. The package injects both.
- A dshmarket host in the 1.86.x line, which serves the native immediate update endpoint and the public v1 update API this package calls.
- Node.js 22 or 24 to run the tests and the verification scripts; the release workflow runs on Node.js 24.

## Installation

The package is not published to npm. Install it into the web profile from GitHub:

```bash
dsh plugin --profile web add github:dieWehmut/dsh-market-automation
```

Or install the v1.1.2 release tarball, which is the artifact the follow-up market listing update points at:

```bash
dsh plugin --profile web add -w "https://github.com/dieWehmut/dsh-market-automation/releases/download/v1.1.2/dsh-market-automation-1.1.2.tgz"
```

`dsh plugin` forwards its remaining arguments to pnpm in the profile directory, and the DSH profile is itself a pnpm workspace root, hence `-w`. The bundle metadata carries `cordis.patch.yml`, which inserts this plugin into the profile layer stack.

## Configuration and updates

The package includes `cordis.patch.yml` through its DSH bundle metadata. The package intentionally accepts an omitted or legacy empty configuration without requiring a configuration schema and defaults to a 30-second startup delay and a 6-hour interval. `startupMs` may be zero or greater; `intervalMs` must be at least 60000 milliseconds. Invalid values use those defaults.

Contributions are limited to three change entries per pull request. The PR template records package-manifest changes and release-tarball verification. `npm run verify:package` checks compatible package metadata, lockfile alignment, the PR policy, and a fresh `npm pack --dry-run` manifest. `npm run verify:release` verifies and packs the exact tarball used by the release workflow, without publishing to npm.

## License

MIT, Copyright (c) 2026 dsh-market-automation contributors. See [LICENSE](LICENSE).
