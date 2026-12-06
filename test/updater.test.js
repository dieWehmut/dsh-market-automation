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

const okHmr = () => ({
  calls: 0,
  async runExclusive(fn) { this.calls++; return fn(); },
  async reconcileProfile() { return { pending: [], warnings: [], restartReason: null }; },
});

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

const fakeTransport = (options = {}) => {
  const calls = [];
  let reloadedSelf = false;
  return {
    calls,
    fn: async (path, init) => {
      calls.push({ path, method: init?.method ?? 'GET', body: init?.body });
      if (path.includes('summary')) return reply(summary);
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
