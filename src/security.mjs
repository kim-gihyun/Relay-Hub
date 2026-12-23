// Relay Hub local security model.
//
// The HTTP server only ever listens on loopback, but "loopback" is not a trust
// boundary on its own:
//   - any web page can make the browser send requests to 127.0.0.1 (CSRF, DNS rebinding)
//   - any other account on the same machine can connect to the port
// So every request has to pass three independent checks:
//   1. Host header allow-list  -> defeats DNS rebinding
//   2. Origin allow-list       -> defeats cross-site requests from browsers
//   3. A per-install secret    -> defeats other local users / stray local processes
//
// The secret lives in <data dir>/auth-token (inside the user's private profile).
// The desktop launcher reads it and opens the window with ?token=..., which the
// server exchanges for an HttpOnly, SameSite=Strict session cookie.
// The browser extension gets a *derived* bridge token that only unlocks /api/bridge/*.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './config.mjs';

export const AUTH_TOKEN_PATH = path.join(DATA_DIR, 'auth-token');
export const SESSION_COOKIE_NAME = 'relay_session';

const TOKEN_PATTERN = /^[a-f0-9]{48,128}$/;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

let cachedToken = null;

function writePrivateFileAtomic(filePath, contents) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, contents, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/** Returns the per-install API secret, creating it on first use. */
export function getAuthToken() {
  if (cachedToken) return cachedToken;

  const fromEnv = String(process.env.RELAY_AUTH_TOKEN || '').trim();
  if (TOKEN_PATTERN.test(fromEnv)) {
    cachedToken = fromEnv;
    return cachedToken;
  }

  ensureDataDir();
  try {
    const existing = fs.readFileSync(AUTH_TOKEN_PATH, 'utf8').trim();
    if (TOKEN_PATTERN.test(existing)) {
      cachedToken = existing;
      return cachedToken;
    }
  } catch {
    // not created yet
  }

  const fresh = crypto.randomBytes(32).toString('hex');
  try {
    writePrivateFileAtomic(AUTH_TOKEN_PATH, `${fresh}\n`);
  } catch {
    // If the data dir is read-only we still run with an in-memory secret.
  }
  cachedToken = fresh;
  return cachedToken;
}

/** Test hook: forget the cached secret so the next call re-reads the file. */
export function resetAuthTokenCache() {
  cachedToken = null;
}

function derive(label) {
  return crypto.createHmac('sha256', getAuthToken()).update(label).digest('hex');
}

/** Token handed to the browser extension. Only valid for /api/bridge/*. */
export function getBridgeToken() {
  return derive('relay-bridge-v1').slice(0, 48);
}

/** Opaque value stored in the UI session cookie (never the raw secret). */
export function getSessionCookieValue() {
  return derive('relay-ui-session-v1');
}

/**
 * Lets the launcher check that the program on Relay's port really is this install before it hands
 * over the access key: only a server that knows the key can answer the launcher's random question.
 * The port is part of the answer, so an answer fetched from a server on another port is useless.
 */
export function healthProof(challenge, port) {
  if (!/^[a-f0-9]{32,64}$/.test(String(challenge || ''))) return null;
  return derive(`relay-health-v1:${port}:${challenge}`);
}

export function safeEqual(a, b) {
  const left = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const right = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(left, right) && String(a ?? '').length === String(b ?? '').length;
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    out[name] = part.slice(idx + 1).trim();
  }
  return out;
}

function splitHostPort(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return null;
  const m = raw.match(/^(\[[0-9a-f:]+\]|[^:\/\s]+)(?::(\d{1,5}))?$/);
  if (!m) return null;
  return { hostname: m[1], port: m[2] ? Number(m[2]) : null };
}

/**
 * DNS-rebinding guard: a browser tricked into resolving attacker.example to
 * 127.0.0.1 still sends "Host: attacker.example", which is rejected here.
 */
export function isAllowedHost(hostHeader, listeningPort = null) {
  const parsed = splitHostPort(hostHeader);
  if (!parsed) return false;
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname)) return false;
  if (listeningPort && parsed.port !== null && parsed.port !== Number(listeningPort)) return false;
  return true;
}

/** True only for the Relay UI's own origin (exact scheme + loopback host + this port). */
export function isLocalUiOrigin(origin, listeningPort = null) {
  let parsed;
  try {
    parsed = new URL(String(origin || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return false;
  if (listeningPort) {
    const port = parsed.port ? Number(parsed.port) : 80;
    if (port !== Number(listeningPort)) return false;
  }
  return true;
}

/** Browser-extension origins (the Relay Web Bridge service worker / popup). */
export function isExtensionOrigin(origin) {
  return /^(?:chrome-extension|moz-extension|safari-web-extension):\/\/[a-z0-9-]{8,64}$/i.test(
    String(origin || '')
  );
}

function readBearer(req) {
  const auth = String(req.headers.authorization || '');
  const m = auth.match(/^Bearer\s+([A-Za-z0-9._~+/=-]{16,200})$/);
  return m ? m[1] : '';
}

/** Full API access: launcher / tests (bearer or x-relay-token) or the UI session cookie. */
export function isAuthorizedForApi(req) {
  const presented = readBearer(req) || String(req.headers['x-relay-token'] || '').trim();
  if (presented && safeEqual(presented, getAuthToken())) return true;
  const cookies = parseCookies(req.headers.cookie);
  const session = cookies[SESSION_COOKIE_NAME];
  if (session && safeEqual(session, getSessionCookieValue())) return true;
  return false;
}

/** Web Bridge access: the paired extension's bridge token, or anything with full API access. */
export function isAuthorizedForBridge(req) {
  const presented =
    String(req.headers['x-relay-bridge-token'] || '').trim() || readBearer(req);
  if (presented && safeEqual(presented, getBridgeToken())) return true;
  return isAuthorizedForApi(req);
}

export function buildSessionCookie() {
  // HttpOnly: page scripts can't read it. SameSite=Strict: never sent on cross-site requests.
  return `${SESSION_COOKIE_NAME}=${getSessionCookieValue()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`;
}

export function buildClearSessionCookie() {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

/** Headers applied to every response. */
export function applySecurityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('cross-origin-opener-policy', 'same-origin');
  res.setHeader('cross-origin-resource-policy', 'same-origin');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
}

/**
 * Content-Security-Policy for the UI documents. Scripts are same-origin only
 * (no inline, no eval), so a prompt-injected model reply rendered as markdown
 * cannot execute script even if an escaping bug slips through.
 */
export const UI_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Resolve `target` and confirm it stays inside `root` (no prefix tricks, no traversal). */
export function isPathInside(root, target) {
  const resolvedRoot = path.resolve(String(root || ''));
  const resolvedTarget = path.resolve(String(target || ''));
  if (!resolvedRoot) return false;
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** The path as the disk has it: links followed (/tmp is one on a Mac), stored upper and lower case. */
function canonicalPath(p) {
  const full = path.resolve(String(p || ''));
  try {
    return fs.realpathSync.native(full);
  } catch {
    return full;
  }
}

/** Case-insensitive on Windows. Elsewhere two spellings of one folder count as the same. */
export function samePath(a, b) {
  const left = path.resolve(String(a || ''));
  const right = path.resolve(String(b || ''));
  if (process.platform === 'win32') return left.toLowerCase() === right.toLowerCase();
  return left === right || canonicalPath(left) === canonicalPath(right);
}
