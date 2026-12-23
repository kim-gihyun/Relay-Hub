// Relay Web Bridge - background service worker.
//
// This worker is the ONLY part of the extension that talks to the local Relay Hub
// server. Content scripts on chatgpt.com / claude.ai / gemini.google.com ask it via
// chrome.runtime.sendMessage; Relay refuses requests whose Origin is one of those
// sites, so a page script can never reach Relay directly.
//
// Message API (only from this extension's own popup / content scripts):
//   { type: 'relay:request', path, method, body } -> { ok, status, data, error }
//   { type: 'relay:status' }                       -> { state, port, data }
//     state: 'offline' | 'pairing' | 'connected'

const PORT_MIN = 4318;
const PORT_MAX = 4328; // the server tries 4318 and the next 10 ports
const PROBE_TIMEOUT_MS = 1500;
const REQUEST_TIMEOUT_MS = 12000;
const UPLOAD_TIMEOUT_MS = 25000;
const PAIRING_PATTERN = /^[a-f0-9]{48,128}$/;
const SETTINGS_DEFAULTS = { pairingCode: '', autoIndex: false, remoteJobs: false };

// Exact routes the worker will forward. Anything else is refused, so the worker can
// never be used as a general localhost proxy.
const ROUTES = [
  { method: 'GET', re: /^\/api\/bridge\/status$/ },
  { method: 'GET', re: /^\/api\/bridge\/handoff(?:\?[A-Za-z0-9_.~%=&+-]*)?$/ },
  { method: 'POST', re: /^\/api\/bridge\/heartbeat$/, needs: 'remoteJobs' },
  { method: 'POST', re: /^\/api\/bridge\/jobs\/next$/, needs: 'remoteJobs' },
  { method: 'POST', re: /^\/api\/bridge\/jobs\/[A-Za-z0-9_-]{1,64}\/complete$/ },
  { method: 'POST', re: /^\/api\/bridge\/index-session$/, needs: 'autoIndex', upload: true },
  { method: 'POST', re: /^\/api\/bridge\/ingest$/, upload: true },
];

let cachedPort = null;
let discovery = null;

async function getSettings() {
  try {
    const s = await chrome.storage.local.get(SETTINGS_DEFAULTS);
    return { ...SETTINGS_DEFAULTS, ...s };
  } catch {
    return { ...SETTINGS_DEFAULTS };
  }
}

function normalizeCode(code) {
  const c = String(code || '').trim().toLowerCase();
  return PAIRING_PATTERN.test(c) ? c : '';
}

async function rawFetch(port, path, { method = 'GET', body, code, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const headers = {};
  if (code) headers['x-relay-bridge-token'] = code;
  if (method === 'POST') headers['content-type'] = 'application/json';
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      body: method === 'POST' ? JSON.stringify(body && typeof body === 'object' ? body : {}) : undefined,
      signal: ctrl.signal,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { reachable: true, status: res.status, data };
  } catch {
    return { reachable: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

/** Classify a /api/bridge/status answer: 'connected' | 'pairing' | null (not Relay). */
function classifyStatus(r) {
  if (!r.reachable) return null;
  if (r.status === 200 && r.data && r.data.app === 'relay-hub') return 'connected';
  if (r.status === 401 && r.data && r.data.error === 'pairing_required') return 'pairing';
  return null;
}

/**
 * Find Relay Hub among the candidate ports. The pairing code is only ever sent to a port that
 * has already identified itself as Relay Hub, never sprayed at whatever else listens nearby.
 */
async function discover(code) {
  const ports = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) ports.push(p);
  const probes = await Promise.all(
    ports.map(async (port) => {
      const r = await rawFetch(port, '/api/bridge/status', { timeoutMs: PROBE_TIMEOUT_MS });
      return { port, r, state: classifyStatus(r) };
    })
  );
  let best = null;
  for (const probe of probes.filter((x) => x.state)) {
    let candidate = probe;
    if (code) {
      const r = await rawFetch(probe.port, '/api/bridge/status', { code, timeoutMs: PROBE_TIMEOUT_MS });
      candidate = { port: probe.port, r, state: classifyStatus(r) };
    }
    if (candidate.state === 'connected') {
      best = candidate;
      break;
    }
    if (candidate.state === 'pairing' && !best) best = candidate;
  }
  cachedPort = best ? best.port : null;
  return best;
}

function discoverOnce(code) {
  if (!discovery) {
    discovery = discover(code).finally(() => {
      discovery = null;
    });
  }
  return discovery;
}

async function getStatus() {
  const { pairingCode } = await getSettings();
  const code = normalizeCode(pairingCode);
  if (cachedPort) {
    const r = await rawFetch(cachedPort, '/api/bridge/status', { code, timeoutMs: PROBE_TIMEOUT_MS });
    const state = classifyStatus(r);
    if (state) return { state, port: cachedPort, data: state === 'connected' ? r.data : null, hasCode: Boolean(code) };
    cachedPort = null;
  }
  const found = await discoverOnce(code);
  if (!found) return { state: 'offline', port: null, data: null, hasCode: Boolean(code) };
  return {
    state: found.state,
    port: found.port,
    data: found.state === 'connected' ? found.r.data : null,
    hasCode: Boolean(code),
  };
}

async function relayRequest({ path, method, body }) {
  const m = String(method || 'GET').toUpperCase();
  const p = String(path || '');
  if (!p.startsWith('/api/bridge/')) return { ok: false, status: 0, error: 'bad_path' };
  const route = ROUTES.find((r) => r.method === m && r.re.test(p));
  if (!route) return { ok: false, status: 0, error: 'bad_path' };
  if (m === 'POST' && (body === null || typeof body !== 'object' || Array.isArray(body))) {
    return { ok: false, status: 0, error: 'bad_body' };
  }

  const settings = await getSettings();
  // Consent is enforced here too, not only in the content script.
  if (route.needs && settings[route.needs] !== true) return { ok: false, status: 0, error: 'disabled' };
  const code = normalizeCode(settings.pairingCode);
  if (!code) return { ok: false, status: 0, error: 'pairing_required' };

  const timeoutMs = route.upload ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!cachedPort) {
      const found = await discoverOnce(code);
      if (!found) return { ok: false, status: 0, error: 'offline' };
      if (found.state === 'pairing') return { ok: false, status: 401, error: 'pairing_required' };
    }
    const r = await rawFetch(cachedPort, p, { method: m, body, code, timeoutMs });
    if (!r.reachable) {
      // Server gone or restarted on another port: re-discover once.
      cachedPort = null;
      continue;
    }
    if (r.status === 401 && r.data && r.data.error === 'pairing_required') {
      return { ok: false, status: 401, data: r.data, error: 'pairing_required' };
    }
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      data: r.data,
      error: r.status >= 200 && r.status < 300 ? null : (r.data && r.data.error) || `http_${r.status}`,
    };
  }
  return { ok: false, status: 0, error: 'offline' };
}

function isTrustedSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const url = String(sender.url || '');
  if (url.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return true; // popup
  return /^https:\/\/(?:chatgpt\.com|claude\.ai|gemini\.google\.com)\//.test(url); // content script
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!isTrustedSender(sender) || !msg || typeof msg !== 'object') return false;
  let work = null;
  if (msg.type === 'relay:request') work = relayRequest(msg);
  else if (msg.type === 'relay:status') work = getStatus();
  if (!work) return false;
  work
    .then((result) => sendResponse(result))
    .catch(() => sendResponse({ ok: false, status: 0, error: 'internal_error' }));
  return true; // async response
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.pairingCode) cachedPort = null;
});
