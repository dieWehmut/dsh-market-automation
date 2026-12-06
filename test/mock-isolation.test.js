import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { UpdateScheduler } from '../lib/updater.js';

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

test('isolated mock host mutates with active agents, preserves file/link, and reloads market last', async t => {
  const requests = [];
  const updated = [];
  let marketVersion = '1.86.0';
  let bootId = 'mock-boot-1';
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    try {
      const body = request.method === 'POST' ? await readJson(request) : null;
      requests.push({ path: url.pathname, method: request.method, body });
      if (url.pathname === '/dsh-market/restart' || url.pathname === '/dsh-market/api/v1/restart') {
        send(500, { error: 'mock host restart is forbidden' });
        return;
      }
      if (['/dsh-market/install', '/dsh-market/uninstall'].includes(url.pathname)) {
        const immediate = body.confirmAgentsRunning === true && body.busyPolicy === undefined;
        send(immediate ? 200 : 409, immediate
          ? { ok: true, activeAgents: 1, queued: false }
          : { ok: false, agentsBusy: true, queued: true });
        return;
      }
      if (url.pathname === '/dsh-market/api/v1/capabilities') {
        send(200, { marketVersion, bootId });
        return;
      }
      if (url.pathname === '/dsh-market/api/v1/updates/summary') {
        send(200, {
          schema: 'dsh-market/update-api/v1',
          checked: 5,
          updatable: 4,
          packages: [
            { name: 'dshmarket', source: 'npm', installedVersion: '1.86.0', latestVersion: '1.86.1' },
            { name: 'mock-plugin', source: 'npm', installedVersion: '1.0.0', latestVersion: '1.1.0' },
            { name: 'mock-file', source: 'file', installedVersion: '1.0.0', latestVersion: '2.0.0' },
            { name: 'mock-link', source: 'linked', installedVersion: '1.0.0', latestVersion: '2.0.0' },
          ],
        });
        return;
      }
      if (url.pathname === '/dsh-market/update' && request.method === 'POST') {
        const immediate = body.confirmAgentsRunning === true && body.busyPolicy === undefined;
        if (!immediate) {
          send(409, { schema: 'dsh-market/update-api/v1', error: 'active agents require explicit confirmation' });
          return;
        }
        const name = body.name;
        updated.push(name);
        if (name === 'dshmarket') marketVersion = '1.86.1';
        send(200, {
          ok: true,
          activation: { [name]: { state: name === 'dshmarket' ? 'restart' : 'live' } },
          installed: { [name]: { version: name === 'dshmarket' ? '1.86.1' : '1.1.0' } },
        });
        return;
      }
      if (url.pathname === '/dsh-market/api/v1/operations') {
        const name = url.searchParams.get('operationId').replace('mock-', '');
        send(200, {
          schema: 'dsh-market/update-api/v1',
          operation: {
            operationId: `mock-${name}`,
            packageName: name,
            state: 'succeeded',
            installedVersion: name === 'dshmarket' ? '1.86.1' : '1.1.0',
            outcome: { restartRequired: false },
          },
        });
        return;
      }
      if (url.pathname === '/dsh-market/reload-self' && request.method === 'POST') {
        assert.deepEqual(updated, ['mock-plugin', 'dshmarket']);
        bootId = 'mock-boot-2';
        send(200, { ok: true, outcome: 'reloaded', from: '1.86.0', to: '1.86.1' });
        return;
      }
      send(404, { error: 'unknown mock route' });
    } catch (error) {
      send(500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const window = { fetch: globalThis.fetch.bind(globalThis) };
  let moduleFactory;
  window.__ModuleLoader__ = { load(spec) { if (spec.id === 'dsh-market-automation') moduleFactory = spec.factory; } };
  vm.runInNewContext(source, { window, URL, JSON, console, Request, Response, location: { href: origin + '/' } });
  const plugin = moduleFactory();
  let disposeClient;
  plugin.apply({ effect(fn) { disposeClient = fn(); } });
  t.after(() => disposeClient?.());

  for (const path of ['/dsh-market/install', '/dsh-market/uninstall']) {
    const response = await window.fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'mock-active-agent-plugin', busyPolicy: 'drain' }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, activeAgents: 1, queued: false });
  }

  let reconcileCalls = 0;
  const scheduler = new UpdateScheduler({
    transport: async (path, options) => fetch(origin + path, options),
    pollMs: 1,
    hmr: {
      executing: { exit: fn => fn() },
      async runExclusive(fn) { return fn(); },
      async reconcileProfile() { reconcileCalls++; return { pending: [], restartReason: null }; },
    },
    logger: {},
  });
  await scheduler.start();
  assert.equal(scheduler.snapshot().state, 'succeeded', JSON.stringify({ status: scheduler.snapshot(), requests }, null, 2));
  assert.deepEqual(updated, ['mock-plugin', 'dshmarket']);
  assert.equal(reconcileCalls, 1);
  assert.equal(marketVersion, '1.86.1');
  assert.equal(bootId, 'mock-boot-2');
  assert.ok(requests.some(request => request.path === '/dsh-market/reload-self'));
  assert.ok(requests.every(request => request.path !== '/dsh-market/restart' && request.path !== '/dsh-market/api/v1/restart'));
  assert.ok(requests.every(request => request.body?.busyPolicy === undefined));
});
