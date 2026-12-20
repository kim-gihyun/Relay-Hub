import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import {
  AGENT_IDS,
  DATA_DIR,
  ROOT_DIR,
  clearCliCache,
  detectCli,
  getAgentRuntimeStatus,
  loadConfig,
} from './config.mjs';

const CLI_PACKAGES = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  gemini: '@google/gemini-cli',
};

const activeAuthProcesses = new Map(); // agentId -> { child, startedAt, authUrl }
let claudeAuthCache = { at: 0, result: null };

export function resolveDirectCliSpawn(command, args = []) {
  const isWin = os.platform() === 'win32';
  if (!isWin) return { exe: command, args };

  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const npmMods = path.join(appData, 'npm', 'node_modules');

  if (command === 'claude') {
    const nativeExe = path.join(npmMods, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (fs.existsSync(nativeExe)) return { exe: nativeExe, args };
  } else if (command === 'codex') {
    const jsEntry = path.join(npmMods, '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(jsEntry)) return { exe: process.execPath, args: [jsEntry, ...args] };
  } else if (command === 'gemini') {
    const jsEntry = path.join(npmMods, '@google', 'gemini-cli', 'bundle', 'gemini.js');
    if (fs.existsSync(jsEntry)) return { exe: process.execPath, args: [jsEntry, ...args] };
  }
  return { exe: 'cmd.exe', args: ['/d', '/s', '/c', command, ...args] };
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

export function openUrlInForeground(url) {
  if (!url || !/^https:\/\//i.test(url)) return { ok: false, error: 'Only https:// URLs are allowed' };
  try {
    if (os.platform() === 'win32') {
      const exe = findRelayLauncherExe();
      if (exe) {
        spawn(exe, ['--open-url', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        return { ok: true, method: 'win32-foreground' };
      }
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
      return { ok: true, method: 'rundll32' };
    } else if (os.platform() === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function focusBrowserForeground() {
  if (os.platform() !== 'win32') return;
  const exe = findRelayLauncherExe();
  if (exe) {
    try {
      spawn(exe, ['--focus-browser'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch {}
  }
}

function checkClaudeCliAuthReal(force = false) {
  const now = Date.now();
  if (!force && claudeAuthCache.result && now - claudeAuthCache.at < 3500) {
    return claudeAuthCache.result;
  }
  const cleanEnv = { ...process.env };
  delete cleanEnv.ANTHROPIC_API_KEY;
  const target = resolveDirectCliSpawn('claude', ['auth', 'status']);
  let res = { signedIn: false, source: null };
  try {
    const out = execFileSync(target.exe, target.args, {
      encoding: 'utf8',
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3500,
    });
    const parsed = JSON.parse(out.trim());
    if (parsed?.loggedIn) {
      res = {
        signedIn: true,
        source: parsed.subscriptionType ? `Claude ${parsed.subscriptionType}` : 'Claude subscription',
      };
    }
  } catch (err) {
    try {
      const parsed = JSON.parse(String(err.stdout || '').trim());
      if (parsed?.loggedIn) {
        res = {
          signedIn: true,
          source: parsed.subscriptionType ? `Claude ${parsed.subscriptionType}` : 'Claude subscription',
        };
      }
    } catch {
      res = { signedIn: false, source: null };
    }
  }
  claudeAuthCache = { at: now, result: res };
  return res;
}

function checkCliAuthHints(agentId, force = false) {
  const home = os.homedir();
  if (agentId === 'claude') {
    return checkClaudeCliAuthReal(force);
  }
  if (agentId === 'codex') {
    const p = path.join(home, '.codex', 'auth.json');
    if (fs.existsSync(p)) return { signedIn: true, source: 'Codex auth.json' };
    return { signedIn: false, source: null };
  }
  if (agentId === 'gemini') {
    const p1 = path.join(home, '.gemini', 'oauth_creds.json');
    const p2 = path.join(home, '.gemini', 'google_accounts.json');
    const hasGcpProject = Boolean(process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID);
    if ((fs.existsSync(p1) || fs.existsSync(p2)) && hasGcpProject) {
      return { signedIn: true, source: 'Gemini CLI (GCP)' };
    }
    return { signedIn: false, source: null };
  }
  return { signedIn: false, source: null };
}

function inspectMcpAppsStatus() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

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
      path: path.join(appData, 'Claude', 'claude_desktop_config.json'),
      dirCheck: path.join(appData, 'Claude'),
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
          registered = /\[mcp_servers\.relay-hub\]/.test(raw);
        } else {
          const parsed = JSON.parse(raw);
          registered = Boolean(parsed?.mcpServers?.['relay-hub']);
        }
      } catch {
        registered = false;
      }
    }
    return {
      id: t.id,
      label: t.label,
      detected,
      registered,
      path: t.path,
    };
  });
}

export function getOnboardingStatus() {
  clearCliCache();
  const cfg = loadConfig();
  const runtime = getAgentRuntimeStatus(cfg);
  const hasGcpProject = Boolean(process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID);
  const agents = AGENT_IDS.map((id) => {
    const rt = runtime[id];
    const auth = checkCliAuthHints(id);
    const ready = rt.hasApiKey || (rt.cliAvailable && auth.signedIn) || Boolean(rt.webBridgeConnected);
    return {
      id,
      label: rt.label,
      cliAvailable: rt.cliAvailable,
      cliPath: rt.cliPath,
      cliPackage: CLI_PACKAGES[id],
      cliSignedIn: auth.signedIn,
      webBridgeConnected: Boolean(rt.webBridgeConnected),
      hasGcpProject: id === 'gemini' ? hasGcpProject : false,
      authSource: auth.source,
      hasApiKey: rt.hasApiKey,
      resolvedMode: rt.resolvedMode,
      ready,
    };
  });
  const mcpApps = inspectMcpAppsStatus();
  const anyReady = agents.some((a) => a.ready);
  return {
    anyReady,
    agents,
    mcpApps,
  };
}

export function installAgentCli(agentId) {
  const pkg = CLI_PACKAGES[agentId];
  if (!pkg) throw new Error(`Unknown CLI agent: ${agentId}`);
  return new Promise((resolve, reject) => {
    const isWin = os.platform() === 'win32';
    const child = isWin
      ? spawn('cmd.exe', ['/d', '/s', '/c', 'npm', 'install', '-g', pkg], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn('npm', ['install', '-g', pkg], { stdio: ['ignore', 'pipe', 'pipe'] });

    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.stderr.on('data', (c) => (err += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      clearCliCache();
      if (code !== 0) {
        return reject(new Error(`npm install failed (exit ${code}): ${(err || out).slice(-320)}`));
      }
      const cli = detectCli(agentId);
      resolve({ ok: true, agentId, package: pkg, cliAvailable: cli.available, cliPath: cli.path });
    });
  });
}

function ensureGeminiGoogleOAuthSetting() {
  try {
    const dir = path.join(os.homedir(), '.gemini');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'settings.json');
    let parsed = {};
    if (fs.existsSync(file)) {
      try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        parsed = {};
      }
    }
    parsed.security = parsed.security || {};
    parsed.security.auth = parsed.security.auth || {};
    if (!parsed.security.auth.selectedType) {
      parsed.security.auth.selectedType = 'oauth-personal';
      fs.writeFileSync(file, JSON.stringify(parsed, null, 2), 'utf8');
    }
  } catch {
    // ignore
  }
}

export async function launchCliSignIn(agentId) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ANTHROPIC_API_KEY;
  delete cleanEnv.OPENAI_API_KEY;
  delete cleanEnv.GEMINI_API_KEY;
  delete cleanEnv.GOOGLE_API_KEY;
  claudeAuthCache = { at: 0, result: null };

  // Claude & Codex: launch native binary directly with BROWSER=none so we capture the exact OAuth URL
  // and pop the user's default browser ONCE, IMMEDIATELY, and IN FRONT OF EVERYTHING via Win32 foreground!
  if (agentId === 'claude' || agentId === 'codex') {
    const prev = activeAuthProcesses.get(agentId);
    if (prev?.child) {
      try {
        prev.child.kill();
      } catch {}
    }

    const cliArgs = agentId === 'claude' ? ['auth', 'login', '--claudeai'] : ['login'];
    const target = resolveDirectCliSpawn(agentId, cliArgs);
    const child = spawn(target.exe, target.args, {
      env: { ...cleanEnv, BROWSER: 'none' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const entry = { child, startedAt: Date.now(), authUrl: null, needsCode: agentId === 'claude' };
    activeAuthProcesses.set(agentId, entry);

    let resolveUrl;
    const urlPromise = new Promise((r) => {
      resolveUrl = r;
    });

    const inspectOut = (buf) => {
      const str = buf.toString('utf8');
      const m = str.match(/https:\/\/[^\s"'<>]+/i);
      if (m && !entry.authUrl) {
        entry.authUrl = m[0];
        openUrlInForeground(m[0]);
        resolveUrl(m[0]);
      }
    };
    child.stdout?.on('data', inspectOut);
    child.stderr?.on('data', inspectOut);

    const killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      activeAuthProcesses.delete(agentId);
    }, 300000);
    killTimer.unref?.();

    child.on('close', () => {
      clearTimeout(killTimer);
      resolveUrl(entry.authUrl);
      if (activeAuthProcesses.get(agentId) === entry) {
        activeAuthProcesses.delete(agentId);
      }
    });

    const authUrl = await Promise.race([
      urlPromise,
      new Promise((r) => setTimeout(() => r(entry.authUrl), 2800)),
    ]);

    return {
      launched: true,
      mode: 'browser-oauth',
      needsCodeOption: agentId === 'claude',
      authUrl: authUrl || null,
      provider: agentId === 'claude' ? 'Claude' : 'ChatGPT / OpenAI',
      command: `${agentId} ${cliArgs.join(' ')}`,
    };
  }

  // Gemini: remove any stale cached OAuth token first so Switch Account always triggers fresh Google login,
  // spawn gemini directly, auto-confirm `Y` immediately, and pull the browser IN FRONT OF EVERYTHING!
  if (agentId === 'gemini') {
    ensureGeminiGoogleOAuthSetting();
    const gDir = path.join(os.homedir(), '.gemini');
    for (const f of ['oauth_creds.json', 'google_accounts.json']) {
      try {
        const fp = path.join(gDir, f);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {}
    }

    const prev = activeAuthProcesses.get('gemini');
    if (prev?.child) {
      try {
        prev.child.kill();
      } catch {}
    }

    const target = resolveDirectCliSpawn('gemini', ['-p', 'ping', '--skip-trust']);
    const child = spawn(target.exe, target.args, {
      env: { ...cleanEnv, GEMINI_CLI_TRUST_WORKSPACE: 'true' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    activeAuthProcesses.set('gemini', { child, startedAt: Date.now(), authUrl: null });

    let confirmed = false;
    let focused = false;
    let capturedUrl = null;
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
      } catch {}
      // Pull browser to front right after Gemini opens Google Sign-In
      setTimeout(() => {
        if (!focused) {
          focused = true;
          focusBrowserForeground();
        }
        resolveReady(capturedUrl);
      }, 350);
    };

    const inspectChunk = (buf) => {
      const str = buf.toString('utf8');
      if (/Do you want to continue|\[Y\/n\]|Opening authentication page/i.test(str)) {
        confirmOnce();
      }
      const urlMatch = str.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
      if (urlMatch && !capturedUrl) {
        capturedUrl = urlMatch[0];
        focused = true;
        openUrlInForeground(capturedUrl);
        resolveReady(capturedUrl);
      }
    };

    child.stdout?.on('data', inspectChunk);
    child.stderr?.on('data', inspectChunk);

    const maxWait = setTimeout(() => {
      try {
        child.kill();
      } catch {}
    }, 180000);
    maxWait.unref?.();

    child.on('close', () => {
      clearTimeout(maxWait);
      resolveReady(capturedUrl);
      if (activeAuthProcesses.get('gemini')?.child === child) {
        activeAuthProcesses.delete('gemini');
      }
    });

    const authUrl = await Promise.race([
      readyPromise,
      new Promise((r) => setTimeout(() => r(capturedUrl), 6000)),
    ]);

    return {
      launched: true,
      mode: 'google-oauth',
      authUrl: authUrl || null,
      provider: 'Google',
      command: 'gemini (Google OAuth)',
    };
  }

  throw new Error(`Unknown agent: ${agentId}`);
}

export function updateAllClis() {
  const pkgs = Object.values(CLI_PACKAGES);
  return new Promise((resolve, reject) => {
    const isWin = os.platform() === 'win32';
    const child = isWin
      ? spawn('cmd.exe', ['/d', '/s', '/c', 'npm', 'install', '-g', ...pkgs.map((p) => `${p}@latest`)], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn('npm', ['install', '-g', ...pkgs.map((p) => `${p}@latest`)], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.stderr.on('data', (c) => (err += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      clearCliCache();
      if (code !== 0) {
        return reject(new Error(`CLI update failed (exit ${code}): ${(err || out).slice(-320)}`));
      }
      resolve({ ok: true, updated: pkgs });
    });
  });
}

export async function submitCliAuthCode(agentId, code) {
  const entry = activeAuthProcesses.get(agentId);
  if (!entry?.child?.stdin?.writable) {
    throw new Error('No active sign-in session. Click "Sign in with Claude" first.');
  }
  const cleanCode = String(code || '').trim();
  if (!cleanCode) throw new Error('Paste the code from your browser first.');

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      claudeAuthCache = { at: 0, result: null };
      const auth = checkCliAuthHints(agentId, true);
      resolve({ ok: auth.signedIn, signedIn: auth.signedIn, source: auth.source });
    };
    entry.child.once('close', finish);
    try {
      entry.child.stdin.write(`${cleanCode}\n`);
      entry.child.stdin.end();
    } catch {
      finish();
    }
    const timer = setTimeout(finish, 6000);
    timer.unref?.();
  });
}

export async function testAgentConnection(agentId) {
  const started = Date.now();
  const cfg = loadConfig();
  const agent = cfg.agents[agentId];
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);

  // If API key configured, verify directly with a lightweight models ping
  if (agent.apiKey) {
    try {
      let res;
      if (agentId === 'claude') {
        res = await fetch('https://api.anthropic.com/v1/models?limit=1', {
          headers: { 'x-api-key': agent.apiKey, 'anthropic-version': '2023-06-01' },
          signal: AbortSignal.timeout(5000),
        });
      } else if (agentId === 'codex') {
        res = await fetch('https://api.openai.com/v1/models', {
          headers: { authorization: `Bearer ${agent.apiKey}` },
          signal: AbortSignal.timeout(5000),
        });
      } else {
        res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1&key=${encodeURIComponent(agent.apiKey)}`,
          { signal: AbortSignal.timeout(5000) }
        );
      }
      const ms = Date.now() - started;
      if (!res.ok) {
        return { ok: false, mode: 'api', latencyMs: ms, message: `API rejected key (HTTP ${res.status})` };
      }
      return { ok: true, mode: 'api', latencyMs: ms, message: `API connected (${ms}ms)` };
    } catch (err) {
      return { ok: false, mode: 'api', latencyMs: Date.now() - started, message: err.message };
    }
  }

  // Otherwise test installed CLI
  clearCliCache();
  const cli = detectCli(agent.cliCommand);
  if (!cli.available) {
    return { ok: false, mode: 'none', latencyMs: Date.now() - started, message: 'CLI not installed and no API key set' };
  }
  try {
    const isWin = os.platform() === 'win32';
    const ver = execFileSync(
      isWin ? 'cmd.exe' : agent.cliCommand,
      isWin ? ['/d', '/s', '/c', agent.cliCommand, '--version'] : ['--version'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 6000 }
    ).trim();
    const auth = checkCliAuthHints(agentId);
    const ms = Date.now() - started;
    if (!auth.signedIn) {
      return {
        ok: true,
        needsLogin: true,
        mode: 'cli',
        latencyMs: ms,
        message: `CLI ${ver.split(/\r?\n/)[0]} installed — click Sign In to authenticate`,
      };
    }
    return {
      ok: true,
      mode: 'cli',
      latencyMs: ms,
      message: `CLI ready (${ver.split(/\r?\n/)[0]})`,
    };
  } catch (err) {
    return { ok: false, mode: 'cli', latencyMs: Date.now() - started, message: err.message };
  }
}

export function syncAllMcpApps() {
  const scriptPath = path.join(ROOT_DIR, 'scripts', 'register-mcp.mjs');
  if (!fs.existsSync(scriptPath)) {
    throw new Error('register-mcp.mjs not found in app directory');
  }
  const out = execFileSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    env: { ...process.env, RELAY_DATA_DIR: DATA_DIR },
    timeout: 15000,
  });
  let parsed = {};
  try {
    parsed = JSON.parse(out);
  } catch {
    parsed = { raw: out };
  }
  return { ok: true, ...parsed, mcpApps: inspectMcpAppsStatus() };
}
