import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { selectUpdates, UpdateScheduler } from '../lib/updater.js';

const summary = { schema: 'dsh-market/update-api/v1', checked: 5, updatable: 2, packages: [
  { name: 'dshmarket', source: 'npm', installedVersion: '1.0.0', latestVersion: '1.9.0' },
  { name: 'other-plugin', source: 'npm', installedVersion: '1.0.0', latestVersion: '1.1.0' },
]};
const hmr = { calls: 0, async runExclusive(fn) { this.calls++; return fn(); }, async reconcileProfile() { return { pending: [], warnings: [], restartReason: null }; } };
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
const fakeTransport = (options = {}) => {
  const calls = [];
  return { calls, fn: async (path, init) => {
    calls.push({ path, body: init?.body });
    if (path.includes('summary')) return reply(summary);
    if (path.includes('/capabilities')) return reply({ marketVersion: '1.9.0' });
    if (path.endsWith('/updates')) {
      if (options.busy) return reply({ error: 'operation busy' }, 409);
      const { packageName } = JSON.parse(init.body);
      return reply({ operation: { operationId: 'op-' + packageName, state: 'running' } }, 202);
    }
    if (path.includes('/operations')) {
      const id = new URL(path, 'http://local').searchParams.get('operationId');
      const name = id.slice(3); const version = name === 'dshmarket' ? '1.9.0' : '1.1.0';
      return reply({ operation: { operationId: id, packageName: name, state: options.failed ? 'failed' : 'succeeded', installedVersion: version, outcome: { activation: options.restart ? 'restart-required' : 'live', restartRequired: !!options.restart }, failure: options.failed ? { message: 'deliberate fixture failure' } : null } });
    }
    throw new Error('unexpected path ' + path);
  }};
};
test('selects compatible public targets, keeps linked packages untouched, and updates market last', () => {
  assert.deepEqual(selectUpdates({ ...summary, packages: [...summary.packages, { name: 'local', source: 'linked', latestVersion: '2.0.0' }] }), [
    { name: 'other-plugin', version: '1.1.0', installed: '1.0.0', self: false },
    { name: 'dshmarket', version: '1.9.0', installed: '1.0.0', self: true },
  ]);
});
test('updates each package through public operations, hot reloads ordinary packages, and verifies market reload', async () => {
  const t = fakeTransport(); const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr, logger: {} });
  await scheduler.start();
  const state = scheduler.snapshot();
  assert.equal(state.state, 'succeeded'); assert.equal(state.results.length, 2);
  assert.equal(state.results[0].activation, 'live'); assert.equal(state.results[0].hmr.state, 'reloaded');
  assert.equal(state.results[1].selfReload.state, 'reloaded');
  assert.deepEqual(t.calls.filter(c => c.path.endsWith('/updates')).map(c => JSON.parse(c.body)), [{ packageName: 'other-plugin' }, { packageName: 'dshmarket' }]);
});
test('restart-required remains distinct when HMR reports a restart reason', async () => {
  const t = fakeTransport({ restart: true });
  const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, hmr: { runExclusive: fn => fn(), reconcileProfile: async () => ({ restartReason: 'native addon changed', pending: [], warnings: [] }) }, logger: {} });
  await scheduler.start(); assert.equal(scheduler.snapshot().state, 'restart-required');
});
test('a missing HMR service is not silently called a hot reload', async () => {
  const t = fakeTransport(); const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 1, logger: {} });
  await scheduler.start(); assert.equal(scheduler.snapshot().state, 'failed'); assert.match(scheduler.snapshot().results[0].error, /hot reload failed/);
});
test('single flight returns the same Promise and runs one summary request', async () => {
  const t = fakeTransport(); const scheduler = new UpdateScheduler({ transport: t.fn, pollMs: 10, hmr, logger: {} });
  const first = scheduler.start(); const second = scheduler.start();
  assert.equal(first, second); await first;
  assert.equal(t.calls.filter(c => c.path.includes('summary')).length, 1);
});
test('operation busy is a failure, never a fabricated success', async () => {
  const t = fakeTransport({ busy: true }); const scheduler = new UpdateScheduler({ transport: t.fn, hmr, logger: {} });
  await scheduler.start(); assert.equal(scheduler.snapshot().state, 'failed'); assert.match(scheduler.snapshot().error, /operation busy/);
});
test('an explicit operation failure is preserved', async () => {
  const t = fakeTransport({ failed: true }); const scheduler = new UpdateScheduler({ transport: t.fn, hmr, logger: {} });
  await scheduler.start(); assert.equal(scheduler.snapshot().state, 'failed'); assert.match(scheduler.snapshot().error, /fixture failure/);
});
test('invalid summary and offline transport set retry state and a next check', async () => {
  for (const transport of [async () => reply({ packages: [] }), async () => { throw new Error('offline'); }]) {
    const scheduler = new UpdateScheduler({ transport, logger: {} }); await scheduler.start();
    assert.equal(scheduler.snapshot().state, 'failed'); assert.ok(scheduler.snapshot().error); assert.ok(scheduler.snapshot().nextCheckAt);
    assert.ok(Date.parse(scheduler.snapshot().nextCheckAt) - Date.now() <= 600000);
  }
});
test('a self-reload losing its operation is confirmed by live capabilities', async () => {
  let count = 0;
  const transport = async path => {
    if (path.includes('/capabilities')) return reply({ marketVersion: ++count === 1 ? '1.86.0' : '1.86.1' });
    if (path.includes('/operations')) return reply({ error: 'operation not found in this host process' }, 404);
    if (path.endsWith('/updates')) return reply({ operation: { operationId: 'self-op' } }, 202);
    throw new Error(path);
  };
  const scheduler = new UpdateScheduler({ transport, pollMs: 1, logger: {} });
  const result = await scheduler.update({ name: 'dshmarket', self: true, installed: '1.86.0', version: '1.86.1' });
  assert.equal(result.state, 'succeeded'); assert.equal(result.selfReload.state, 'reloaded'); assert.equal(result.installed, '1.86.1');
});
test('a lost market operation is not success without version confirmation', async () => {
  const transport = async path => path.includes('/capabilities') ? reply({ marketVersion: '1.86.0' }) : path.includes('/operations') ? reply({ error: 'not found' }, 404) : reply({ operation: { operationId: 'self-op' } }, 202);
  const scheduler = new UpdateScheduler({ transport, pollMs: 1, logger: {} });
  assert.equal((await scheduler.update({ name: 'dshmarket', version: '1.86.1' })).state, 'failed');
});
test('client strips only install/uninstall drain policy and preserves the uninstall confirmation', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const requests = []; let effectDisposer; let fetchCalls = 0;
  const response = (body, status = 200) => ({ status, json: async () => body, clone() { return this; } });
  const window = { fetch: async (url, options) => { fetchCalls++; requests.push({ url, options }); if (url === '/dsh-market/uninstall' && !requests.slice(0, -1).some(request => request.url === '/dsh-market/uninstall')) return response({ error: 'Agents are running', agentsBusy: true, runningAgents: ['a'] }, 409); return response({ ok: true }); } };
  let moduleFactory;
  window.__ModuleLoader__ = { load(spec) { if (spec.id === 'dsh-plugin-automation') moduleFactory = spec.factory; } };
  const context = vm.createContext({ window, URL, JSON, console, Request, location: { href: 'http://local/' } });
  new vm.Script(source).runInContext(context);
  const plugin = moduleFactory(); context.window.__DSH_PLUGIN__ = plugin;
  const lifecycle = { effect(fn) { effectDisposer = fn(); } };
  context.window.__DSH_PLUGIN__.apply(lifecycle);
  await window.fetch('/other', { method: 'POST', body: '{}' });
  await window.fetch('/dsh-market/install', { method: 'POST', body: JSON.stringify({ name: 'test', busyPolicy: 'drain' }) });
  await window.fetch('/dsh-market/uninstall', { method: 'POST', body: JSON.stringify({ name: 'test', busyPolicy: 'drain' }) });
  await window.fetch('/dsh-market/uninstall', { method: 'POST', body: JSON.stringify({ name: 'test', busyPolicy: 'drain' }) });
  assert.equal(requests[0].options.body, '{}');
  assert.equal(JSON.parse(requests[1].options.body).busyPolicy, undefined);
  assert.equal(JSON.parse(requests[2].options.body).confirmAgentsRunning, undefined);
  assert.equal(JSON.parse(requests[3].options.body).confirmAgentsRunning, true);
  effectDisposer();
  await window.fetch('/dsh-market/install', { body: JSON.stringify({ busyPolicy: 'drain' }) });
  assert.equal(JSON.parse(requests.at(-1).options.body).busyPolicy, 'drain');
});
