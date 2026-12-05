export const SELF_NAMES = new Set(['dshmarket', 'dsh-market']);
const wait = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

export function selectUpdates(summary) {
  if (!summary || summary.schema !== 'dsh-market/update-api/v1' || !Array.isArray(summary.packages))
    throw new Error('dshmarket returned an invalid updates summary');
  return summary.packages.filter(p => p && typeof p.name === 'string' && typeof p.latestVersion === 'string' && p.source !== 'linked')
    .map(p => ({ name: p.name, version: p.latestVersion, installed: p.installedVersion ?? null, self: SELF_NAMES.has(p.name) }))
    .sort((a, b) => Number(a.self) - Number(b.self));
}

export class UpdateScheduler {
  constructor({ transport, intervalMs = 21600000, pollMs = 1000, operationTimeoutMs = 1200000, logger = console, hmr = null } = {}) {
    Object.assign(this, { transport, intervalMs, pollMs, operationTimeoutMs, logger, hmr, running: null });
    this.status = { state: 'idle', nextCheckAt: null, lastStartedAt: null, lastFinishedAt: null, lastSuccessAt: null, error: null, results: [], session: { authenticated: false, nextRetryAt: null } };
  }
  snapshot() { return structuredClone(this.status); }
  setSessionStatus(session) { this.status.session = structuredClone(session); }
  nextCheck() {
    const delay = this.status.state === 'failed' ? Math.min(this.intervalMs, 600000) : this.intervalMs;
    this.status.nextCheckAt = new Date(Date.now() + delay).toISOString();
  }
  async request(path, options) {
    const response = await this.transport(path, options);
    const body = await response.json();
    if (!response.ok) throw new Error(body?.error ?? body?.failure?.message ?? 'dshmarket returned HTTP ' + response.status);
    return body;
  }
  start() {
    if (this.running) return this.running;
    this.running = this.cycle().finally(() => { this.running = null; this.nextCheck(); });
    return this.running;
  }
  async cycle() {
    this.status.state = 'running';
    this.status.error = null;
    this.status.lastStartedAt = new Date().toISOString();
    this.status.results = [];
    this.logger.info?.('[dsh-plugin-automation]', 'update cycle started');
    try {
      const candidates = selectUpdates(await this.request('/dsh-market/api/v1/updates/summary'));
      this.logger.info?.('[dsh-plugin-automation]', 'update candidates', candidates);
      const results = [];
      for (const candidate of candidates) {
        const result = await this.update(candidate);
        results.push(result);
        this.status.results = [...results];
      }
      const failed = results.filter(result => result.state !== 'succeeded');
      this.status.state = failed.length ? 'failed' : results.some(p => p.restartRequired) ? 'restart-required' : 'succeeded';
      if (failed.length) this.status.error = failed.map(p => p.name + ': ' + (p.error ?? p.state)).join('; ');
      else this.status.lastSuccessAt = new Date().toISOString();
      this.logger.info?.('[dsh-plugin-automation]', 'update cycle results', results);
    } catch (error) {
      this.status.state = 'failed';
      this.status.error = error instanceof Error ? error.message : String(error);
      this.logger.error?.('[dsh-plugin-automation]', this.status.error);
    } finally { this.status.lastFinishedAt = new Date().toISOString(); }
  }
  async update(candidate) {
    const before = candidate.self ? { marketVersion: candidate.installed ?? null } : null;
    let operation;
    try {
      const started = await this.request('/dsh-market/api/v1/updates', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ packageName: candidate.name }),
      });
      const id = started.operation?.operationId;
      if (typeof id !== 'string') throw new Error('missing dshmarket operation ID');
      operation = await this.waitForOperation(id);
    } catch (error) {
      if (candidate.self && error?.status === 404) return this.confirmReload(candidate, before);
      return { name: candidate.name, target: candidate.version, state: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
    if (candidate.self && operation.state === 'succeeded' && operation.selfReload?.state !== 'reloaded') return this.confirmReload(candidate, before);
    if (candidate.self || operation.state !== 'succeeded') return operation;
    const hmr = await this.reconcile();
    if (hmr.state === 'failed') return { ...operation, state: 'failed', hmr, error: 'updated on disk, but hot reload failed: ' + (hmr.error ?? 'HMR unavailable') };
    return { ...operation, hmr, activation: hmr.state === 'reloaded' ? 'live' : operation.activation, restartRequired: operation.restartRequired || hmr.state === 'restart-required' };
  }
  async confirmReload(candidate, before) {
    for (let attempt = 0; attempt < 30; attempt++) {
      await wait(this.pollMs);
      try {
        const capabilities = await this.request('/dsh-market/api/v1/capabilities');
        if (capabilities.marketVersion === candidate.version && before?.marketVersion !== candidate.version)
          return { name: candidate.name, target: candidate.version, state: 'succeeded', installed: candidate.version, activation: 'live', restartRequired: false, selfReload: { state: 'reloaded', verifiedBy: 'capabilities-after-reload' } };
      } catch (error) { this.logger.info?.('[dsh-plugin-automation]', 'waiting for reloaded dshmarket', String(error)); }
    }
    return { name: candidate.name, target: candidate.version, state: 'failed', error: 'The operation disappeared during market reload and the target version could not be confirmed' };
  }
  async waitForOperation(id) {
    const deadline = Date.now() + this.operationTimeoutMs;
    while (Date.now() < deadline) {
      const response = await this.transport('/dsh-market/api/v1/operations?operationId=' + encodeURIComponent(id));
      const body = await response.json();
      if (!response.ok) { const error = new Error(body?.error ?? body?.failure?.message ?? 'dshmarket returned HTTP ' + response.status); error.status = response.status; throw error; }
      const op = body.operation;
      if (['succeeded', 'failed', 'cancelled'].includes(op?.state)) {
        const result = { name: id, target: null, state: op.state, installed: op.installedVersion, activation: op.outcome?.activation ?? null, restartRequired: op.outcome?.restartRequired === true, selfReload: op.outcome?.selfReload ?? null, error: op.error ?? op.failure?.message ?? null };
        return result;
      }
      await wait(this.pollMs);
    }
    return { name: id, target: null, state: 'timeout', error: 'dshmarket update did not finish within 20 minutes' };
  }
  async reconcile() {
    const hmr = typeof this.hmr === 'function' ? this.hmr() : this.hmr;
    if (!hmr) return { state: 'failed', error: 'DSH HMR service is unavailable after the package update' };
    try {
      const result = await hmr.runExclusive(() => hmr.reconcileProfile());
      return { state: result?.restartReason ? 'restart-required' : 'reloaded', ...result };
    } catch (error) {
      return { state: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  }
}
