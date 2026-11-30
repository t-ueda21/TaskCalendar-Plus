import assert from 'node:assert/strict';

// Observe real WebView2 traffic through a second CDP client; application fetch,
// authentication and response handling remain the installed renderer's code.
export async function monitor(port) {
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json')).json();
  const page = targets.find(target => target.type === 'page' && new URL(target.url).pathname === '/assets/app.html');
  assert.ok(page);
  const origin = new URL(page.url).origin;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  const requests = new Map();
  const warnings = [];
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const pending = new Map();
  let sequence = 0;
  socket.onmessage = message => {
    const { id, method, params, error } = JSON.parse(message.data);
    if (id) {
      const reply = pending.get(id);
      if (reply) { pending.delete(id); reply(error); }
      return;
    }
    if (method === 'Runtime.consoleAPICalled' && ['warning','error'].includes(params.type)) {
      const parts = params.args.map(arg => String(arg.value ?? arg.description ?? ''));
      if (parts.some(part => part.includes('[Outlook status]'))) warnings.push(parts.join(' '));
    }
    if (!method?.startsWith('Network.')) return;
    if (method === 'Network.requestWillBeSent') {
      const url = new URL(params.request.url);
      if (url.origin === origin && url.pathname.startsWith('/api/')) {
        requests.set(params.requestId, { path: url.pathname, query: url.search, method: params.request.method, epochMs: params.wallTime * 1000, status: null, bytes: null, error: null });
      }
      return;
    }
    const row = requests.get(params.requestId);
    if (!row) return;
    if (method === 'Network.responseReceived') row.status = params.response.status;
    if (method === 'Network.loadingFinished') row.bytes = params.encodedDataLength;
    if (method === 'Network.loadingFailed') row.error = params.errorText || 'loading failed';
  };
  function enable(domain) {
    return new Promise((resolve,reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => reject(Error('CDP enable timed out: '+domain)), 10000);
      pending.set(id, error => { clearTimeout(timer); if (error) reject(Error(JSON.stringify(error))); else resolve(); });
      socket.send(JSON.stringify({ id, method: domain + '.enable' }));
    });
  }
  await Promise.all([enable('Network'),enable('Runtime')]);
  return { requests, warnings, close: () => socket.close() };
}
