import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual } from 'node:crypto';

function request(origin, path, { cookie, headers = {}, timeoutMs = 30000, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, origin);
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, {
      ...options,
      headers: { origin, ...headers, ...(cookie ? { cookie } : {}) },
      timeout: timeoutMs,
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        const result = { status: res.statusCode ?? 0, headers: res.headers, body };
        if (options.parseJson === false) resolve(result);
        else {
          try { resolve({ ...result, json: JSON.parse(body) }); }
          catch { resolve({ ...result, json: null }); }
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('dshmarket HTTP request timed out after ' + Math.round(timeoutMs / 1000) + ' seconds')));
    req.on('error', reject);
    req.end(options.body);
  });
}

function secureEqual(a, b) {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createHostSession(connection, origin, { onStatus = () => {} } = {}) {
  let cookie = null;
  let authenticating = null;
  let disposed = false;
  let retry = null;
  let retryDelay = 5000;
  const scheduleRetry = () => {
    if (disposed || cookie || retry || !connection) return;
    retry = setTimeout(() => { retry = null; void authenticate().catch(() => {}); }, retryDelay);
    retry.unref?.();
  };
  async function authenticate() {
    if (authenticating) return authenticating;
    if (!connection) throw new Error('DSH browser-session service is not available yet');
    authenticating = (async () => {
      const response = await request(connection.authenticatedUrl(origin), '', { parseJson: false });
      const values = response.headers['set-cookie'] ?? [];
      const value = values.find(item => item.startsWith('dsh-auth-'))?.split(';', 1)[0];
      if (response.status !== 303 || !value) throw new Error('Host browser-session exchange failed');
      cookie = value;
      retryDelay = 5000;
      onStatus({ authenticated: true, nextRetryAt: null });
      return cookie;
    })().catch(error => {
      cookie = null;
      retryDelay = Math.min(retryDelay * 2, 60000);
      onStatus({ authenticated: false, nextRetryAt: new Date(Date.now() + retryDelay).toISOString(), error: error instanceof Error ? error.message : String(error) });
      scheduleRetry();
      throw error;
    }).finally(() => { authenticating = null; });
    return authenticating;
  }
  function authorized(incoming) {
    if (!cookie) return false;
    const [name, value] = cookie.split('=', 2);
    const cookies = incoming.headers.cookie?.split(';').map(item => item.trim()) ?? [];
    return cookies.some(item => { const [key, val] = item.split('=', 2); return key === name && secureEqual(val ?? '', value); });
  }
  async function transport(path, options = {}) {
    let response = await request(origin, path, { ...options, cookie: cookie ?? await authenticate() });
    if (response.status === 401) {
      cookie = null;
      response = await request(origin, path, { ...options, cookie: await authenticate() });
    }
    return { status: response.status, ok: response.status >= 200 && response.status < 300, async json() { return response.json; } };
  }
  return { transport, authorized, dispose() { disposed = true; cookie = null; if (retry) clearTimeout(retry); } };
}
