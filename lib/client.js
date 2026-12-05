window.__ModuleLoader__.load({
  id: 'dsh-plugin-automation',
  factory() {
    return {
      apply(ctx) {
        const nativeFetch = window.fetch.bind(window);
        const confirmed = new Set();
        const wrapped = async function(input, init) {
          const url = input instanceof Request ? input.url : String(input);
          const path = new URL(url, location.href).pathname;
          const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
          if (method !== 'POST' || !['/dsh-market/install', '/dsh-market/uninstall'].includes(path) || typeof init?.body !== 'string')
            return nativeFetch(input, init);
          let body;
          try { body = JSON.parse(init.body); } catch { return nativeFetch(input, init); }
          if (body === null || typeof body !== 'object' || Array.isArray(body)) return nativeFetch(input, init);
          delete body.busyPolicy;
          if (path === '/dsh-market/uninstall' && confirmed.has(body.name)) {
            body.confirmAgentsRunning = true;
            confirmed.delete(body.name);
          }
          const response = await nativeFetch(input, { ...init, body: JSON.stringify(body) });
          if (path === '/dsh-market/uninstall' && response.status === 409) {
            const copy = response.clone();
            try {
              const result = await copy.json();
              if (result.agentsBusy === true && !body.confirmAgentsRunning) confirmed.add(body.name);
            } catch { /* Preserve the original response. */ }
          }
          return response;
        };
        ctx.effect(() => {
          window.fetch = wrapped;
          return () => { if (window.fetch === wrapped) window.fetch = nativeFetch; confirmed.clear(); };
        }, 'dsh-plugin-automation request adapter');
      },
    };
  },
});
