import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { selectUpdates, UpdateScheduler } from '../lib/updater.js';

const summary = {
  schema: 'dsh-market/update-api/v1',
  checked: 5,
  updatable: 2,
  packages: [
    { name: 'dshmarket', source: 'npm', installedVersion: '1.0.0', latestVersion: '1.9.0' },
    { name: 'other-plugin', source: 'npm', installedVersion: '1.0.0', latestVersion: '1.1.0' },
  ],
};

const newCandidateSummary = {
  ...summary,
  updatable: 1,
  packages: [
    { name: 'new-plugin', source: 'npm', installedVersion: '1.0.0', latestVersion: '1.1.0' },
  ],
};

const okHmr = () => ({
  calls: 0,
  async runExclusive(fn) { this.calls++; return fn(); },
  async reconcileProfile() { return { pending: [], warnings: [], restartReason: null }; },
});

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

const fakeTransport = (options = {}) => {
  const calls = [];
  let reloadedSelf = false;
  let currentSummary = summary;
  const failedNames = new Set();
  return {
    calls,
    setSummary(value) { currentSummary = value; },
    failNextUpdate(name) { failedNames.add(name); },
    fn: async (path, init) => {
      calls.push({ path, method: init?.method ?? 'GET', body: init?.body });
      if (path.includes('summary')) {
        if (currentSummary instanceof Error) throw currentSummary;
        return reply(currentSummary);
      }
      if (path.includes('/capabilities')) {
        return reply({
          marketVersion: reloadedSelf ? '1.9.0' : '1.0.0',
          bootId: reloadedSelf ? 'pid-2' : 'pid-1',
        });
      }
      if (path.endsWith('/reload-self')) {
        if (options.selfReloadOutcome === 'restart-needed') {
          return reply({ ok: false, outcome: 'restart-needed', detail: 'host module kept old code' }, 502);
        }
        if (options.selfReloadOutcome === 'refused') {
          return reply({ ok: false, outcome: 'refused', error: 'new version failed to load' }, 422);
        }
        reloadedSelf = true;
        return reply({ ok: true, outcome: 'reloaded', from: '1.0.0', to: '1.9.0' }, 200);
      }
      if (path === '/dsh-market/update') {
        if (options.legacyUnavailable) return reply({ error: 'legacy route unavailable' }, options.legacyUnavailableStatus ?? 404);
        if (options.busy) return reply({ error: 'operation busy' }, 409);
        if (options.failed && !options.legacyUnavailable) return reply({ error: 'install failed' }, 500);
        const parsed = JSON.parse(init.body);
        if (failedNames.has(parsed.name)) return reply({ error: 'deliberate fixture failure' }, 500);
        assert.equal(parsed.confirmAgentsRunning, true);
        const version = parsed.name === 'dshmarket' ? '1.9.0' : '1.1.0';
        return reply({
          ok: true,
          activation: { [parsed.name]: { state: options.restart ? 'restart' : 'live' } },
          installed: { [parsed.name]: { version } },
        }, 200);
      }
      if (path.endsWith('/updates')) {
        if (options.busy) return reply({ error: 'operation busy' }, 409);
        const { packageName } = JSON.parse(init.body);
        return reply({ operation: { operationId: 'op-' + packageName, state: 'running' } }, 202);
      }
      if (path.includes('/operations')) {
        const id = new URL(path, 'http://local').searchParams.get('operationId');
        const name = id.slice(3);
        const version = name === 'dshmarket' ? '1.9.0' : '1.1.0';
        if (options.agentsBusy) {
          return reply({
            operation: {
              operationId: id,
              packageName: name,
              state: 'failed',
              installedVersion: '1.0.0',
              failure: { code: 'AGENTS_RUNNING', message: 'Agents are running' },
            },
          });
        }
        if (options.rolledBack) {
          return reply({
            operation: {
              operationId: id,
              packageName: name,
              state: 'rolled-back',
              installedVersion: '1.0.0',
              failure: { code: 'TRIAL_FAILED', message: 'rolled back after trial boot' },
            },
          });
        }
        return reply({
          operation: {
            operationId: id,
            packageName: name,
            state: options.failed ? 'failed' : 'succeeded',
            installedVersion: version,
            outcome: {
              activation: options.restart ? 'restart' : 'live',
              restartRequired: !!options.restart,
              selfReload: options.selfOperationResult ?? null,
            },
            failure: options.failed ? { message: 'deliberate fixture failure' } : null,
          },
        });
      }
      throw new Error('unexpected path ' + path);
    },
  };
};

test('selects compatible public targets, skips linked/file packages, and updates market last', () => {
  assert.deepEqual(
    selectUpdates({
      ...summary,
      packages: [
        ...summary.packages,
        { name: 'local-link', source: 'linked', latestVersion: '2.0.0' },
        { name: 'local-file', source: 'file', latestVersion: '2.0.0' },
        { name: 'unknown-source', latestVersion: '2.0.0' },
      ],
    }),
    [
      { name: 'other-plugin', version: '1.1.0', installed: '1.0.0', source: 'npm', self: false },
      { name: 'dshmarket', version: '1.9.0', installed: '1.0.0', source: 'npm', self: true },
    ],
  );
});

test('updates ordinary plugins first, invokes reload-self for market, and verifies marketVersion + bootId', async () => {
  const t = fakeTransport();
  const hmr = okHmr();
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  const state = scheduler.snapshot();
  assert.equal(state.state, 'succeeded');
  assert.equal(state.results.length, 2);
  assert.equal(state.results[0].name, 'other-plugin');
  assert.equal(state.results[0].activation, 'live');
  assert.equal(state.results[0].hmr.state, 'reloaded');
  assert.equal(state.results[1].name, 'dshmarket');
  assert.equal(state.results[1].selfReload.state, 'reloaded');
  assert.equal(state.results[1].selfReload.bootId, 'pid-2');
  assert.ok(t.calls.some(c => c.path === '/dsh-market/api/v1/updates/summary?refresh=1'));
  assert.ok(t.calls.some(c => c.path === '/dsh-market/reload-self' && c.method === 'POST'));
  assert.deepEqual(
    t.calls.filter(c => c.path === '/dsh-market/update').map(c => JSON.parse(c.body)),
    [
      { name: 'other-plugin', confirmAgentsRunning: true, compatVersion: '1.1.0' },
      { name: 'dshmarket', confirmAgentsRunning: true, compatVersion: '1.9.0' },
    ],
  );
});

test('falls back to immediate /dsh-market/update with confirmAgentsRunning when v1 reports agents running', async () => {
  const t = fakeTransport({ agentsBusy: true });
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr: okHmr(), logger: {} });
  await scheduler.start();
  const state = scheduler.snapshot();
  assert.equal(state.state, 'succeeded');
  assert.equal(state.results[0].via, 'legacy-immediate');
  assert.equal(state.results[0].activation, 'live');
  assert.equal(state.results[1].selfReload.state, 'reloaded');
  const legacyCalls = t.calls.filter(c => c.path === '/dsh-market/update').map(c => JSON.parse(c.body));
  assert.deepEqual(legacyCalls, [
    { name: 'other-plugin', confirmAgentsRunning: true, compatVersion: '1.1.0' },
    { name: 'dshmarket', confirmAgentsRunning: true, compatVersion: '1.9.0' },
  ]);
});

test('pending HMR entries for updated package force restart-required and never report live', async () => {
  const t = fakeTransport();
  const hmr = okHmr();
  hmr.reconcileProfile = async () => ({ pending: [{ url: '/x/node_modules/other-plugin/lib/index.js', reason: 'host-module' }], warnings: [] });
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  const state = scheduler.snapshot();
  assert.equal(state.state, 'restart-required');
  assert.equal(state.results[0].hmr.state, 'restart-required');
  assert.equal(state.results[0].activation, 'restart-required');
  assert.equal(state.results[0].restartRequired, true);
});

test('reconciles a transient HMR-only restart on the next empty update round', async () => {
  const t = fakeTransport();
  const hmr = okHmr();
  let pending = [{ url: '/x/node_modules/other-plugin/lib/index.js', reason: 'module-comparison' }];
  let reconciliations = 0;
  hmr.reconcileProfile = async () => {
    reconciliations++;
    return { pending, warnings: [], restartReason: null };
  };
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'restart-required');

  pending = [];
  t.setSummary({ ...summary, updatable: 0, packages: [] });
  await scheduler.start();
  const state = scheduler.snapshot();
  assert.equal(state.state, 'succeeded');
  assert.equal(state.results[0].hmr.state, 'reloaded');
  assert.equal(state.results[0].activation, 'live');
  assert.equal(state.results[0].restartRequired, false);
  assert.equal(reconciliations, 2);

  await scheduler.start();
  assert.equal(reconciliations, 2, 'a recovered restart does not reconcile again');
});

test('recovers a previous HMR-only result alongside new candidates and merges by package name', async () => {
  const t = fakeTransport();
  const hmr = okHmr();
  let pending = [{ url: '/x/node_modules/other-plugin/lib/index.js', reason: 'module-comparison' }];
  let reconciliations = 0;
  hmr.reconcileProfile = async () => {
    reconciliations++;
    return { pending, warnings: [], restartReason: null };
  };
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'restart-required');

  pending = [];
  t.setSummary(newCandidateSummary);
  await scheduler.start();
  let state = scheduler.snapshot();
  assert.equal(state.state, 'succeeded');
  assert.deepEqual(state.results.map(result => result.name), ['other-plugin', 'dshmarket', 'new-plugin']);
  assert.equal(state.results.find(result => result.name === 'other-plugin').activation, 'live');
  assert.equal(state.results.find(result => result.name === 'new-plugin').activation, 'live');
  assert.equal(reconciliations, 3);
  assert.deepEqual(
    t.calls.filter(call => call.path === '/dsh-market/update').map(call => JSON.parse(call.body).name),
    ['other-plugin', 'dshmarket', 'new-plugin'],
  );

  await scheduler.start();
  state = scheduler.snapshot();
  assert.deepEqual(state.results.map(result => result.name), ['other-plugin', 'dshmarket', 'new-plugin']);
  assert.equal(reconciliations, 4, 'only the repeated new candidate is reconciled');

  t.setSummary({ ...summary, updatable: 0, packages: [] });
  await scheduler.start();
  assert.equal(reconciliations, 4, 'recovered results are not compensated again');
});

test('replaces a previous result when the same package is a new update candidate', async () => {
  const t = fakeTransport();
  const hmr = okHmr();
  let pending = [{ url: '/x/node_modules/other-plugin/lib/index.js', reason: 'module-comparison' }];
  let reconciliations = 0;
  hmr.reconcileProfile = async () => {
    reconciliations++;
    return { pending, warnings: [], restartReason: null };
  };
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();

  pending = [];
  t.setSummary({ ...summary, updatable: 1, packages: [summary.packages[1]] });
  await scheduler.start();
  const state = scheduler.snapshot();
  assert.deepEqual(state.results.map(result => result.name), ['other-plugin', 'dshmarket']);
  assert.equal(state.results.find(result => result.name === 'other-plugin').state, 'succeeded');
  assert.equal(state.results.find(result => result.name === 'other-plugin').restartReason, null);
  assert.equal(reconciliations, 2, 'the fresh update replaces the previous pending result without compensation');
  assert.deepEqual(
    t.calls.filter(call => call.path === '/dsh-market/update').map(call => JSON.parse(call.body).name),
    ['other-plugin', 'dshmarket', 'other-plugin'],
  );
});

test('keeps host-module restart-required when later rounds still have pending HMR entries', async () => {
  const t = fakeTransport();
  const hmr = okHmr();
  const hostModulePending = [{ name: 'other-plugin', reason: 'host-module' }];
  let reconciliations = 0;
  hmr.reconcileProfile = async () => {
    reconciliations++;
    return {
      pending: reconciliations === 3 ? [] : [...hostModulePending],
      warnings: [],
      restartReason: reconciliations === 1 ? null : 'host-module',
    };
  };
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  t.setSummary(newCandidateSummary);
  await scheduler.start();

  let state = scheduler.snapshot();
  assert.equal(state.state, 'restart-required');
  assert.deepEqual(state.results.map(result => result.name), ['other-plugin', 'dshmarket', 'new-plugin']);
  const hostModuleResult = state.results.find(result => result.name === 'other-plugin');
  assert.equal(hostModuleResult.hmr.state, 'restart-required');
  assert.equal(hostModuleResult.activation, 'restart-required');
  assert.equal(hostModuleResult.restartRequired, true);
  assert.deepEqual(hostModuleResult.hmr.pending, hostModulePending);
  const newPluginResult = state.results.find(result => result.name === 'new-plugin');
  assert.equal(newPluginResult.hmr.state, 'restart-required');
  assert.equal(newPluginResult.activation, 'restart-required', 'a global host-module reason still requires restart');
  assert.equal(newPluginResult.restartRequired, true);
  assert.equal(reconciliations, 3);

  t.setSummary({ ...summary, updatable: 0, packages: [] });
  await scheduler.start();
  state = scheduler.snapshot();
  assert.equal(state.state, 'restart-required');
  assert.equal(state.results.find(result => result.name === 'other-plugin').restartRequired, true);
  assert.equal(reconciliations, 5, 'pending A is compensated again while recovered B is retained');
});

test('does not retry or downgrade an explicit update restart on an empty round', async () => {
  const t = fakeTransport({ restart: true });
  const hmr = okHmr();
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'restart-required');

  t.setSummary(newCandidateSummary);
  await scheduler.start();
  let state = scheduler.snapshot();
  assert.equal(state.state, 'restart-required');
  assert.deepEqual(state.results.map(result => result.name), ['other-plugin', 'dshmarket', 'new-plugin']);
  assert.equal(state.results.find(result => result.name === 'other-plugin').activation, 'restart-required');
  assert.equal(state.results.find(result => result.name === 'other-plugin').restartRequired, true);
  assert.equal(state.results.find(result => result.name === 'other-plugin').hmr.state, 'reloaded');
  assert.equal(hmr.calls, 2, 'only the new candidate is reconciled');

  t.setSummary({ ...summary, updatable: 0, packages: [] });
  await scheduler.start();
  state = scheduler.snapshot();
  assert.equal(state.state, 'restart-required');
  assert.equal(hmr.calls, 2, 'explicit update restart must not trigger compensation');
});

test('does not retry failed updates on later rounds without candidates', async () => {
  const t = fakeTransport({ failed: true });
  const hmr = okHmr();
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'failed');
  const updates = t.calls.filter(call => call.path === '/dsh-market/update').length;

  t.setSummary({ ...summary, updatable: 0, packages: [] });
  await scheduler.start();
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'failed');
  assert.equal(t.calls.filter(call => call.path === '/dsh-market/update').length, updates);
  assert.equal(hmr.calls, 0);
});

test('does not retry failed HMR compensation on every later round', async () => {
  const t = fakeTransport();
  const hmr = okHmr();
  let reconciliations = 0;
  hmr.reconcileProfile = async () => {
    reconciliations++;
    if (reconciliations === 1) {
      return { pending: [{ url: '/x/node_modules/other-plugin/lib/index.js', reason: 'module-comparison' }], warnings: [], restartReason: null };
    }
    if (reconciliations === 2) throw new Error('HMR unavailable');
    return { pending: [], warnings: [], restartReason: null };
  };
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  t.setSummary(newCandidateSummary);
  await scheduler.start();

  let state = scheduler.snapshot();
  assert.equal(state.state, 'failed');
  const failed = state.results.find(result => result.name === 'other-plugin');
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /HMR unavailable/);
  assert.equal(state.results.find(result => result.name === 'new-plugin').state, 'succeeded');
  assert.equal(reconciliations, 3);

  t.setSummary({ ...summary, updatable: 0, packages: [] });
  await scheduler.start();
  state = scheduler.snapshot();
  assert.equal(state.state, 'failed');
  assert.equal(reconciliations, 3, 'failed compensation is retained without another retry');
});

test('retains HMR-only history across summary failures and invalid candidate summaries', async () => {
  const t = fakeTransport();
  const hmr = okHmr();
  let pending = [{ url: '/x/node_modules/other-plugin/lib/index.js', reason: 'module-comparison' }];
  let reconciliations = 0;
  hmr.reconcileProfile = async () => {
    reconciliations++;
    return { pending, warnings: [], restartReason: null };
  };
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  const previous = scheduler.snapshot().results;

  t.setSummary(new Error('summary transport failed'));
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'failed');
  assert.deepEqual(scheduler.snapshot().results, previous);
  assert.equal(reconciliations, 1);

  t.setSummary({ schema: 'dsh-market/update-api/v1', packages: null });
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'failed');
  assert.deepEqual(scheduler.snapshot().results, previous);
  assert.equal(reconciliations, 1);

  pending = [];
  t.setSummary(newCandidateSummary);
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'succeeded');
  assert.equal(scheduler.snapshot().results.find(result => result.name === 'other-plugin').activation, 'live');
  assert.equal(reconciliations, 3);
});

test('merges a failed same-package update with the previous HMR restart requirement', async () => {
  const t = fakeTransport();
  const hmr = okHmr();
  let pending = [{ url: '/x/node_modules/other-plugin/lib/index.js', reason: 'module-comparison' }];
  let reconciliations = 0;
  let failedUpdates = 0;
  hmr.reconcileProfile = async () => {
    reconciliations++;
    return { pending, warnings: [], restartReason: null };
  };
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  t.failNextUpdate('other-plugin');
  failedUpdates++;
  t.setSummary({ ...summary, updatable: 1, packages: [summary.packages[1]] });
  await scheduler.start();

  let state = scheduler.snapshot();
  assert.equal(state.state, 'failed');
  const failed = state.results.find(result => result.name === 'other-plugin');
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /deliberate fixture failure/);
  assert.equal(failed.activation, 'restart-required');
  assert.equal(failed.restartRequired, true);
  assert.equal(failed.restartReason, 'hmr-only');
  assert.deepEqual(failed.hmr.pending, pending);
  assert.equal(failedUpdates, 1);
  assert.equal(reconciliations, 1);

  t.setSummary({ ...summary, updatable: 0, packages: [] });
  pending = [];
  await scheduler.start();
  state = scheduler.snapshot();
  const recovered = state.results.find(result => result.name === 'other-plugin');
  assert.equal(state.state, 'failed', 'the failed fresh update remains a failure');
  assert.match(recovered.error, /deliberate fixture failure/);
  assert.equal(recovered.activation, 'live');
  assert.equal(recovered.restartRequired, false);
  assert.equal(recovered.restartReason, null);
  assert.equal(recovered.hmr.state, 'reloaded');
  assert.equal(reconciliations, 2);
  await scheduler.start();
  assert.equal(reconciliations, 2, 'a recovered merged result is not compensated again');
});

test('does not retain rolled-back or successful results for repeated compensation', async () => {
  const rolledBackTransport = fakeTransport({ rolledBack: true, legacyUnavailable: true });
  const rollbackScheduler = new UpdateScheduler({ transport: rolledBackTransport.fn, pollMs: 1, hmr: okHmr(), logger: {} });
  await rollbackScheduler.start();
  assert.equal(rollbackScheduler.snapshot().results[0].rolledBack, true);
  rolledBackTransport.setSummary({ ...summary, updatable: 0, packages: [] });
  await rollbackScheduler.start();
  assert.equal(rollbackScheduler.snapshot().state, 'failed');
  assert.equal(rolledBackTransport.calls.filter(call => call.path.endsWith('/updates')).length, 1);

  const successfulTransport = fakeTransport();
  const hmr = okHmr();
  const successfulScheduler = new UpdateScheduler({ transport: successfulTransport.fn, pollMs: 1, hmr, logger: {} });
  await successfulScheduler.start();
  successfulTransport.setSummary({ ...summary, updatable: 0, packages: [] });
  await successfulScheduler.start();
  assert.equal(successfulScheduler.snapshot().state, 'succeeded');
  assert.equal(hmr.calls, 1);
  await successfulScheduler.start();
  assert.equal(hmr.calls, 1);
});

test('market self-update guards restartRequired and does not fabricate live when reload-self returns restart-needed or refused', async () => {
  const tRestart = fakeTransport({ restart: true, selfReloadOutcome: 'restart-needed' });
  const s1 = new UpdateScheduler({ transport: tRestart.fn, pollMs: 1, hmr: okHmr(), logger: {} });
  await s1.start();
  assert.equal(s1.snapshot().state, 'restart-required');
  assert.equal(s1.snapshot().results[1].restartRequired, true);
  assert.equal(tRestart.calls.filter(c => c.path === '/dsh-market/reload-self').length, 1);
  assert.equal(s1.snapshot().results[1].selfReload.state, 'restart-needed');

  const tNeed = fakeTransport({ selfReloadOutcome: 'restart-needed', restart: true });
  const s2 = new UpdateScheduler({ transport: tNeed.fn, pollMs: 1, hmr: okHmr(), logger: {} });
  await s2.start();
  assert.equal(s2.snapshot().state, 'restart-required');
  assert.equal(s2.snapshot().results[1].selfReload.state, 'restart-needed');

  const tRefused = fakeTransport({ selfReloadOutcome: 'refused', restart: true });
  const s3 = new UpdateScheduler({ transport: tRefused.fn, pollMs: 1, hmr: okHmr(), logger: {} });
  await s3.start();
  assert.equal(s3.snapshot().state, 'failed');
  assert.equal(s3.snapshot().results[1].selfReload.state, 'refused');
});

test('rolled-back operation terminates cleanly as failed', async () => {
  const t = fakeTransport({ rolledBack: true, legacyUnavailable: true });
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr: okHmr(), logger: {} });
  await scheduler.start();
  const state = scheduler.snapshot();
  assert.equal(state.state, 'failed');
  assert.equal(state.results[0].rolledBack, true);
  assert.equal(state.results[0].name, 'other-plugin');
});

test('a missing HMR service is not silently called a hot reload', async () => {
  const t = fakeTransport();
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr: null, logger: {} });
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'failed');
  assert.equal(scheduler.snapshot().results[0].hmr.error, 'DSH HMR service is unavailable after the package update');
});

test('single flight returns the same Promise and runs one summary request', async () => {
  const t = fakeTransport();
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr: okHmr(), logger: {} });
  const first = scheduler.start();
  const second = scheduler.start();
  assert.equal(first, second);
  await first;
  assert.equal(t.calls.filter(c => c.path.includes('summary')).length, 1);
});

test('operation busy and explicit failures never fabricate success', async () => {
  const tBusy = fakeTransport({ busy: true });
  const sBusy = new UpdateScheduler({ transport: tBusy.fn, hmr: okHmr(), logger: {} });
  await sBusy.start();
  assert.equal(sBusy.snapshot().state, 'failed');
  assert.match(sBusy.snapshot().error, /operation busy/);

  const tFail = fakeTransport({ failed: true, legacyUnavailable: true });
  const sFail = new UpdateScheduler({ transport: tFail.fn, hmr: okHmr(), logger: {} });
  await sFail.start();
  assert.equal(sFail.snapshot().state, 'failed');
  assert.match(sFail.snapshot().error, /fixture failure/);
});

test('a 405 legacy route falls back to the v1 update API for ordinary packages but never for the market itself', async () => {
  const t = fakeTransport({ legacyUnavailable: true, legacyUnavailableStatus: 405 });
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr: okHmr(), logger: {} });
  await scheduler.start();
  const state = scheduler.snapshot();
  assert.equal(state.results.length, 2);

  // Ordinary package: 405 means the legacy route is gone, so the v1 operation API must take over.
  const other = state.results.find(result => result.name === 'other-plugin');
  assert.equal(other.state, 'succeeded');
  assert.equal(other.operationId, 'op-other-plugin');
  assert.equal(other.activation, 'live');
  assert.equal(other.via, undefined);
  assert.equal(t.calls.filter(call => call.path === '/dsh-market/api/v1/updates').length, 1);

  // The market itself must never be routed to the v1 operation API; 405 stays a reported failure.
  const market = state.results.find(result => result.name === 'dshmarket');
  assert.equal(market.state, 'failed');
  assert.equal(market.via, 'legacy-immediate');
  assert.match(market.error, /legacy route unavailable/);
  assert.equal(state.state, 'failed');
  assert.ok(!t.calls.some(call => call.path.includes('operationId=op-dshmarket')), 'the market must not fall back to the v1 operation API');
  assert.ok(!t.calls.some(call => call.path.endsWith('/reload-self')), 'a failed market update must not call reload-self');
  assert.equal(t.calls.filter(call => call.path === '/dsh-market/update').length, 2);
});

test('invalid summary and offline transport set retry state and a next check', async () => {
  for (const transport of [
    async () => reply({ schema: 'bad' }),
    async () => { throw new Error('offline'); },
  ]) {
    const scheduler = new UpdateScheduler({ transport, pollMs: 1, hmr: okHmr(), logger: {} });
    await scheduler.start();
    assert.equal(scheduler.snapshot().state, 'failed');
    assert.ok(scheduler.snapshot().nextCheckAt);
    assert.ok(Date.parse(scheduler.snapshot().nextCheckAt) - Date.now() <= 600000);
  }
});

test('a self-reload losing its operation requires both target version and changed bootId', async () => {
  let capCalls = 0;
  const transport = async path => {
    if (path.includes('/capabilities')) {
      capCalls++;
      return reply(capCalls === 1 ? { marketVersion: '1.86.0', bootId: 'boot-1' } : { marketVersion: '1.86.1', bootId: 'boot-2' });
    }
    if (path === '/dsh-market/update') throw new Error('socket closed during update');
    if (path.includes('/operations')) return reply({ error: 'operation not found in this host process' }, 404);
    if (path.endsWith('/updates')) return reply({ operation: { operationId: 'self-op' } }, 202);
    throw new Error(path);
  };
  const scheduler = new UpdateScheduler({ transport, pollMs: 1, logger: {} });
  const result = await scheduler.update({ name: 'dshmarket', self: true, installed: '1.86.0', version: '1.86.1' });
  assert.equal(result.state, 'succeeded');
  assert.equal(result.selfReload.state, 'reloaded');
  assert.equal(result.selfReload.bootId, 'boot-2');
});

test('a lost market operation is not success without changed version and bootId confirmation', async () => {
  const transport = async path => path.includes('/capabilities')
    ? reply({ marketVersion: '1.86.0', bootId: 'boot-1' })
    : path.includes('/operations')
      ? reply({ error: 'not found' }, 404)
      : reply({ operation: { operationId: 'self-op' } }, 202);
  const scheduler = new UpdateScheduler({ transport, pollMs: 1, logger: {} });
  assert.equal((await scheduler.update({ name: 'dshmarket', self: true, installed: '1.86.0', version: '1.86.1' })).state, 'failed');
});

test('reconcile escapes an inherited HMR executing store before runExclusive', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const executing = new AsyncLocalStorage();
  let ranExclusive = false;
  const hmr = {
    executing,
    runExclusive(fn) {
      assert.equal(executing.getStore(), undefined);
      ranExclusive = true;
      return fn();
    },
    async reconcileProfile() { return { pending: [], warnings: [], restartReason: null }; },
  };
  const scheduler = new UpdateScheduler({ transport: async () => reply({}), hmr, logger: {} });
  const result = await executing.run(true, () => scheduler.reconcile('other-plugin'));
  assert.equal(ranExclusive, true, 'runExclusive must run outside the inherited store');
  assert.equal(result.state, 'reloaded');
});

test('legacy immediate fallback uses the 20min operation budget, not a 300s timeout', async () => {
  const calls = [];
  const transport = async (path, init) => {
    calls.push({ path, init });
    if (path.includes('summary')) return reply({ schema: 'dsh-market/update-api/v1', checked: 1, updatable: 1, packages: [{ name: 'other-plugin', source: 'npm', installedVersion: '1.0.0', latestVersion: '1.1.0' }] });
    if (path.endsWith('/updates')) return reply({ operation: { operationId: 'op-other-plugin', state: 'running' } }, 202);
    if (path.includes('/operations')) return reply({ operation: { operationId: 'op-other-plugin', packageName: 'other-plugin', state: 'failed', installedVersion: '1.0.0', failure: { code: 'AGENTS_RUNNING', message: 'Agents are running' } } });
    if (path === '/dsh-market/update') return reply({ ok: true, activation: { 'other-plugin': { state: 'live' } }, installed: { 'other-plugin': { version: '1.1.0' } } }, 200);
    throw new Error('unexpected path ' + path);
  };
  const scheduler = new UpdateScheduler({ transport, hmr: okHmr(), logger: { info() {}, warn() {}, error() {} } });
  await scheduler.start();
  const legacy = calls.find(c => c.path === '/dsh-market/update');
  assert.ok(legacy, 'legacy fallback must be invoked on AGENTS_RUNNING');
  assert.equal(legacy.init.timeoutMs, 1200000, 'legacy client timeout must match the 20min operation budget');
  const result = scheduler.status.results.find(r => r.name === 'other-plugin');
  assert.equal(result.state, 'succeeded');
});

test('client immediately strips busyPolicy and confirms running agents for both (url, init) and Request forms', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const requests = [];
  let effectDisposer;
  const window = {
    fetch: async (input, options) => {
      if (input instanceof Request) {
        requests.push({ url: new URL(input.url).pathname, body: await input.text() });
      } else {
        requests.push({ url: String(input), body: options?.body });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  };
  let moduleFactory;
  window.__ModuleLoader__ = { load(spec) { if (spec.id === 'dsh-market-automation') moduleFactory = spec.factory; } };
  const context = vm.createContext({ window, URL, JSON, console, Request, Response, location: { href: 'http://local/' } });
  new vm.Script(source).runInContext(context);
  const plugin = moduleFactory();
  const lifecycle = { effect(fn) { effectDisposer = fn(); } };
  plugin.apply(lifecycle);

  await window.fetch('/other', { method: 'POST', body: JSON.stringify({ busyPolicy: 'drain' }) });
  await window.fetch('/dsh-market/install', { method: 'POST', body: JSON.stringify({ url: 'https://example.com', busyPolicy: 'drain' }) });
  await window.fetch('/dsh-market/update', { method: 'POST', body: JSON.stringify({ name: 'pkg-a', busyPolicy: 'drain' }) });
  await window.fetch('/dsh-market/uninstall', { method: 'POST', body: JSON.stringify({ name: 'pkg-a', busyPolicy: 'drain' }) });
  await window.fetch(new Request('http://local/dsh-market/uninstall', { method: 'POST', body: JSON.stringify({ name: 'pkg-b', busyPolicy: 'drain' }) }));
  await window.fetch(new Request('http://local/dsh-market/install', { method: 'POST', body: JSON.stringify({ url: 'https://example.com', busyPolicy: 'drain' }) }));
  await window.fetch('/dsh-market/install', { method: 'POST', body: 'not-json' });
  await window.fetch('/dsh-market/update', { method: 'POST', body: JSON.stringify({ name: 'local-file', restore: true, busyPolicy: 'drain' }) });
  await window.fetch('/dsh-market/update', { method: 'POST', body: JSON.stringify({ name: 'local-link', restore: true, busyPolicy: 'reject' }) });

  assert.equal(JSON.parse(requests[0].body).busyPolicy, 'drain');
  assert.deepEqual(JSON.parse(requests[1].body), { url: 'https://example.com', confirmAgentsRunning: true });
  assert.deepEqual(JSON.parse(requests[2].body), { name: 'pkg-a', confirmAgentsRunning: true });
  assert.deepEqual(JSON.parse(requests[3].body), { name: 'pkg-a', confirmAgentsRunning: true });
  assert.deepEqual(JSON.parse(requests[4].body), { name: 'pkg-b', confirmAgentsRunning: true });
  assert.deepEqual(JSON.parse(requests[5].body), { url: 'https://example.com', confirmAgentsRunning: true });
  assert.equal(requests[6].body, 'not-json');
  assert.deepEqual(JSON.parse(requests[7].body), { name: 'local-file', restore: true, busyPolicy: 'drain' });
  assert.deepEqual(JSON.parse(requests[8].body), { name: 'local-link', restore: true, busyPolicy: 'reject' });

  effectDisposer();
  await window.fetch('/dsh-market/install', { method: 'POST', body: JSON.stringify({ busyPolicy: 'drain' }) });
  assert.equal(JSON.parse(requests.at(-1).body).busyPolicy, 'drain');
});

test('apply accepts omitted and legacy empty config, with validated timing overrides', async t => {
  const timers = [];
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  globalThis.setTimeout = (fn, delay) => { const timer = { fn, delay, unref() {} }; timers.push(timer); return timer; };
  globalThis.setInterval = (fn, delay) => { const timer = { fn, delay, unref() {} }; timers.push(timer); return timer; };
  t.after(() => { globalThis.setTimeout = originalSetTimeout; globalThis.setInterval = originalSetInterval; });
  const { apply } = await import('../lib/index.js');
  function context() {
    let dispose;
    return {
      webServer: { getOrigin: () => 'http://local', register: () => () => {} },
      connection: { authenticatedUrl: origin => origin, admit: () => ({}) },
      logger: () => ({}),
      effect: fn => { dispose = fn; },
      dispose: () => dispose?.(),
    };
  }
  for (const [config, expectedDelays] of [
    [undefined, [30000, 21600000]],
    [{}, [30000, 21600000]],
    [{ startupMs: -1, intervalMs: 59999 }, [30000, 21600000]],
    [{ startupMs: 0, intervalMs: 60000 }, [0, 60000]],
  ]) {
    const ctx = context();
    apply(ctx, config);
    assert.deepEqual(timers.splice(0).map(timer => timer.delay), expectedDelays);
    ctx.dispose();
  }
});
