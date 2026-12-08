export const SELF_NAMES = new Set(['dshmarket', 'dsh-market']);
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled', 'rolled-back']);
const wait = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

export function selectUpdates(summary) {
  if (!summary || summary.schema !== 'dsh-market/update-api/v1' || !Array.isArray(summary.packages))
    throw new Error('dshmarket returned an invalid updates summary');
  return summary.packages
    .filter(p => p && typeof p.name === 'string' && typeof p.latestVersion === 'string' && p.source === 'npm')
    .map(p => ({
      name: p.name,
      version: p.latestVersion,
      installed: p.installedVersion ?? null,
      source: p.source ?? null,
      self: SELF_NAMES.has(p.name),
    }))
    .sort((a, b) => Number(a.self) - Number(b.self));
}

function pendingNeedsRestart(pending, packageName) {
  if (!pending) return false;
  if (Array.isArray(pending)) {
    if (pending.length === 0) return false;
    if (!packageName) return true;
    const marker = '/node_modules/' + packageName + '/';
    return pending.some(item => {
      if (typeof item === 'string') return item.includes(marker) || item === packageName;
      if (!item || typeof item !== 'object') return false;
      if (item.reason === 'module-comparison') return true;
      if (typeof item.name === 'string' && item.name === packageName) return true;
      return typeof item.url === 'string' && item.url.includes(marker);
    });
  }
  if (typeof pending === 'object') {
    const keys = Object.keys(pending);
    if (keys.length === 0) return false;
    return !packageName || keys.includes(packageName);
  }
  return false;
}

function isRestartActivation(value) {
  return value === 'restart' || value === 'restart-required';
}

export class UpdateScheduler {
  constructor({ transport, intervalMs = 21600000, pollMs = 1000, operationTimeoutMs = 1200000, logger = console, hmr = null } = {}) {
    Object.assign(this, { transport, intervalMs, pollMs, operationTimeoutMs, logger, hmr, running: null });
    this.status = {
      state: 'idle',
      nextCheckAt: null,
      lastStartedAt: null,
      lastFinishedAt: null,
      lastSuccessAt: null,
      error: null,
      results: [],
      session: { authenticated: false, nextRetryAt: null },
    };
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
    if (!response.ok) {
      const error = new Error(body?.error ?? body?.failure?.message ?? 'dshmarket returned HTTP ' + response.status);
      error.status = response.status;
      error.body = body;
      throw error;
    }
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
    const previousResults = this.status.results;
    this.logger.info?.('[dsh-market-automation]', 'update cycle started');
    try {
      const candidates = selectUpdates(await this.request('/dsh-market/api/v1/updates/summary?refresh=1', { timeoutMs: 300000 }));
      this.logger.info?.('[dsh-market-automation]', 'update candidates', candidates);
      const results = [];
      this.status.results = results;
      const candidateNames = new Set(candidates.map(candidate => candidate.name));
      const resultIndexes = new Map();
      const recordResult = result => {
        const existing = resultIndexes.get(result.name);
        if (existing !== undefined) {
          const previous = results[existing];
          if (result.state !== 'succeeded' && previous.state === 'succeeded' &&
            previous.restartRequired && previous.restartReason === 'hmr-only') {
            const hmr = previous.hmr;
            result = {
              ...result,
              hmr,
              activation: 'restart-required',
              restartRequired: true,
              // A failed fresh update must not erase the older disk update's
              // pending activation. An HMR failure itself remains terminal.
              restartReason: hmr?.state === 'failed' ? null : 'hmr-only',
            };
          }
        }
        if (existing === undefined) resultIndexes.set(result.name, results.push(result) - 1);
        else results[existing] = result;
        this.status.results = [...results];
      };
      for (const result of previousResults) {
        if (candidateNames.has(result.name) || result.rolledBack ||
          result.restartRequired !== true || result.restartReason !== 'hmr-only' ||
          result.hmr?.state !== 'restart-required') {
          recordResult(result);
          continue;
        }
        const hmr = await this.reconcile(result.name);
        if (hmr.state === 'failed') {
          recordResult({
            ...result,
            state: 'failed',
            hmr,
            restartReason: null,
            error: 'updated on disk, but hot reload failed: ' + (hmr.error ?? 'HMR unavailable'),
          });
          continue;
        }
        const recovered = hmr.state === 'reloaded';
        recordResult({
          ...result,
          hmr,
          activation: recovered ? 'live' : 'restart-required',
          restartRequired: !recovered,
          restartReason: recovered ? null : 'hmr-only',
        });
      }
      for (const candidate of candidates) {
        const result = await this.update(candidate);
        recordResult(result);
      }
      const failed = results.filter(result => result.state !== 'succeeded');
      this.status.state = failed.length ? 'failed' : results.some(p => p.restartRequired) ? 'restart-required' : 'succeeded';
      if (failed.length) this.status.error = failed.map(p => p.name + ': ' + (p.error ?? p.state)).join('; ');
      else this.status.lastSuccessAt = new Date().toISOString();
      this.logger.info?.('[dsh-market-automation]', 'update cycle results', results);
    } catch (error) {
      // A failed cycle is not evidence that an earlier disk update became live.
      this.status.results = previousResults;
      this.status.state = 'failed';
      this.status.error = error instanceof Error ? error.message : String(error);
      this.logger.error?.('[dsh-market-automation]', this.status.error);
    } finally { this.status.lastFinishedAt = new Date().toISOString(); }
  }
  async readCapabilities() {
    try {
      const cap = await this.request('/dsh-market/api/v1/capabilities', { timeoutMs: 15000 });
      return {
        marketVersion: typeof cap?.marketVersion === 'string' ? cap.marketVersion : null,
        bootId: typeof cap?.bootId === 'string' ? cap.bootId : null,
      };
    } catch {
      return null;
    }
  }
  async updateImmediateLegacy(candidate) {
    const payload = {
      name: candidate.name,
      confirmAgentsRunning: true,
      ...(EXACT_SEMVER_RE.test(candidate.version) ? { compatVersion: candidate.version } : {}),
    };
    // The market's own install timeout is 15min (dsh-cli.js:400 INSTALL_TIMEOUT_MS),
    // and it can retry once after cleaning a stale lock — the deep-ptc-mode update on
    // .4 ran ~907s and still exited 0. A 300s client timeout reported that disk update
    // as failed while the market kept running it to success. Match the v1 operation
    // budget (operationTimeoutMs, 20min) so a slow-but-succeeding legacy update is
    // never misreported.
    const response = await this.transport('/dsh-market/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: this.operationTimeoutMs,
    });
    const body = await response.json();
    if (!response.ok || body?.ok !== true) {
      if ((response.status === 404 || response.status === 405) && !candidate.self) {
        const error = new Error(body?.error ?? ('dshmarket returned HTTP ' + response.status));
        error.status = response.status;
        throw error;
      }
      return {
        name: candidate.name,
        target: candidate.version,
        state: 'failed',
        installed: candidate.installed,
        activation: null,
        restartRequired: false,
        selfReload: null,
        failureCode: body?.failureCode ?? (body?.agentsBusy === true ? 'AGENTS_RUNNING' : null),
        error: body?.error ?? ('dshmarket returned HTTP ' + response.status),
        via: 'legacy-immediate',
      };
    }
    const actState = body?.activation?.[candidate.name]?.state ?? null;
    const restartRequired = isRestartActivation(actState) || body?.failureCode === 'RESTART_REQUIRED';
    const installed = body?.installed?.[candidate.name]?.version ?? candidate.version;
    return {
      name: candidate.name,
      target: candidate.version,
      state: 'succeeded',
      installed,
      activation: restartRequired ? 'restart-required' : actState,
      restartRequired,
      selfReload: null,
      error: null,
      via: 'legacy-immediate',
    };
  }
  async update(candidate) {
    let before = null;
    if (candidate.self) {
      const cap = await this.readCapabilities();
      before = {
        marketVersion: cap?.marketVersion ?? candidate.installed ?? null,
        bootId: cap?.bootId ?? null,
      };
    }
    let operation;
    try {
      operation = await this.updateImmediateLegacy(candidate);
    } catch (error) {
      if (candidate.self && error?.status !== 404 && error?.status !== 405) {
        return this.confirmReload(candidate, before, { requireBootChange: Boolean(before?.bootId) });
      }
      if (error?.status !== 404 && error?.status !== 405) {
        return {
          name: candidate.name,
          target: candidate.version,
          state: 'failed',
          installed: candidate.installed,
          restartRequired: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (!operation && candidate.self) {
      return this.reloadSelf(candidate, before, {
        name: candidate.name,
        target: candidate.version,
        state: 'succeeded',
        installed: candidate.installed,
        restartRequired: false,
      });
    }
    if (!operation) try {
      const started = await this.request('/dsh-market/api/v1/updates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ packageName: candidate.name, confirmAgentsRunning: true }),
        timeoutMs: 60000,
      });
      const id = started.operation?.operationId;
      if (typeof id !== 'string') throw new Error('missing dshmarket operation ID');
      operation = await this.waitForOperation(id, candidate);
    } catch (error) {
      return {
        name: candidate.name,
        target: candidate.version,
        state: 'failed',
        installed: candidate.installed,
        restartRequired: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (operation.state === 'failed' && operation.failureCode === 'AGENTS_RUNNING') {
      try {
        operation = await this.updateImmediateLegacy(candidate);
      } catch (error) {
        return {
          name: candidate.name,
          target: candidate.version,
          state: 'failed',
          installed: candidate.installed,
          restartRequired: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (operation.state !== 'succeeded') return operation;

    if (candidate.self) {
      const selfState = operation.selfReload?.state ?? null;
      if (selfState === 'refused' || selfState === 'failed' || selfState === 'unsupported') {
        return { ...operation, state: 'failed', error: operation.error ?? ('market self-reload ' + selfState) };
      }
      if (selfState === 'reloaded') {
        return { ...operation, activation: 'live', restartRequired: false };
      }
      return this.reloadSelf(candidate, before, operation);
    }

    const hmr = await this.reconcile(candidate.name);
    if (hmr.state === 'failed') {
      return {
        ...operation,
        state: 'failed',
        hmr,
        error: 'updated on disk, but hot reload failed: ' + (hmr.error ?? 'HMR unavailable'),
      };
    }
    const restartRequired = operation.restartRequired || isRestartActivation(operation.activation) || hmr.state === 'restart-required';
    const activation = restartRequired ? 'restart-required' : (hmr.state === 'reloaded' ? 'live' : operation.activation);
    return {
      ...operation,
      hmr,
      activation,
      restartRequired,
      // Only a plain package whose own update did not request a restart may be
      // reconciled on a later round. Never downgrade an explicit restart.
      restartReason: restartRequired && !operation.restartRequired &&
        !isRestartActivation(operation.activation) && !candidate.self ? 'hmr-only' : null,
    };
  }
  async reloadSelf(candidate, before, operation) {
    let response;
    let body = null;
    try {
      response = await this.transport('/dsh-market/reload-self', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        timeoutMs: 60000,
      });
      body = await response.json();
    } catch (error) {
      this.logger.info?.('[dsh-market-automation]', 'reload-self transport interrupted during market swap', String(error));
      return this.confirmReload(candidate, before, { requireBootChange: Boolean(before?.bootId) });
    }
    const outcome = body?.outcome ?? null;
    if (outcome === 'reloaded') {
      return this.confirmReload(candidate, before);
    }
    if (outcome === 'current') {
      return this.confirmReload(candidate, before, { requireBootChange: false });
    }
    if (outcome === 'queued') {
      return this.confirmReload(candidate, before);
    }
    if (outcome === 'restart-needed') {
      return {
        ...operation,
        state: 'succeeded',
        activation: 'restart-required',
        restartRequired: true,
        selfReload: { state: 'restart-needed', detail: body?.detail ?? body?.error ?? null },
      };
    }
    if (outcome === 'refused' || outcome === 'unsupported' || outcome === 'failed') {
      return {
        ...operation,
        state: 'failed',
        restartRequired: false,
        selfReload: { state: outcome, detail: body?.detail ?? body?.error ?? null },
        error: body?.error ?? body?.detail ?? ('market self-reload ' + outcome),
      };
    }
    if (response.status === 404 || response.status === 502 || response.status === 503) {
      return this.confirmReload(candidate, before);
    }
    return {
      ...operation,
      state: 'failed',
      restartRequired: false,
      error: body?.error ?? ('unexpected reload-self response HTTP ' + response.status),
    };
  }
  async confirmReload(candidate, before, { requireBootChange = false } = {}) {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (attempt > 0) await wait(this.pollMs);
      try {
        const capabilities = await this.request('/dsh-market/api/v1/capabilities', { timeoutMs: 15000 });
        const versionMatched = capabilities.marketVersion === candidate.version && before?.marketVersion !== candidate.version;
        const bootChanged = !requireBootChange || !before?.bootId || (typeof capabilities.bootId === 'string' && capabilities.bootId !== before.bootId);
        if (versionMatched && bootChanged) {
          return {
            name: candidate.name,
            target: candidate.version,
            state: 'succeeded',
            installed: candidate.version,
            activation: 'live',
            restartRequired: false,
            selfReload: {
              state: 'reloaded',
              verifiedBy: 'capabilities-after-reload',
              bootId: capabilities.bootId ?? null,
            },
          };
        }
      } catch (error) {
        this.logger.info?.('[dsh-market-automation]', 'waiting for reloaded dshmarket', String(error));
      }
    }
    return {
      name: candidate.name,
      target: candidate.version,
      state: 'failed',
      installed: candidate.installed,
      restartRequired: false,
      error: 'The operation disappeared during market reload and the target version could not be confirmed',
    };
  }
  async waitForOperation(id, candidate) {
    const deadline = Date.now() + this.operationTimeoutMs;
    const pkgName = candidate?.name ?? id;
    const target = candidate?.version ?? null;
    while (Date.now() < deadline) {
      const response = await this.transport('/dsh-market/api/v1/operations?operationId=' + encodeURIComponent(id), { timeoutMs: 15000 });
      const body = await response.json();
      if (!response.ok) {
        const error = new Error(body?.error ?? body?.failure?.message ?? 'dshmarket returned HTTP ' + response.status);
        error.status = response.status;
        throw error;
      }
      const op = body.operation;
      if (TERMINAL_STATES.has(op?.state)) {
        const rolledBack = op.state === 'rolled-back';
        const state = rolledBack ? 'failed' : op.state;
        const act = op.outcome?.activation ?? null;
        return {
          name: op.packageName ?? pkgName,
          target,
          operationId: id,
          state,
          rolledBack: rolledBack || undefined,
          installed: op.installedVersion,
          activation: act,
          restartRequired: op.outcome?.restartRequired === true || isRestartActivation(act),
          selfReload: op.outcome?.selfReload ?? null,
          failureCode: op.failure?.code ?? null,
          error: op.error ?? op.failure?.message ?? (rolledBack ? 'update was rolled back' : null),
        };
      }
      await wait(this.pollMs);
    }
    return { name: pkgName, target, operationId: id, state: 'timeout', restartRequired: false, error: 'dshmarket update did not finish within 20 minutes' };
  }
  async reconcile(packageName = null) {
    const hmr = typeof this.hmr === 'function' ? this.hmr() : this.hmr;
    if (!hmr) return { state: 'failed', error: 'DSH HMR service is unavailable after the package update' };
    // The scheduler's startup/interval timers are created inside apply(). When apply()
    // runs inside a profile-reconciliation transaction (e.g. after a config row is
    // appended to cordis.patch.yml), those timers inherit that transaction's
    // executing AsyncLocalStorage store. Long after the transaction finished, the
    // timer callback still carries the stale store, so hmr.runExclusive() refuses
    // with "HMR transactions cannot be nested". HMR itself escapes the same trap
    // for its config watchers via executing.exit() (index.js:772). Mirror that: run
    // the exclusive swap outside any inherited store, then reconcileProfile() inside
    // runExclusive() as its own contract requires (index.js:1326).
    const escape = hmr.executing && typeof hmr.executing.exit === 'function'
      ? fn => hmr.executing.exit(fn)
      : fn => fn();
    try {
      const result = await escape(() => hmr.runExclusive(() => hmr.reconcileProfile()));
      const needsRestart = Boolean(result?.restartReason) || pendingNeedsRestart(result?.pending, packageName);
      return { state: needsRestart ? 'restart-required' : 'reloaded', ...result };
    } catch (error) {
      return { state: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  }
}
