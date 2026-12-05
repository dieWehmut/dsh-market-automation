# dsh-plugin-automation

For this profile's dshmarket 1.86.x host and Web client.

- The Web adapter removes only `busyPolicy` from dshmarket install/uninstall POSTs. It preserves all native responses and running-agent confirmation. A confirmed uninstall retries with `confirmAgentsRunning: true`.
- The host checks dshmarket's public update summary after startup and every 6 hours. It installs only rows with `updateAvailable: true`, in sequence, with `dshmarket` / `dsh-market` last. It uses dshmarket's host compatibility filter and public update operation API; local file/link sources are not offered as updates by dshmarket.
- dshmarket's own public update operation reloads its host code. A package whose host reports a restart requirement remains a restart requirement; this package never restarts DSH.
- `GET /dsh-plugin-automation/status` reports the last check and outcomes. `POST /dsh-plugin-automation/run` triggers the same single-flight cycle; a same-origin request is required.

Immediate install/uninstall accepts the risk that an active agent loses the affected plugin. Updates preserve the market's operation semantics and error reporting. This package does not patch dshmarket's files.
