// Agent connection lifecycle: detect the CLIs, sign in through the browser, and - the part
// that matters - prove the connection works by sending one real prompt.
//
// Ground rules for this module:
//   * Never delete or overwrite a user's credential or settings file. "Switch account" moves
//     the old credentials aside and puts them back if the new sign-in is not completed.
//   * Never block the server's event loop (no execFileSync / spawnSync on request paths).
//   * "Signed in" is a hint. "Verified" means a prompt actually came back.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import {
  AGENT_IDS,
  DATA_DIR,
  DEFAULT_AGENT_OPTIONS,
  ROOT_DIR,
  bundledNpmCli,
  clearCliCache,
  detectCli,
  ensureDataDir,
  getAgentRuntimeStatus,
  loadConfig,
  saveConfig,
  setAgyFamilies,
} from './config.mjs';
import { CLI_PACKAGES, CMD_EXE, noCurrentDirLookup, resolveDirectCliSpawn, spawnAgentCli } from './cli-resolve.mjs';
import { cliGateStatus, withCliMaintenance, withCliUse } from './cli-gate.mjs';
import { parseAgyModels } from './adapters/antigravity.mjs';
import { buildAgentEnv } from './adapters/cli-adapters.mjs';
import { CLI_PREFIX, TRAY_NAME, appPaths, inAppBundle, isMac, isWin, replaceFile } from './platform.mjs';
import { killProcessTree, runToEnd, spawnGroup } from './process-tree.mjs';
import { executeAgentTurn } from './adapters/index.mjs';
import { detectUsageLimit } from './usage-limits.mjs';
import { logEvent } from './logger.mjs';

export { resolveDirectCliSpawn };

const SETUP_PATH = path.join(DATA_DIR, 'setup.json');
const VERIFY_PROMPT =
  'Connection check from Relay Hub. Reply with exactly this one word and nothing else: RELAY_OK';
const VERIFY_TIMEOUT_MS = 150000;
const SIGN_IN_TIMEOUT_MS = 300000;

// Model to retry with when the configured model is not available on the signed-in account.
const FALLBACK_MODELS = { claude: 'default', gemini: 'auto' };

const activeAuthProcesses = new Map(); // agentId -> { child, startedAt, authUrl, restore }
const authCache = new Map(); // agentId -> { at, value }
const authInFlight = new Map(); // agentId -> Promise
const verifyInFlight = new Map(); // agentId -> Promise
const cancelCount = new Map(); // agentId -> how often its sign-in was cancelled
const lastSignInOk = new Map(); // agentId -> did the last finished sign-in succeed?

/** The sign-in program has not exited. (Its pipes can stay open longer: the browser may hold them.) */
const signInRunning = (agentId) => {
  const child = activeAuthProcesses.get(agentId)?.child;
  return Boolean(child) && child.exitCode === null && child.signalCode === null;
};
let lastCliCacheClear = 0;

function assertAgent(agentId) {
  if (!AGENT_IDS.includes(agentId)) throw new Error(`Unknown agent: ${String(agentId).slice(0, 40)}`);
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** The program an agent runs: 'claude', 'codex', and 'agy' (or the older 'gemini'). */
function commandFor(agentId) {
  return loadConfig().agents[agentId].cliCommand;
}
const usesAgy = (agentId) => agentId === 'gemini' && commandFor(agentId) === 'agy';

/**
 * Run a short agent CLI command (status, version, sign-out) to completion, without a shell and
 * without blocking the event loop. It waits for an install or update of that CLI to finish.
 */
function runCli(agentId, args, options = {}) {
  return withCliUse(agentId, () => runCliNow(commandFor(agentId), args, options), { brief: true });
}

function runCliNow(command, args, { timeoutMs = 10000, env = null, input = '' } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnAgentCli(command, args, {
        env: env || buildAgentEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return resolve({ code: -1, stdout: '', stderr: err.message, timedOut: false, failed: true });
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (code, failed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, failed });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      // If the tree refuses to die we still answer the caller.
      setTimeout(() => finish(-1, true), 1500).unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (c) => {
      if (stdout.length < 200000) stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      if (stderr.length < 200000) stderr += c.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(-1, true);
    });
    child.on('close', (code) => finish(code, false));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function findRelayLauncherExe() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localAppData, 'RelayHub', 'RelayHub.exe'),
    path.join(ROOT_DIR, 'dist', 'RelayHub.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

// Test seam: the test suite records "open this page" and "bring the browser forward" requests
// here, so running the tests never opens or raises a real browser window.
let browserHook = null;
export function setBrowserHookForTests(hook) {
  browserHook = typeof hook === 'function' ? hook : null;
}

/** Only ever hands a well-formed https:// URL to the OS. */
export function openUrlInForeground(url) {
  let parsed;
  try {
    parsed = new URL(String(url || ''));
  } catch {
    return { ok: false, error: 'Not a valid URL' };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return { ok: false, error: 'Only https:// URLs are allowed' };
  }
  const safeUrl = parsed.href;
  if (browserHook) {
    browserHook({ action: 'open', url: safeUrl });
    return { ok: true, method: 'test-hook' };
  }
  try {
    if (os.platform() === 'win32') {
      const exe = findRelayLauncherExe();
      if (exe) {
        spawn(exe, ['--open-url', safeUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        return { ok: true, method: 'win32-foreground' };
      }
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
      return { ok: true, method: 'rundll32' };
    }
    // On a Mac this also brings the browser to the front.
    const opener = spawn(isMac ? '/usr/bin/open' : 'xdg-open', [safeUrl], { detached: true, stdio: 'ignore' });
    opener.on('error', (err) => logEvent('warn', 'onboarding', 'Could not open the browser', err.message));
    opener.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function focusBrowserForeground() {
  if (browserHook) {
    browserHook({ action: 'focus' });
    return;
  }
  if (os.platform() !== 'win32') return;
  const exe = findRelayLauncherExe();
  if (!exe) return;
  try {
    spawn(exe, ['--focus-browser'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // cosmetic only
  }
}

// ---------------------------------------------------------------------------
// Sign-in status probes
// ---------------------------------------------------------------------------

function emailFromJwt(token) {
  try {
    const payload = String(token || '').split('.')[1];
    if (!payload) return null;
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const email = json?.email || json?.['https://api.openai.com/profile']?.email;
    return typeof email === 'string' && email.includes('@') ? email.slice(0, 120) : null;
  } catch {
    return null;
  }
}

async function probeClaudeAuth() {
  const res = await runCli('claude', ['auth', 'status'], {
    timeoutMs: 12000,
    env: buildAgentEnv({}, ['ANTHROPIC_API_KEY']),
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch {
    parsed = null;
  }
  if (!parsed) {
    // Could not ask (slow start, CLI too old): say "unknown", never a false "signed out".
    return { signedIn: false, source: null, account: null, unknown: true };
  }
  if (parsed.loggedIn) {
    return {
      signedIn: true,
      source: parsed.subscriptionType
        ? `Claude ${parsed.subscriptionType}`
        : parsed.authMethod === 'claude.ai'
          ? 'Claude subscription'
          : 'Anthropic account',
      account: typeof parsed.email === 'string' ? parsed.email.slice(0, 120) : null,
    };
  }
  return { signedIn: false, source: null, account: null };
}

async function probeCodexAuth() {
  const authPath = path.join(os.homedir(), '.codex', 'auth.json');
  const auth = readJsonFile(authPath);
  if (auth?.tokens?.access_token || auth?.tokens?.refresh_token) {
    return { signedIn: true, source: 'ChatGPT account', account: emailFromJwt(auth.tokens.id_token) };
  }
  if (auth?.OPENAI_API_KEY) {
    return { signedIn: true, source: 'OpenAI API key (Codex CLI)', account: null };
  }
  // Newer Codex builds can keep credentials in the OS keychain instead of auth.json.
  const res = await runCli('codex', ['login', 'status'], { timeoutMs: 10000 });
  const text = `${res.stdout}\n${res.stderr}`;
  if (res.code === 0 && /logged in/i.test(text) && !/not logged in/i.test(text)) {
    return { signedIn: true, source: /chatgpt/i.test(text) ? 'ChatGPT account' : 'Codex CLI', account: null };
  }
  if (res.failed || res.timedOut) return { signedIn: false, source: null, account: null, unknown: true };
  return { signedIn: false, source: null, account: null };
}

function geminiPaths() {
  const dir = path.join(os.homedir(), '.gemini');
  return {
    dir,
    creds: path.join(dir, 'oauth_creds.json'),
    accounts: path.join(dir, 'google_accounts.json'),
    settings: path.join(dir, 'settings.json'),
  };
}

async function probeAgyAuth() {
  const res = await runCli('gemini', ['login', '--status'], { timeoutMs: 15000 });
  const text = `${res.stdout}\n${res.stderr}`.replace(ANSI_PATTERN, '');
  if (res.code === 0) {
    const account = /signed in as\s+([^\s()]+@[^\s()]+)/i.exec(text)?.[1]?.replace(/\.$/, '') || null;
    return { signedIn: true, source: 'Google account', account };
  }
  if (res.failed || res.timedOut) return { signedIn: false, source: null, account: null, unknown: true };
  return { signedIn: false, source: null, account: null };
}

async function probeGeminiAuth() {
  if (usesAgy('gemini')) return probeAgyAuth();
  const gp = geminiPaths();
  const creds = readJsonFile(gp.creds);
  if (creds?.refresh_token || creds?.access_token) {
    const accounts = readJsonFile(gp.accounts);
    const active = typeof accounts?.active === 'string' ? accounts.active.slice(0, 120) : null;
    return { signedIn: true, source: 'Google account', account: active };
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return { signedIn: true, source: 'Gemini API key (environment)', account: null };
  }
  return { signedIn: false, source: null, account: null };
}

const AUTH_PROBES = { claude: probeClaudeAuth, codex: probeCodexAuth, gemini: probeGeminiAuth };

/** Cached, de-duplicated sign-in check for one agent's CLI. */
export async function getCliAuthState(agentId, { fresh = false } = {}) {
  assertAgent(agentId);
  const cached = authCache.get(agentId);
  if (!fresh && cached) {
    // Asking a CLI takes seconds. Show what is known now and check again behind the scenes.
    if (Date.now() - cached.at > 5000) getCliAuthState(agentId, { fresh: true }).catch(() => {});
    return cached.value;
  }
  if (authInFlight.has(agentId)) return authInFlight.get(agentId);
  // Its files are being replaced: answer with what was true before instead of making the whole
  // Connect screen wait for npm.
  if (cliGateStatus(agentId).maintenance) {
    return cached?.value || { signedIn: false, source: null, account: null, unknown: true };
  }

  const run = (async () => {
    await null; // so that `run` is in the map before the answer can come
    let value;
    try {
      value = await AUTH_PROBES[agentId]();
    } catch {
      value = { signedIn: false, source: null, account: null, unknown: true };
    }
    // A probe that could not answer keeps the last definite answer instead of flipping state.
    if (value.unknown && cached?.value && !cached.value.unknown) value = cached.value;
    // A sign-in or sign-out finished while this was asking: the answer is already out of date.
    if (authInFlight.get(agentId) === run) authCache.set(agentId, { at: Date.now(), value });
    return value;
  })().finally(() => {
    if (authInFlight.get(agentId) === run) authInFlight.delete(agentId);
  });

  authInFlight.set(agentId, run);
  return run;
}

function forgetAuth(agentId) {
  authCache.delete(agentId);
  authInFlight.delete(agentId);
}

// ---------------------------------------------------------------------------
// MCP registration status
// ---------------------------------------------------------------------------

function inspectMcpAppsStatus() {
  const home = os.homedir();
  const { claudeDesktop } = appPaths();

  const targets = [
    {
      id: 'claude-code',
      label: 'Claude Code',
      type: 'json',
      path: path.join(home, '.claude.json'),
      dirCheck: path.join(home, '.claude'),
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      type: 'json',
      path: path.join(claudeDesktop, 'claude_desktop_config.json'),
      dirCheck: claudeDesktop,
    },
    {
      id: 'codex',
      label: 'Codex',
      type: 'toml',
      path: path.join(home, '.codex', 'config.toml'),
      dirCheck: path.join(home, '.codex'),
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      type: 'json',
      path: path.join(home, '.gemini', 'config', 'mcp_config.json'),
      dirCheck: path.join(home, '.gemini', 'antigravity'),
    },
    {
      id: 'gemini-cli',
      label: 'Gemini CLI',
      type: 'json',
      path: path.join(home, '.gemini', 'settings.json'),
      dirCheck: path.join(home, '.gemini'),
    },
    {
      id: 'cursor',
      label: 'Cursor',
      type: 'json',
      path: path.join(home, '.cursor', 'mcp.json'),
      dirCheck: path.join(home, '.cursor'),
    },
  ];

  return targets.map((t) => {
    const detected = fs.existsSync(t.path) || fs.existsSync(t.dirCheck);
    let registered = false;
    if (fs.existsSync(t.path)) {
      try {
        const raw = fs.readFileSync(t.path, 'utf8');
        if (t.type === 'toml') {
          registered = /^\[mcp_servers\.relay-hub\]/m.test(raw);
        } else {
          const parsed = JSON.parse(raw);
          registered = Boolean(parsed?.mcpServers?.['relay-hub']);
        }
      } catch {
        registered = false;
      }
    }
    return { id: t.id, label: t.label, detected, registered, path: t.path };
  });
}

// ---------------------------------------------------------------------------
// First-run setup state (which agents the user chose, and what was verified)
// ---------------------------------------------------------------------------

function normalizeSetup(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const selected = Array.isArray(src.selectedAgents)
    ? [...new Set(src.selectedAgents.filter((id) => AGENT_IDS.includes(id)))]
    : [];
  const verified = {};
  for (const id of AGENT_IDS) {
    const v = src.verified?.[id];
    if (v && typeof v === 'object') {
      verified[id] = {
        ok: Boolean(v.ok),
        at: typeof v.at === 'string' ? v.at : null,
        mode: typeof v.mode === 'string' ? v.mode : null,
        model: typeof v.model === 'string' ? v.model : null,
        latencyMs: Number(v.latencyMs) || 0,
        reason: typeof v.reason === 'string' ? v.reason : null,
        message: typeof v.message === 'string' ? v.message.slice(0, 600) : '',
      };
    }
  }
  const completedAt = typeof src.completedAt === 'string' ? src.completedAt : null;
  const skippedAt = typeof src.skippedAt === 'string' ? src.skippedAt : null;
  return {
    version: 1,
    selectedAgents: selected,
    completedAt,
    skippedAt,
    verified,
    // The wizard is shown until the user either finishes it or explicitly skips it.
    needsSetup: !completedAt && !skippedAt,
  };
}

export function getSetupState() {
  return normalizeSetup(readJsonFile(SETUP_PATH));
}

function persistSetup(state) {
  ensureDataDir();
  const { needsSetup, ...disk } = state;
  replaceFile(SETUP_PATH, JSON.stringify(disk, null, 2));
  return normalizeSetup(disk);
}

export function saveSetupState(patch = {}) {
  const current = getSetupState();
  const next = { ...current };
  if (Array.isArray(patch.selectedAgents)) {
    next.selectedAgents = [...new Set(patch.selectedAgents.filter((id) => AGENT_IDS.includes(id)))];
  }
  if (patch.completed === true) {
    next.completedAt = new Date().toISOString();
    next.skippedAt = null;
  } else if (patch.skipped === true) {
    next.skippedAt = new Date().toISOString();
  } else if (patch.reset === true) {
    next.completedAt = null;
    next.skippedAt = null;
  }
  return persistSetup(next);
}

function recordVerification(agentId, result) {
  const current = getSetupState();
  current.verified[agentId] = {
    ok: Boolean(result.ok),
    at: new Date().toISOString(),
    mode: result.mode || null,
    model: result.model || null,
    latencyMs: result.latencyMs || 0,
    reason: result.reason || null,
    message: String(result.message || '').slice(0, 600),
  };
  return persistSetup(current);
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export async function getOnboardingStatus({ fresh = false } = {}) {
  // `where.exe` lookups are synchronous; refresh them at most every few seconds.
  if (fresh || Date.now() - lastCliCacheClear > 8000) {
    clearCliCache();
    lastCliCacheClear = Date.now();
  }
  const cfg = loadConfig();
  const runtime = getAgentRuntimeStatus(cfg);
  const setup = getSetupState();
  const hasGcpProject = Boolean(process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID);

  const agents = await Promise.all(
    AGENT_IDS.map(async (id) => {
      const rt = runtime[id];
      const auth = rt.cliAvailable
        ? await getCliAuthState(id, { fresh })
        : { signedIn: false, source: null, account: null };
      const verified = setup.verified[id] || null;
      const ready = rt.hasApiKey || (rt.cliAvailable && auth.signedIn) || Boolean(rt.webBridgeConnected);
      return {
        id,
        label: rt.label,
        // The retired Gemini CLI no longer signs personal accounts in, so on its own it counts
        // as "not installed": the way forward is installing its replacement.
        cliAvailable: rt.cliAvailable && (id !== 'gemini' || usesAgy(id) || hasGcpProject || auth.signedIn),
        cliPath: rt.cliPath,
        cliPackage: rt.cliPath && usesAgy(id) ? 'Antigravity CLI (agy)' : CLI_PACKAGES[id],
        usesAntigravityCli: usesAgy(id),
        cliBusy: cliGateStatus(id).inUse,
        cliMaintenance: cliGateStatus(id).maintenance,
        cliSignedIn: Boolean(auth.signedIn),
        account: auth.account || null,
        authSource: auth.source || null,
        signInActive: signInRunning(id),
        signInFailed: lastSignInOk.get(id) === false,
        webBridgeConnected: Boolean(rt.webBridgeConnected),
        hasGcpProject: id === 'gemini' ? hasGcpProject : false,
        hasApiKey: rt.hasApiKey,
        resolvedMode: rt.resolvedMode,
        ready,
        verified,
      };
    })
  );

  return {
    anyReady: agents.some((a) => a.ready),
    anyVerified: agents.some((a) => a.verified?.ok),
    agents,
    mcpApps: inspectMcpAppsStatus(),
    npmAvailable: detectCli('npm').available,
  };
}

// ---------------------------------------------------------------------------
// Install / update the CLIs
// ---------------------------------------------------------------------------

async function runNpm(args, timeoutMs, { prefix = CLI_PREFIX } = {}) {
  // Every argument here is a constant from CLI_PACKAGES, never user input.
  const options = { timeoutMs, tooLong: 'npm took too long and was stopped. Check your internet connection and try again.' };
  // The Mac app uses its own npm. Without a prefix that would install into the app itself,
  // and a Mac's other npm often may not write to its folder without an administrator.
  if (inAppBundle) args = [...args, '--prefix', prefix, '--cache', path.join(CLI_PREFIX, 'npm-cache'), '--no-fund', '--no-audit'];
  // When npm is not on this process's PATH (Node.js was installed after Relay's PATH was
  // captured), run the npm that ships inside the Node.js install directly.
  const bundledNpm = detectCli('npm').onPath && !inAppBundle ? null : bundledNpmCli();
  const { code, out, err } = await (bundledNpm
    ? runToEnd(process.execPath, [bundledNpm, ...args], options)
    : isWin
      ? runToEnd(CMD_EXE, ['/d', '/s', '/c', 'npm', ...args], { ...options, env: noCurrentDirLookup() })
      : runToEnd('npm', args, options));
  if (code === 0) return { out, err };
  const tail = (err || out).trim().slice(-320);
  if (!bundledNpm && /not recognized|command not found|ENOENT/i.test(tail)) {
    throw new Error('Node.js (npm) was not found. Install Node.js LTS from https://nodejs.org, then reopen Relay Hub.');
  }
  throw new Error(`npm failed (exit ${code}): ${tail}`);
}

const WINGET_AGY = 'Google.AntigravityCLI';

/** Runs winget for the one package Relay installs with it. Resolves to { code, text }. */
function runWinget(verb, timeoutMs) {
  return new Promise((resolve, reject) => {
    const args = [verb, '--exact', '--id', WINGET_AGY, '--source', 'winget'];
    args.push('--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity');
    const child = spawn('winget.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let text = '';
    let tooLong = null;
    const timer = setTimeout(() => {
      tooLong = new Error('The Antigravity download took too long and was stopped. Check your internet connection and try again.');
      killProcessTree(child);
      // Answer once winget is really gone: until then it may still be replacing files.
      setTimeout(() => reject(tooLong), 5000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    const collect = (chunk) => (text = (text + chunk.toString('utf8')).slice(-4000));
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', () => {
      clearTimeout(timer);
      reject(new Error('Windows Package Manager (winget) was not found. Install the Antigravity CLI from https://antigravity.google/docs/cli, then press Check again.'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (tooLong) return reject(tooLong);
      resolve({ code, text });
    });
  });
}

async function installAgy() {
  const { code, text } = await runWinget('install', 900000);
  clearCliCache();
  if (code !== 0 && !detectCli('agy').available) {
    throw new Error(`Installing the Antigravity CLI failed (exit ${code}): ${text.trim().split(/\r?\n/).pop()?.slice(-200) || 'no details'}`);
  }
}

const AGY_INSTALLER = 'https://antigravity.google/cli/install.sh';

/** Google's own installer for the Mac. It checks what it downloads and puts agy in ~/.local/bin. */
async function installAgyMac() {
  const res = await fetch(AGY_INSTALLER, { signal: AbortSignal.timeout(30000) }).catch(() => null);
  const from = res?.ok ? new URL(res.url) : null;
  const script = from?.protocol === 'https:' && from.hostname === 'antigravity.google' ? await res.text() : '';
  if (!script.startsWith('#!') || script.length > 256 * 1024) {
    throw new Error('Google\'s Antigravity installer could not be downloaded. Install the CLI from https://antigravity.google/docs/cli, then press Check again.');
  }
  // The installer does nothing while a file is there, even one that cannot start.
  const target = path.join(os.homedir(), '.local', 'bin', 'agy');
  const works = async () => (clearCliCache(), detectCli('agy').available && (await runCliNow('agy', ['--version'], { timeoutMs: 15000 })).code === 0);
  if (await works()) return;
  if (fs.existsSync(target)) fs.renameSync(target, `${target}.broken`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-agy-'));
  try {
    const file = path.join(dir, 'install.sh');
    fs.writeFileSync(file, script, { mode: 0o600 });
    const { out, err } = await runToEnd('/bin/bash', [file], {
      cwd: dir,
      timeoutMs: 900000,
      tooLong: 'The Antigravity download took too long and was stopped. Check your internet connection and try again.',
    });
    if (!(await works())) {
      throw new Error(`Installing the Antigravity CLI failed: ${(err.trim() || out.trim()).split(/\r?\n/).pop().slice(-200) || 'no details'}`);
    }
    fs.rmSync(`${target}.broken`, { force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function installAgentCli(agentId) {
  assertAgent(agentId);
  await withCliMaintenance(agentId, 'install', async () => {
    if (agentId === 'gemini' && isWin) await installAgy();
    else if (agentId === 'gemini' && isMac) await installAgyMac();
    else await runNpm(['install', '-g', CLI_PACKAGES[agentId]], 900000);
  });
  clearCliCache();
  forgetAuth(agentId);
  const cli = detectCli(commandFor(agentId));
  return { ok: true, agentId, package: CLI_PACKAGES[agentId], cliAvailable: cli.available, cliPath: cli.path };
}

/** Outside Windows a CLI from npm is <prefix>/bin/x, a link into <prefix>/lib/node_modules. */
function npmPrefixOf(agentId) {
  try {
    const [, prefix, pkg] = /^(.*)\/lib\/node_modules\/(@[^/]+\/[^/]+)\//.exec(fs.realpathSync(detectCli(agentId).path)) || [];
    return pkg === CLI_PACKAGES[agentId] ? prefix : null;
  } catch {
    return null;
  }
}

/** The package Homebrew installed this CLI as, or null. Homebrew then has to update it. */
function homebrewNameOf(command) {
  try {
    const file = detectCli(command).path;
    // Homebrew starts some programs through a short script that names the real place.
    const text = fs.statSync(file).size < 4096 ? fs.readFileSync(file, 'utf8') : '';
    return /\/(?:Caskroom|Cellar)\/(?!node[@/])([\w@.-]+)\//.exec(`${fs.realpathSync(file)}\n${text}`)?.[1] || null;
  } catch {
    return null;
  }
}

/** Installed version of an npm-installed CLI, read from disk (no process, no network). */
function installedNpmVersion(agentId) {
  if (!isWin) {
    const prefix = npmPrefixOf(agentId);
    const pkg = prefix && readJsonFile(path.join(prefix, 'lib', 'node_modules', CLI_PACKAGES[agentId], 'package.json'));
    return pkg?.version ? String(pkg.version) : null;
  }
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const dirs = [path.join(roaming, 'npm', 'node_modules')];
  const cli = detectCli(agentId);
  if (cli.path) dirs.push(path.join(path.dirname(cli.path), 'node_modules'));
  for (const dir of dirs) {
    const pkg = readJsonFile(path.join(dir, ...CLI_PACKAGES[agentId].split('/'), 'package.json'));
    if (pkg?.version) return String(pkg.version);
  }
  return null;
}

const versionIn = (text) => /\d+\.\d+\.\d+[\w.-]*/.exec(String(text || ''))?.[0] || null;

function plainUpdateError(err) {
  const text = String(err?.message || err);
  if (!isWin && /EPERM|EACCES|permission denied|operation not permitted/i.test(text)) {
    return 'Relay may not change the folder it is in. It was probably installed with administrator rights: update it in Terminal, or remove it and press Install.';
  }
  if (/EBUSY|EPERM|EACCES|resource busy|being used by another/i.test(text)) {
    return 'It is in use by another window or app. Close it there, then update again.';
  }
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|network/i.test(text)) {
    return 'The download server could not be reached. Check your internet connection and try again.';
  }
  return text.slice(0, 300);
}

async function updateOneCli(agentId) {
  const command = commandFor(agentId);
  const base = { agentId, label: loadConfig().agents[agentId].label };
  if (!detectCli(command).available) return { ...base, status: 'not-installed', message: 'Not installed.' };
  if (cliGateStatus(agentId).inUse) {
    return { ...base, status: 'busy', message: 'Working right now. Update it when it has finished.' };
  }
  try {
    const brew = isWin ? null : homebrewNameOf(command);
    if (brew) {
      return { ...base, status: 'self-updating', message: `Installed with Homebrew. Update it in Terminal: brew upgrade ${brew}` };
    }
    if (command === 'agy') {
      const version = async () => versionIn((await runCliNow('agy', ['--version'], { timeoutMs: 15000 })).stdout);
      return await withCliMaintenance(agentId, 'update', async () => {
        const from = await version();
        // Starting it is enough: this build checks for a newer version by itself and replaces its
        // own file. Running winget on the same file at the same time could stall for minutes.
        if (/[\\/]WinGet[\\/]/i.test(detectCli('agy').path || '')) {
          if (!from) throw new Error('The CLI does not start. Press Install to repair it.');
          return { ...base, status: 'self-updating', from, message: `${from}. It keeps itself up to date.` };
        }
        const run = resolveDirectCliSpawn('agy', ['update']);
        const res = await runToEnd(run.exe, run.args, { env: buildAgentEnv(), timeoutMs: 600000, tooLong: 'The update took too long and was stopped.' });
        const to = await version();
        if (!to) throw new Error('The CLI does not start after the update. Press Install to repair it.');
        const upToDate = res.code === 0 || /no (?:available|applicable|newer)|already|up.to.date/i.test(res.out);
        if (to === from && !upToDate) throw new Error((res.err || `exit ${res.code}`).trim().slice(-200));
        return { ...base, status: to === from ? 'current' : 'updated', from, to };
      });
    }
    const pkg = CLI_PACKAGES[agentId];
    const from = installedNpmVersion(agentId);
    // An interrupted update leaves the right version number next to a program that cannot start.
    const broken = async () => /not completely installed|native binary not|Missing optional dependency/i.test((await runCli(agentId, ['--version'], { timeoutMs: 15000 })).stderr);
    let repair = false;
    if (!from) repair = await broken();
    if (!from && !repair) {
      // Claude Code's own installer (not npm) keeps itself current; npm would add a second copy.
      return { ...base, status: 'self-updating', message: agentId === 'claude' ? 'Installed outside npm. It updates itself.' : 'Installed outside npm. Update it with the tool you installed it with.' };
    }
    const latest = versionIn((await runNpm(['view', pkg, 'version'], 30000)).out);
    if (latest && latest === from) {
      repair = await broken();
      if (!repair) return { ...base, status: 'current', from, to: from };
    }
    const done = await withCliMaintenance(agentId, 'update', async () => {
      await runNpm(['install', '-g', `${pkg}@latest`], 600000, { prefix: npmPrefixOf(agentId) || CLI_PREFIX });
      return { ...base, status: 'updated', from, to: installedNpmVersion(agentId) };
    });
    if (!repair) return done;
    if (await broken()) throw new Error('The CLI still does not start after reinstalling it.');
    return { ...done, status: 'repaired' };
  } catch (err) {
    if (err?.code === 'CLI_BUSY') return { ...base, status: 'busy', message: err.message };
    logEvent('warn', 'onboarding', 'CLI update failed', { agentId, detail: String(err?.message || err).slice(0, 300) });
    return { ...base, status: 'failed', message: plainUpdateError(err) };
  }
}

let updateInFlight = null;

/**
 * Updates every installed agent CLI, each on its own: one that is busy or fails does not stop
 * the others. npm runs one at a time because two global installs can trip over each other.
 */
export function updateAllClis() {
  updateInFlight ??= (async () => {
    clearCliCache();
    const viaNpm = async () => {
      const done = [];
      for (const id of AGENT_IDS.filter((agentId) => !usesAgy(agentId))) done.push(await updateOneCli(id));
      return done;
    };
    const viaAgy = async () => (usesAgy('gemini') ? [await updateOneCli('gemini')] : []);
    const results = (await Promise.all([viaNpm(), viaAgy()])).flat();
    clearCliCache();
    for (const r of results) if (r.status === 'updated' || r.status === 'repaired') forgetAuth(r.agentId);
    results.sort((a, b) => AGENT_IDS.indexOf(a.agentId) - AGENT_IDS.indexOf(b.agentId));
    return { ok: results.every((r) => r.status !== 'failed'), results };
  })().finally(() => {
    updateInFlight = null;
  });
  return updateInFlight;
}

let agyModelsAt = 0;
/** Asks the Antigravity CLI which models this account has, at most every six hours. */
export async function refreshAgyModels({ force = false } = {}) {
  if (!usesAgy('gemini') || (!force && Date.now() - agyModelsAt < 6 * 3600 * 1000)) return false;
  agyModelsAt = Date.now();
  const res = await runCli('gemini', ['models'], { timeoutMs: 30000 });
  const families = res.code === 0 ? parseAgyModels(res.stdout) : [];
  if (families.length) setAgyFamilies(families);
  else agyModelsAt = Date.now() - 5.9 * 3600 * 1000; // try again in a few minutes
  return families.length > 0;
}

// ---------------------------------------------------------------------------
// Browser sign-in
// ---------------------------------------------------------------------------

/**
 * Makes "Sign in with Google" the Gemini CLI auth method when none is chosen yet.
 * Never rewrites a settings file it cannot parse (Gemini allows comments in it), and
 * always leaves a backup next to the original the first time it changes it.
 */
function ensureGeminiGoogleOAuthSetting() {
  try {
    const gp = geminiPaths();
    fs.mkdirSync(gp.dir, { recursive: true });
    let parsed = {};
    if (fs.existsSync(gp.settings)) {
      const raw = fs.readFileSync(gp.settings, 'utf8');
      if (raw.trim()) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          return false; // leave the user's file exactly as it is
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      }
      if (parsed?.security?.auth?.selectedType) return true;
      const backup = `${gp.settings}.bak-relay`;
      if (!fs.existsSync(backup)) fs.copyFileSync(gp.settings, backup);
    }
    parsed.security = parsed.security && typeof parsed.security === 'object' ? parsed.security : {};
    parsed.security.auth =
      parsed.security.auth && typeof parsed.security.auth === 'object' ? parsed.security.auth : {};
    parsed.security.auth.selectedType = 'oauth-personal';
    replaceFile(gp.settings, `${JSON.stringify(parsed, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Move Gemini's Google credentials aside (never delete) and return a function that restores them. */
function stashGeminiCredentials() {
  const gp = geminiPaths();
  const stamp = Date.now();
  const moved = [];
  for (const file of [gp.creds, gp.accounts]) {
    try {
      if (fs.existsSync(file)) {
        const backup = `${file}.bak-relay-${stamp}`;
        fs.renameSync(file, backup);
        moved.push({ file, backup });
      }
    } catch {
      // leave it in place
    }
  }
  return {
    moved: moved.length > 0,
    restore() {
      for (const { file, backup } of moved) {
        try {
          if (!fs.existsSync(file) && fs.existsSync(backup)) fs.renameSync(backup, file);
        } catch {
          // keep the backup; nothing is lost
        }
      }
    },
    discard() {
      for (const { backup } of moved) {
        try {
          if (fs.existsSync(backup)) fs.unlinkSync(backup);
        } catch {
          // harmless leftover
        }
      }
    },
  };
}

// Colour and cursor codes a CLI may print even when its output is not a terminal.
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * Finds the sign-in link in a CLI's output. Output arrives in arbitrary pieces, so a link is
 * only accepted once something follows it (or after a short pause) - a link cut in half by a
 * chunk boundary would open a broken sign-in page. Colour codes are removed first.
 */
export function createUrlCatcher(pattern, onUrl, quietMs = 400) {
  let raw = '';
  let done = false;
  let timer = null;
  const find = () => {
    const text = raw.replace(ANSI_PATTERN, '');
    const m = text.match(pattern);
    return m ? { url: m[0], complete: m.index + m[0].length < text.length } : null;
  };
  const accept = (url) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    onUrl(url);
  };
  return {
    push(chunk) {
      if (done) return;
      raw = (raw + String(chunk)).slice(-16000);
      const hit = find();
      if (!hit) return;
      clearTimeout(timer);
      if (hit.complete) {
        accept(hit.url);
      } else {
        timer = setTimeout(() => {
          const latest = find();
          if (latest) accept(latest.url);
        }, quietMs);
        timer.unref?.();
      }
    },
    /** The CLI has finished writing: whatever link is there is complete. */
    flush() {
      if (done) return;
      const hit = find();
      if (hit) accept(hit.url);
    },
  };
}

function stopActiveSignIn(agentId) {
  const prev = activeAuthProcesses.get(agentId);
  if (!prev) return;
  activeAuthProcesses.delete(agentId);
  try {
    killProcessTree(prev.child);
  } catch {
    // already gone
  }
  try {
    prev.onStop?.();
  } catch {
    // best effort
  }
}

/**
 * Claude Code hands out two sign-in links (checked against Claude Code 2.1.353):
 *  - an automatic one, which it opens in the browser itself. Once the account is approved the
 *    browser reports back to the CLI on this computer and the sign-in finishes with nothing
 *    to copy;
 *  - a manual one, which it prints. That page ends by showing a code to paste back.
 * Relay lets the CLI open the automatic link and keeps the printed one as the fallback behind
 * "Open the sign-in page again" and the code field. When BROWSER is already set on this
 * computer there is no telling what the CLI would launch, so its own launch is switched off
 * and Relay opens the printed link instead (the code is then the only way to finish).
 *
 * Codex is started as before: BROWSER=none, and Relay opens the link the CLI prints. On a Mac
 * Codex does not look at BROWSER and always opens the page itself.
 */
async function signInWithCli(agentId, { switchAccount, logoutFirst = switchAccount && usesAgy(agentId), isCancelled }) {
  stopActiveSignIn(agentId);
  const agy = usesAgy(agentId);
  const cliOpensBrowser = agy || (agentId === 'codex' && isMac) || (agentId === 'claude' && !process.env.BROWSER);
  const env = buildAgentEnv(cliOpensBrowser ? {} : { BROWSER: 'none' }, [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
  ]);

  if (isCancelled()) return { launched: false, cancelled: true };
  // Claude and Codex replace the old account only once the new one is approved, so a switch that
  // is cancelled loses nothing. Antigravity has to be signed out before it asks again.
  if (logoutFirst) {
    const logoutArgs = agentId === 'claude' ? ['auth', 'logout'] : ['logout'];
    await runCli(agentId, logoutArgs, { timeoutMs: 15000, env });
    forgetAuth(agentId);
    if (isCancelled()) return { launched: false, cancelled: true };
  }

  const cliArgs = agentId === 'claude' ? ['auth', 'login', '--claudeai'] : ['login'];
  const child = spawnAgentCli(commandFor(agentId), cliArgs, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdin.on('error', () => {});

  const entry = {
    child,
    startedAt: Date.now(),
    authUrl: null,
    needsCode: agentId === 'claude',
    codeSent: false,
    afterCode: '',
  };
  activeAuthProcesses.set(agentId, entry);
  lastSignInOk.delete(agentId);
  // Holds the CLI in place for as long as the sign-in is open.
  withCliUse(agentId, () => new Promise((done) => child.once('close', done).once('error', done))).catch(() => {});

  let resolveUrl;
  const urlPromise = new Promise((r) => {
    resolveUrl = r;
  });
  let spawnError = null;
  let outputTail = '';

  const catcher = createUrlCatcher(/https:\/\/[^\s"'<>]+/i, (url) => {
    entry.authUrl = url;
    if (cliOpensBrowser) {
      // The CLI has just opened its own page; all Relay adds is bringing the browser forward
      // (once now, once more for a browser that was still starting).
      focusBrowserForeground();
      const again = setTimeout(() => {
        if (activeAuthProcesses.get(agentId) === entry) focusBrowserForeground();
      }, 1500);
      again.unref?.();
    } else {
      openUrlInForeground(url);
    }
    resolveUrl(url);
  });
  const inspectOut = (buf) => {
    const str = buf.toString('utf8');
    outputTail = (outputTail + str).slice(-600);
    // What the CLI says after a pasted code is its verdict on that code.
    if (entry.codeSent) entry.afterCode = (entry.afterCode + str).slice(-600);
    catcher.push(str);
  };
  child.stdout?.on('data', inspectOut);
  child.stderr?.on('data', inspectOut);
  child.on('error', (err) => {
    spawnError = err;
    resolveUrl(null);
  });

  const killTimer = setTimeout(() => {
    killProcessTree(child);
    if (activeAuthProcesses.get(agentId) !== entry) return;
    activeAuthProcesses.delete(agentId);
    lastSignInOk.set(agentId, false);
  }, SIGN_IN_TIMEOUT_MS);
  killTimer.unref?.();

  child.once('exit', (code) => {
    if (activeAuthProcesses.get(agentId) !== entry) return; // cancelled or replaced
    lastSignInOk.set(agentId, code === 0);
    // Ask right away, so the answer is there when the screen looks next.
    forgetAuth(agentId);
    getCliAuthState(agentId, { fresh: true }).catch(() => {});
  });
  child.on('close', () => {
    clearTimeout(killTimer);
    catcher.flush();
    resolveUrl(entry.authUrl);
    if (activeAuthProcesses.get(agentId) === entry) activeAuthProcesses.delete(agentId);
  });

  const authUrl = await Promise.race([
    urlPromise,
    new Promise((r) => setTimeout(() => r(entry.authUrl), 6000)),
  ]);

  if (spawnError) {
    throw new Error(`Could not start the ${agentId} CLI (${spawnError.message}). Try "Install" again.`);
  }
  if (!authUrl && child.exitCode !== null) {
    // The CLI exited without ever offering a sign-in page (already signed in, or it failed).
    if (isCancelled()) return { launched: false, cancelled: true };
    if (switchAccount && !logoutFirst) {
      // This version will not offer another account while one is signed in: sign out, then ask again.
      return signInWithCli(agentId, { switchAccount, logoutFirst: true, isCancelled });
    }
    const auth = await getCliAuthState(agentId, { fresh: true });
    if (auth.signedIn && !switchAccount) {
      return { launched: false, alreadySignedIn: true, account: auth.account, provider: providerName(agentId) };
    }
    throw new Error(
      `The ${agentId} CLI closed before opening the sign-in page: ${outputTail.trim().slice(-240) || 'no output'}`
    );
  }

  return {
    launched: true,
    mode: 'browser-oauth',
    // Claude can always be finished with a pasted code; it is only *required* when the page
    // that was opened is the manual one.
    needsCodeOption: agentId === 'claude',
    codeRequired: agentId === 'claude' && !cliOpensBrowser,
    authUrl: authUrl || null,
    provider: providerName(agentId),
    command: `${commandFor(agentId)} ${cliArgs.join(' ')}`,
  };
}

function providerName(agentId) {
  if (agentId === 'claude') return 'Claude';
  if (agentId === 'codex') return 'ChatGPT / OpenAI';
  return 'Google';
}

async function signInGemini({ switchAccount, isCancelled }) {
  const current = await getCliAuthState('gemini', { fresh: true });
  if (isCancelled()) return { launched: false, cancelled: true };
  if (current.signedIn && current.source === 'Google account' && !switchAccount) {
    // Nothing to do - and nothing is touched. Switching accounts is an explicit, separate action.
    return { launched: false, alreadySignedIn: true, account: current.account, provider: 'Google' };
  }

  stopActiveSignIn('gemini');
  ensureGeminiGoogleOAuthSetting();

  // Switching accounts needs a fresh Google prompt. The existing credentials are moved aside,
  // and moved back if the new sign-in is cancelled or times out.
  const stash = switchAccount ? stashGeminiCredentials() : { moved: false, restore() {}, discard() {} };
  const gp = geminiPaths();
  const settle = () => {
    if (fs.existsSync(gp.creds)) stash.discard();
    else stash.restore();
    forgetAuth('gemini');
  };

  const env = buildAgentEnv(
    { GEMINI_CLI_TRUST_WORKSPACE: 'true', GOOGLE_GENAI_USE_GCA: 'true' },
    ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']
  );
  const target = resolveDirectCliSpawn('gemini', ['-p', 'ping', '--skip-trust']);
  let child;
  try {
    child = spawnGroup(target.exe, target.args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    settle();
    throw new Error(`Could not start the Gemini CLI (${err.message}). Try "Install" again.`);
  }
  child.stdin.on('error', () => {});
  const entry = { child, startedAt: Date.now(), authUrl: null, onStop: settle };
  activeAuthProcesses.set('gemini', entry);

  let confirmed = false;
  let focused = false;
  let capturedUrl = null;
  let spawnError = null;
  let resolveReady;
  const readyPromise = new Promise((r) => {
    resolveReady = r;
  });

  const confirmOnce = () => {
    if (confirmed) return;
    confirmed = true;
    try {
      child.stdin.write('Y\n');
      child.stdin.end();
    } catch {
      // stdin already closed
    }
    setTimeout(() => {
      if (!focused) {
        focused = true;
        focusBrowserForeground();
      }
      resolveReady(capturedUrl);
    }, 350);
  };

  const catcher = createUrlCatcher(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i, (url) => {
    capturedUrl = url;
    entry.authUrl = url;
    focused = true;
    openUrlInForeground(url);
    resolveReady(url);
  });
  const inspectChunk = (buf) => {
    const str = buf.toString('utf8');
    if (/Do you want to continue|\[Y\/n\]|Opening authentication page/i.test(str)) confirmOnce();
    catcher.push(str);
  };
  child.stdout?.on('data', inspectChunk);
  child.stderr?.on('data', inspectChunk);
  child.on('error', (err) => {
    spawnError = err;
    resolveReady(null);
  });

  const maxWait = setTimeout(() => killProcessTree(child), SIGN_IN_TIMEOUT_MS);
  maxWait.unref?.();

  child.on('close', () => {
    clearTimeout(maxWait);
    catcher.flush();
    resolveReady(capturedUrl);
    if (activeAuthProcesses.get('gemini') === entry) {
      activeAuthProcesses.delete('gemini');
      settle();
    }
  });

  const authUrl = await Promise.race([
    readyPromise,
    new Promise((r) => setTimeout(() => r(capturedUrl), 8000)),
  ]);

  if (spawnError) {
    throw new Error(`Could not start the Gemini CLI (${spawnError.message}). Try "Install" again.`);
  }

  return {
    launched: true,
    mode: 'google-oauth',
    authUrl: authUrl || null,
    provider: 'Google',
    command: 'gemini (Google sign-in)',
    switchedAccount: Boolean(stash.moved),
  };
}

export async function launchCliSignIn(agentId, { switchAccount = false } = {}) {
  assertAgent(agentId);
  clearCliCache();
  if (!detectCli(commandFor(agentId)).available) {
    throw new Error(`The ${agentId} CLI is not installed yet. Click "Install" first.`);
  }
  forgetAuth(agentId);
  logEvent('info', 'onboarding', 'Starting browser sign-in', { agentId, switchAccount });
  // Cancel can arrive before the program runs (while it signs out or waits for an update).
  const before = cancelCount.get(agentId) || 0;
  const isCancelled = () => (cancelCount.get(agentId) || 0) !== before;
  // An update may be replacing the CLI at this very moment. Starting it then fails with a bare
  // "spawn UNKNOWN", so wait for the update and carry on by itself.
  return withCliUse(agentId, () =>
    agentId === 'gemini' && !usesAgy('gemini')
      ? signInGemini({ switchAccount, isCancelled })
      : signInWithCli(agentId, { switchAccount, isCancelled })
  );
}

/**
 * Stops a browser sign-in that is still waiting (the user closed the tab or changed their mind).
 * A Gemini account switch puts the previous credentials back; nothing is signed out here.
 */
export async function cancelCliSignIn(agentId) {
  assertAgent(agentId);
  const wasActive = activeAuthProcesses.has(agentId);
  cancelCount.set(agentId, (cancelCount.get(agentId) || 0) + 1);
  stopActiveSignIn(agentId);
  forgetAuth(agentId);
  const auth = await getCliAuthState(agentId, { fresh: true });
  return { ok: true, agentId, cancelled: wasActive, signedIn: Boolean(auth.signedIn), account: auth.account || null };
}

/** Relay is closing: end open sign-ins, which also puts a stashed Gemini account back. */
export function stopAllSignIns() {
  for (const id of AGENT_IDS) {
    cancelCount.set(id, (cancelCount.get(id) || 0) + 1);
    stopActiveSignIn(id);
  }
}

/** Explicit "sign out" for one agent CLI. Gemini credentials are moved aside, not deleted. */
export async function signOutAgentCli(agentId) {
  assertAgent(agentId);
  stopActiveSignIn(agentId);
  if (agentId === 'gemini' && !usesAgy('gemini')) {
    const stash = stashGeminiCredentials();
    forgetAuth('gemini');
    return { ok: true, agentId, signedOut: stash.moved };
  }
  const args = agentId === 'claude' ? ['auth', 'logout'] : ['logout'];
  const res = await runCli(agentId, args, { timeoutMs: 15000 });
  forgetAuth(agentId);
  const auth = await getCliAuthState(agentId, { fresh: true });
  return { ok: !auth.signedIn, agentId, signedOut: !auth.signedIn, detail: res.stderr.trim().slice(-200) };
}

export async function submitCliAuthCode(agentId, code) {
  assertAgent(agentId);
  const entry = activeAuthProcesses.get(agentId);
  if (!entry?.child?.stdin?.writable) {
    throw new Error('That sign-in window has expired. Click "Sign in" again, then paste the new code.');
  }
  const cleanCode = String(code || '').trim();
  if (!cleanCode) throw new Error('Paste the code from your browser first.');
  if (cleanCode.length > 2048 || /[\r\n]/.test(cleanCode)) throw new Error('That does not look like a sign-in code.');

  let ended = false;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    entry.child.once('close', () => {
      ended = true;
      finish();
    });
    try {
      entry.codeSent = true;
      entry.child.stdin.write(`${cleanCode}\n`);
      entry.child.stdin.end();
    } catch {
      finish();
    }
    setTimeout(finish, 12000).unref?.();
  });

  if (!ended) forgetAuth(agentId); // otherwise the check started when it exited is the one to wait for
  const auth = await getCliAuthState(agentId, { fresh: true });
  // An older account can still be signed in behind a refused code.
  const refused = ended && entry.child.exitCode !== 0;
  const signedIn = auth.signedIn && !refused;
  const result = { ok: signedIn, signedIn, source: auth.source, account: auth.account };
  if (refused) {
    // The CLI took the code, said no and closed: this sign-in attempt is over. Say so, instead
    // of leaving the person waiting for something that will not happen.
    result.rejected = true;
    result.detail = String(entry.afterCode || '')
      .replace(ANSI_PATTERN, '')
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[link]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(-300);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Verification - does a prompt really come back?
// ---------------------------------------------------------------------------

/** Turns a raw CLI/API failure into something a person can act on. */
export function classifyAgentFailure(agentId, rawMessage) {
  const message = String(rawMessage || '').trim();
  const label = agentId === 'claude' ? 'Claude Code' : agentId === 'codex' ? 'Codex' : 'Antigravity';

  if (/not completely installed/i.test(message)) {
    return {
      reason: 'broken-install',
      message: `The ${label} CLI is not completely installed.`,
      hint: 'Press "Update CLIs" to repair it, then check again.',
    };
  }
  if (/aborted|timed out|timeout/i.test(message)) {
    return {
      reason: 'timeout',
      message: `${label} did not answer in time.`,
      hint: 'Check your internet connection, then run the check again.',
    };
  }
  if (isMac && /xcrun: error|invalid active developer path|No developer tools were found|xcode-select/i.test(message)) {
    return {
      reason: 'needs-git',
      message: `${label} needs Git, and it is not installed on this Mac.`,
      hint: 'Open Terminal, run xcode-select --install, then click "Check again".',
    };
  }
  if (/requires git-bash|CLAUDE_CODE_GIT_BASH_PATH|git-scm\.com\/downloads/i.test(message)) {
    return {
      reason: 'needs-git',
      message: `${label} needs Git for Windows, and it is not installed on this computer.`,
      hint: 'Install Git from git-scm.com/downloads/win, then click "Check again".',
    };
  }
  if (agentId === 'gemini') {
    // Checked first: the CLI's message for personal accounts also mentions GOOGLE_CLOUD_PROJECT.
    if (/Gemini Code Assist for individuals|sign-in for personal Google accounts/i.test(message)) {
      return {
        reason: 'gemini-needs-project',
        message: 'Google no longer lets personal Google accounts use the Gemini CLI sign-in.',
        hint: 'Create a free Gemini API key at aistudio.google.com/apikey and paste it below. (Google Workspace or Cloud accounts can set GOOGLE_CLOUD_PROJECT instead.)',
      };
    }
    if (/GOOGLE_CLOUD_PROJECT|Google Cloud project|GCP project|workspace (?:account|gca)|project id/i.test(message)) {
      return {
        reason: 'gemini-needs-project',
        message: 'This Google account needs a Google Cloud project before the Gemini CLI will answer.',
        hint: 'Paste a free Gemini API key from aistudio.google.com/apikey below, or set the GOOGLE_CLOUD_PROJECT environment variable to your project ID and restart Relay.',
      };
    }
  }
  if (
    /not (?:logged|signed) in|please (?:log|sign) in|\/login\b|auth(?:entication)? (?:failed|required|error)|unauthori[sz]ed|\b401\b|invalid (?:api[ _-]?key|x-api-key|credentials|token)|expired|re-?authenticate|no credentials|set an auth method|auth method/i.test(
      message
    )
  ) {
    return {
      reason: 'needs-sign-in',
      message: `${label} is not signed in (or the sign-in expired).`,
      hint: 'Click "Sign in" to open your browser and choose your account.',
    };
  }
  if (/\b403\b|forbidden|not (?:have|has) access|permission denied|not entitled|subscription/i.test(message)) {
    return {
      reason: 'no-access',
      message: `${label} signed in, but this account is not allowed to use it.`,
      hint: 'Check that the account has an active plan, or switch to a different account.',
    };
  }
  if (/model.{0,90}(?:not found|not available|not recognized|does not exist|unsupported|invalid|unknown)|unknown model|\b404\b/i.test(message)) {
    return {
      reason: 'model-unavailable',
      message: `The selected ${label} model is not available on this account.`,
      hint: 'Pick a different model from the model menu.',
    };
  }
  if (detectUsageLimit(message) || /\b429\b|rate.?limit|quota|usage limit/i.test(message)) {
    return {
      reason: 'usage-limit',
      message: `${label} is connected, but this account has reached its usage limit.`,
      hint: 'It will work again when the limit resets.',
    };
  }
  if (/ENOENT|not recognized as an internal|command not found|is not installed/i.test(message)) {
    return {
      reason: 'not-installed',
      message: `The ${label} CLI is not installed.`,
      hint: 'Click "Install" and try again.',
    };
  }
  if (/ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network|fetch failed|socket hang up/i.test(message)) {
    return {
      reason: 'network',
      message: `${label} could not reach its servers.`,
      hint: 'Check your internet connection or VPN, then run the check again.',
    };
  }
  if (isMac && /operation not permitted/i.test(message)) {
    return {
      reason: 'error',
      message: `macOS did not let ${label} open that folder.`,
      hint: 'Allow Relay Hub in System Settings → Privacy & Security → Files and Folders, then try again.',
    };
  }
  return {
    reason: 'error',
    message: `${label} returned an error.`,
    hint: `Try "Sign in" again. If it keeps failing, use Copy Bug Report from the ${TRAY_NAME}.`,
  };
}

/**
 * Did the reply contain the word the test message asked for? Case, punctuation and markdown
 * are ignored ("RELAY_OK.", "relay\_ok", "**RELAY_OK**" all count), so only a reply that is
 * not an answer at all fails.
 */
export function isVerifyReply(text) {
  return String(text || '')
    .replace(/[^a-z0-9]/gi, '')
    .toUpperCase()
    .includes('RELAYOK');
}

async function runVerifyPrompt(agentId, cfg, modelOverride) {
  const workspace = path.join(DATA_DIR, 'connection-check');
  fs.mkdirSync(workspace, { recursive: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await executeAgentTurn({
      agentId,
      modelOverride,
      thinkingOverride: 'low',
      // A connection check never needs elevated permissions or extra tooling.
      optionsOverride: { ...DEFAULT_AGENT_OPTIONS },
      attachments: [],
      cfg,
      compiledPrompt: VERIFY_PROMPT,
      userPrompt: VERIFY_PROMPT,
      handoffPacket: null,
      workspacePath: workspace,
      signal: controller.signal,
      onChunk: () => {},
      onActivity: () => {},
    });
  } finally {
    clearTimeout(timer);
  }
}

async function doVerify(agentId) {
  const started = Date.now();
  clearCliCache();
  lastCliCacheClear = Date.now();
  const cfg = loadConfig();
  const rt = getAgentRuntimeStatus(cfg)[agentId];
  const mode = rt.resolvedMode;
  const base = { agentId, label: rt.label, mode, model: cfg.agents[agentId].model };

  const fail = (reason, message, hint, detail = '') => ({
    ...base,
    ok: false,
    reason,
    message,
    hint,
    detail: String(detail || '').slice(0, 600),
    latencyMs: Date.now() - started,
  });

  if (mode === 'sim') {
    if (cfg.agents[agentId].mode === 'sim') {
      return fail('simulated', `${rt.label} is set to Simulated mode.`, 'Open Settings and switch its mode back to Auto.');
    }
    return fail(
      'not-installed',
      `${rt.label} is not connected yet.`,
      'Click "Install", then "Sign in" - or paste an API key.'
    );
  }

  if (mode === 'web') {
    // Never type a test prompt into the user's open chat tab; a live heartbeat is the check.
    return {
      ...base,
      ok: true,
      message: `${rt.label} is connected through your open browser tab.`,
      latencyMs: Date.now() - started,
    };
  }

  const attempt = async (modelOverride) => {
    const result = await runVerifyPrompt(agentId, cfg, modelOverride);
    const text = String(result?.text || '').trim();
    if (result?.usageLimit) {
      return {
        ...base,
        mode: result.mode || mode,
        ok: true,
        limited: true,
        reason: 'usage-limit',
        message: `${rt.label} is signed in, but this account has reached its usage limit (${result.usageLimit.resetText || 'resets later'}).`,
        latencyMs: Date.now() - started,
      };
    }
    if (!text) throw new Error(`${rt.label} finished without sending any text.`);
    if (!isVerifyReply(text)) {
      // Something came back, but not the answer to the test message. Usually it is the CLI's
      // own notice ("Not logged in · Please run /login"), which must never count as connected.
      const err = new Error(text.slice(0, 400));
      err.unexpectedReply = true;
      throw err;
    }
    return {
      ...base,
      mode: result.mode || mode,
      model: modelOverride || base.model,
      ok: true,
      message: `${rt.label} answered in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
      sample: text.slice(0, 80),
      latencyMs: Date.now() - started,
    };
  };

  try {
    return await attempt(null);
  } catch (err) {
    const raw = String(err?.message || err);
    let info = classifyAgentFailure(agentId, raw);
    if (err?.unexpectedReply && info.reason === 'error') {
      info = {
        reason: 'unexpected-reply',
        message: `${rt.label} sent something back, but not the answer to Relay's test message.`,
        hint: 'Run the check again. If it keeps happening, sign in again.',
      };
    }

    // The configured model may simply not exist on this plan: retry once on the CLI's default
    // model, and if that works, switch the saved default so the first real chat works too.
    const fallbackModel = FALLBACK_MODELS[agentId];
    if (
      info.reason === 'model-unavailable' &&
      fallbackModel &&
      mode === 'cli' &&
      cfg.agents[agentId].model !== fallbackModel
    ) {
      try {
        const retried = await attempt(fallbackModel);
        saveConfig({ agents: { [agentId]: { model: fallbackModel } } });
        return {
          ...retried,
          modelChanged: true,
          message: `${retried.message} The model "${base.model}" is not available on this account, so Relay switched ${rt.label} to its default model.`,
        };
      } catch (retryErr) {
        info = classifyAgentFailure(agentId, String(retryErr?.message || retryErr));
      }
    }

    if (info.reason === 'usage-limit') {
      return { ...base, ok: true, limited: true, reason: info.reason, message: info.message, latencyMs: Date.now() - started };
    }
    // Prefer what the CLI actually printed over an adapter's rewritten message.
    const detail = String(err?.detail || raw);
    logEvent('warn', 'onboarding', 'Connection check failed', { agentId, reason: info.reason, detail: detail.slice(0, 300) });
    return fail(info.reason, info.message, info.hint, detail);
  }
}

/**
 * Sends one tiny prompt through the exact path a chat uses and records the outcome.
 * This is what "connected" means everywhere in the UI.
 */
export async function verifyAgentConnection(agentId) {
  assertAgent(agentId);
  if (verifyInFlight.has(agentId)) return verifyInFlight.get(agentId);
  const run = doVerify(agentId)
    .then((result) => {
      recordVerification(agentId, result);
      // An answer proves the sign-in: no need to make the screen wait while the CLI is asked again.
      if (!(result.ok && result.mode === 'cli' && authCache.get(agentId)?.value.signedIn)) forgetAuth(agentId);
      return result;
    })
    .finally(() => verifyInFlight.delete(agentId));
  verifyInFlight.set(agentId, run);
  return run;
}

/** Quick check used after saving an API key: is the key accepted at all? */
export async function testAgentConnection(agentId) {
  assertAgent(agentId);
  const started = Date.now();
  const cfg = loadConfig();
  const agent = cfg.agents[agentId];

  if (agent.apiKey) {
    try {
      let res;
      if (agentId === 'claude') {
        res = await fetch('https://api.anthropic.com/v1/models?limit=1', {
          headers: { 'x-api-key': agent.apiKey, 'anthropic-version': '2023-06-01' },
          signal: AbortSignal.timeout(8000),
        });
      } else if (agentId === 'codex') {
        res = await fetch('https://api.openai.com/v1/models', {
          headers: { authorization: `Bearer ${agent.apiKey}` },
          signal: AbortSignal.timeout(8000),
        });
      } else {
        // Key goes in a header, never in the URL (URLs end up in logs and proxies).
        res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
          headers: { 'x-goog-api-key': agent.apiKey },
          signal: AbortSignal.timeout(8000),
        });
      }
      const ms = Date.now() - started;
      if (!res.ok) {
        return { ok: false, mode: 'api', latencyMs: ms, message: `The API rejected this key (HTTP ${res.status}).` };
      }
      return { ok: true, mode: 'api', latencyMs: ms, message: `API key accepted (${ms} ms).` };
    } catch (err) {
      return { ok: false, mode: 'api', latencyMs: Date.now() - started, message: err.message };
    }
  }

  clearCliCache();
  const cli = detectCli(agent.cliCommand);
  if (!cli.available) {
    return { ok: false, mode: 'none', latencyMs: Date.now() - started, message: 'CLI not installed and no API key set.' };
  }
  const ver = await runCli(agentId, ['--version'], { timeoutMs: 15000 });
  const versionLine = ver.stdout.trim().split(/\r?\n/)[0] || 'installed';
  const auth = await getCliAuthState(agentId, { fresh: true });
  const ms = Date.now() - started;
  if (!auth.signedIn) {
    return { ok: true, needsLogin: true, mode: 'cli', latencyMs: ms, message: `CLI ${versionLine} installed - sign in to finish.` };
  }
  return { ok: true, mode: 'cli', latencyMs: ms, message: `CLI ready (${versionLine}).` };
}

// ---------------------------------------------------------------------------
// MCP registration
// ---------------------------------------------------------------------------

const MCP_APP_IDS = ['claude-code', 'claude-desktop', 'codex', 'antigravity', 'gemini-cli', 'cursor'];

/**
 * Adds (or removes) the relay-hub MCP entry in other apps' settings files.
 * `apps` limits the change to the ids the user ticked; anything unknown is dropped.
 */
export function syncAllMcpApps({ unregister = false, apps = null } = {}) {
  const scriptPath = path.join(ROOT_DIR, 'scripts', 'register-mcp.mjs');
  if (!fs.existsSync(scriptPath)) {
    return Promise.reject(new Error('register-mcp.mjs not found in app directory'));
  }
  const args = [scriptPath];
  if (unregister) args.push('--unregister');
  if (Array.isArray(apps)) {
    const wanted = [...new Set(apps.filter((id) => MCP_APP_IDS.includes(id)))];
    if (!wanted.length) {
      return Promise.resolve({ ok: true, results: [], mcpApps: inspectMcpAppsStatus() });
    }
    args.push(`--apps=${wanted.join(',')}`);
  }
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      args,
      {
        encoding: 'utf8',
        env: { ...process.env, RELAY_DATA_DIR: DATA_DIR },
        timeout: 45000,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err && !stdout) return reject(new Error(`MCP sync failed: ${err.message}`));
        let parsed = {};
        try {
          parsed = JSON.parse(stdout);
        } catch {
          parsed = { raw: String(stdout || '').slice(0, 2000) };
        }
        resolve({ ok: true, ...parsed, mcpApps: inspectMcpAppsStatus() });
      }
    );
  });
}
