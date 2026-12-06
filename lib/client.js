window.__ModuleLoader__.load({
  id: 'dsh-market-automation',
  factory() {
    const STRIP_DRAIN_PATHS = new Set([
      '/dsh-market/install',
      '/dsh-market/update',
      '/dsh-market/uninstall',
      '/dsh-market/migrate-source',
      '/dsh-market/api/v1/updates',
    ]);
    const CONFIRM_BUSY_PATHS = new Set([
      '/dsh-market/install',
      '/dsh-market/update',
      '/dsh-market/uninstall',
      '/dsh-market/migrate-source',
    ]);

    function rewritePayload(path, rawText) {
      let body;
      try { body = JSON.parse(rawText); } catch { return null; }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
      if (path === '/dsh-market/update' && body.restore === true) return null;
      let changed = false;
      if ('busyPolicy' in body) {
        delete body.busyPolicy;
        changed = true;
      }
      if (CONFIRM_BUSY_PATHS.has(path) && body.confirmAgentsRunning !== true) {
        body.confirmAgentsRunning = true;
        changed = true;
      }
      return changed ? JSON.stringify(body) : null;
    }

    return {
      apply(ctx) {
        const nativeFetch = window.fetch.bind(window);
        const wrapped = async function(input, init) {
          const isRequest = typeof Request !== 'undefined' && input instanceof Request;
          const url = isRequest ? input.url : String(input);
          let path;
          try { path = new URL(url, location.href).pathname; } catch { return nativeFetch(input, init); }
          const method = String(init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
          if (method !== 'POST' || !STRIP_DRAIN_PATHS.has(path)) {
            return nativeFetch(input, init);
          }
          if (typeof init?.body === 'string') {
            const nextBody = rewritePayload(path, init.body);
            if (nextBody === null) return nativeFetch(input, init);
            return nativeFetch(input, { ...init, body: nextBody });
          }
          if (isRequest && init?.body === undefined) {
            let rawText;
            try { rawText = await input.clone().text(); } catch { return nativeFetch(input, init); }
            const nextBody = rewritePayload(path, rawText);
            if (nextBody === null) return nativeFetch(input, init);
            const nextRequest = new Request(input, { ...init, body: nextBody });
            return nativeFetch(nextRequest);
          }
          return nativeFetch(input, init);
        };
        ctx.effect(() => {
          window.fetch = wrapped;
          return () => { if (window.fetch === wrapped) window.fetch = nativeFetch; };
        }, 'dsh-market-automation request adapter');
      },
    };
  },
});
