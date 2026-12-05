import { UpdateScheduler } from './updater.js';
import { createHostSession } from './session.js';

export const name = 'dsh-plugin-automation';
export const inject = ['webServer', 'connection'];

function sameOrigin(request) {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try { const parsed = new URL(origin); return parsed.host.toLowerCase() === String(request.headers.host ?? '').toLowerCase() && ['http:', 'https:'].includes(parsed.protocol); }
  catch { return false; }
}
function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

export function apply(ctx, config = {}) {
  const server = ctx.webServer;
  const connection = ctx.connection;
  const logger = ctx.logger(name);
  const scheduler = new UpdateScheduler({
    intervalMs: Number.isSafeInteger(config.intervalMs) && config.intervalMs >= 60000 ? config.intervalMs : 21600000,
    transport: (path, options) => session.transport(path, options),
    logger,
    hmr: () => ctx.get?.('hmr') ?? null,
  });
  const session = createHostSession(connection, server.getOrigin(), { onStatus: status => scheduler.setSessionStatus(status) });
  const disposeStatus = server.register({ kind: 'exact', path: '/dsh-plugin-automation/status', handler: (request, response) => {
    if (!sameOrigin(request) || 'rejection' in connection.admit(request)) { json(response, 401, { error: 'authentication required' }); return; }
    if (request.method !== 'GET') { json(response, 405, { error: 'GET required' }); return; }
    json(response, 200, { schema: 'dsh-plugin-automation/v1', ...scheduler.snapshot() });
  }});
  const disposeRun = server.register({ kind: 'exact', path: '/dsh-plugin-automation/run', handler: async (request, response) => {
    if (!sameOrigin(request) || 'rejection' in connection.admit(request)) { json(response, 401, { error: 'authentication required' }); return; }
    if (request.method !== 'POST') { json(response, 405, { error: 'POST required' }); return; }
    if (scheduler.running) { json(response, 202, { schema: 'dsh-plugin-automation/v1', status: scheduler.snapshot() }); return; }
    await scheduler.start();
    json(response, 200, { schema: 'dsh-plugin-automation/v1', status: scheduler.snapshot() });
  }});
  const startupMs = Number.isSafeInteger(config.startupMs) && config.startupMs >= 0 ? config.startupMs : 30000;
  const startup = setTimeout(() => void scheduler.start(), startupMs);
  const interval = setInterval(() => void scheduler.start(), scheduler.intervalMs);
  startup.unref?.(); interval.unref?.();
  ctx.effect(() => () => { clearTimeout(startup); clearInterval(interval); disposeStatus(); disposeRun(); session.dispose(); }, 'dsh-plugin-automation timers and routes');
}
