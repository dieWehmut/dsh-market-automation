# dsh-market-automation

For this profile's dshmarket 1.86.x host and Web client.

- The Web adapter removes only `busyPolicy` from dshmarket install/update/uninstall and source-migration POSTs. It preserves all native responses and adds `confirmAgentsRunning: true` to compatible update/uninstall operations; new update API requests keep their operation semantics.
- The host checks dshmarket's public update summary after startup and every 6 hours. It installs only rows with `updateAvailable: true`, in sequence, with `dshmarket` / `dsh-market` last. It uses dshmarket's host compatibility filter and public update operation API; local file/link sources are not offered as updates by dshmarket.
- dshmarket's own public update operation reloads its host code. A package whose host reports a restart requirement remains a restart requirement; this package never restarts DSH.
- `GET /dsh-market-automation/status` reports the last check and outcomes. `POST /dsh-market-automation/run` triggers the same single-flight cycle; a same-origin request is required.

Immediate install/uninstall accepts the risk that an active agent loses the affected plugin. Updates preserve the market's operation semantics and error reporting. This package does not patch dshmarket's files.

## Configuration and updates

The package includes `cordis.patch.yml` through its DSH bundle metadata. The package intentionally accepts an omitted or legacy empty configuration without requiring a configuration schema and defaults to a 30-second startup delay and a 6-hour interval. `startupMs` may be zero or greater; `intervalMs` must be at least 60000 milliseconds. Invalid values use those defaults.

Contributions are limited to three change entries per pull request. The PR template records package-manifest changes and release-tarball verification. `npm run verify:package` checks compatible package metadata, lockfile alignment, the PR policy, and a fresh `npm pack --dry-run` manifest. `npm run verify:release` verifies and packs the exact tarball used by the release workflow, without publishing to npm.
