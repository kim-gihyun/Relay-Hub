import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { decryptSecret, encryptSecret } from './crypto-store.mjs';
import { isWebBridgeReadyForAgent } from './web-bridge.mjs';
import { getUsageLimits } from './usage-limits.mjs';
import { BUILTIN_AGY_FAMILIES } from './adapters/antigravity.mjs';
import { appPaths, extraCliDirs, inAppBundle, isMac, isUnsafeWorkspace, isWin } from './platform.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = process.env.RELAY_DATA_DIR
  ? path.resolve(process.env.RELAY_DATA_DIR)
  : path.join(ROOT_DIR, 'data');
export const DB_PATH = path.join(DATA_DIR, 'relay.db');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
export const EXTENSION_DIR = path.join(ROOT_DIR, 'extension');
export const DEFAULT_PORT = Number(process.env.RELAY_PORT || 4318);
// Relay is a single-user local app: it only ever binds to loopback. An environment variable
// can pick which loopback name, but can never expose the server to the network.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
export const DEFAULT_HOST = LOOPBACK_HOSTS.has(String(process.env.RELAY_HOST || '').trim())
  ? String(process.env.RELAY_HOST).trim()
  : '127.0.0.1';

export const AGENT_IDS = ['claude', 'codex', 'gemini'];

export const THINKING_LEVELS = [
  { id: 'minimal', label: 'Min' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Med' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'XHigh' },
  { id: 'max', label: 'Max' },
];

export const PERMISSION_MODES = [
  { id: 'default', label: 'Default', desc: 'Standard approvals' },
  { id: 'auto', label: 'Auto Edits', desc: 'Auto-approve file edits' },
  { id: 'plan', label: 'Plan', desc: 'Read-only planning' },
  { id: 'bypass', label: 'Bypass All', desc: 'Skip all permissions & prompts' },
];

export const DEFAULT_AGENT_OPTIONS = {
  permissionMode: 'default',
  ultraCode: false,
  worktree: false,
  subagents: false,
  reviewMode: false,
  chrome: false,
  sandbox: false,
  connectors: false,
};

export const MODEL_CATALOG = {
  claude: [
    // Current 5.x Generation (Claude Code CLI & App). Newest of each family first.
    // This list is fixed in Relay: a CLI update alone never adds an entry here, so new
    // releases have to be added by hand (the "CLI ... (Latest)" aliases below always follow
    // whatever the installed Claude Code calls its newest model).
    { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
    { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    { id: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
    { id: 'claude-fable-5', label: 'Claude Fable 5' },
    { id: 'claude-opus-5-5[1m]', label: 'Claude Opus 5.5 (1M)' },
    { id: 'claude-sonnet-5-5[1m]', label: 'Claude Sonnet 5.5 (1M)' },
    // Claude Code CLI Aliases
    { id: 'default', label: 'Claude Code Default' },
    { id: 'fable', label: 'CLI Fable (Latest)' },
    { id: 'opus', label: 'CLI Opus (Latest)' },
    { id: 'sonnet', label: 'CLI Sonnet (Latest)' },
    { id: 'haiku', label: 'CLI Haiku (Latest)' },
    { id: 'opusplan', label: 'CLI Opus Plan' },
    // Previous 4.x Generation
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { id: 'claude-opus-4-5', label: 'Claude Opus 4.5' },
    { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
  ],
  codex: [
    // Full Codex CLI / App GPT-6 & Reserve Lineup
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { id: 'gpt-reserve', label: 'GPT-Reserve' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
    { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
    // GPT-5.6 & Review Models
    { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
    { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
    { id: 'codex-auto-review', label: 'Codex Auto Review' },
    // Additional OpenAI API Reasoning Models
    { id: 'gpt-5.4', label: 'GPT-5.4' },
    { id: 'o3', label: 'o3' },
    { id: 'o4-mini', label: 'o4-mini' },
    { id: 'gpt-4.1', label: 'GPT-4.1' },
  ],
  gemini: [
    // Antigravity & Gemini 4 Frontier Lineup
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    { id: 'gemini-4-argon', label: 'Gemini 4 Argon' },
    { id: 'gemini-4-helium', label: 'Gemini 4 Helium' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
    { id: 'orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'orchestrator-carbon', label: 'Orchestrator (Carbon)' },
    // Gemini 3.x High-Speed Lineup
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
    { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash' },
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite' },
    { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro' },
    { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite' },
    { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash' },
    // Gemini 2.5 & CLI Auto
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    { id: 'auto', label: 'Gemini CLI Auto' },
  ],
};

function loadCachedCodexModels() {
  try {
    const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
    if (!fs.existsSync(cachePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.models) ? parsed.models : [];
    return list
      .map((item) => {
        const id = typeof item === 'string' ? item : item?.slug || item?.id || item?.model;
        if (!id || typeof id !== 'string') return null;
        const label = typeof item === 'object' && item?.display_name ? item.display_name : id;
        return { id, label };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// The model families of the installed Antigravity CLI. onboarding.mjs asks the CLI and fills
// this in; until then the list Relay ships with is used.
let agyFamilies = BUILTIN_AGY_FAMILIES;
export function getAgyFamilies() {
  return agyFamilies;
}
export function setAgyFamilies(families) {
  agyFamilies = Array.isArray(families) && families.length ? families : BUILTIN_AGY_FAMILIES;
}

const liveModelCache = {
  fetchedAt: 0,
  byAgent: { claude: [], codex: [], gemini: [] },
};

let liveModelsInFlight = null;

/** Asks the providers which models a saved API key can use. `force` never joins an older request. */
export function refreshLiveProviderModels(cfg = loadConfig(), force = false) {
  if (force) return fetchLiveProviderModels(cfg);
  if (Date.now() - liveModelCache.fetchedAt < 10 * 60 * 1000) return Promise.resolve(liveModelCache.byAgent);
  liveModelsInFlight ??= fetchLiveProviderModels(cfg).finally(() => {
    liveModelsInFlight = null;
  });
  return liveModelsInFlight;
}

async function fetchLiveProviderModels(cfg) {
  const now = Date.now();

  const next = { claude: [], codex: [], gemini: [] };

  const tasks = [];

  if (cfg.agents.claude?.apiKey) {
    tasks.push(
      fetch('https://api.anthropic.com/v1/models?limit=100', {
        headers: {
          'x-api-key': cfg.agents.claude.apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(2500),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (Array.isArray(j?.data)) {
            next.claude = j.data
              .filter((m) => m?.id)
              .map((m) => ({ id: m.id, label: m.display_name || m.id }));
          }
        })
        .catch(() => {})
    );
  }

  if (cfg.agents.codex?.apiKey) {
    tasks.push(
      fetch('https://api.openai.com/v1/models', {
        headers: { authorization: `Bearer ${cfg.agents.codex.apiKey}` },
        signal: AbortSignal.timeout(2500),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (Array.isArray(j?.data)) {
            next.codex = j.data
              .filter((m) => m?.id && /^(gpt-|o[134]|codex)/i.test(m.id) && !/realtime|audio|tts|transcribe|image|embedding/i.test(m.id))
              .sort((a, b) => (b.created || 0) - (a.created || 0))
              .slice(0, 40)
              .map((m) => ({ id: m.id, label: m.id }));
          }
        })
        .catch(() => {})
    );
  }

  if (cfg.agents.gemini?.apiKey) {
    tasks.push(
      fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
        headers: { 'x-goog-api-key': cfg.agents.gemini.apiKey },
        signal: AbortSignal.timeout(2500),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (Array.isArray(j?.models)) {
            next.gemini = j.models
              .filter(
                (m) =>
                  m?.name &&
                  Array.isArray(m.supportedGenerationMethods) &&
                  m.supportedGenerationMethods.includes('generateContent') &&
                  /gemini/i.test(m.name)
              )
              .map((m) => {
                const id = m.name.replace(/^models\//, '');
                return { id, label: m.displayName || id };
              });
          }
        })
        .catch(() => {})
    );
  }

  if (tasks.length) {
    await Promise.all(tasks);
  }
  liveModelCache.byAgent = next;
  liveModelCache.fetchedAt = now;
  return next;
}

let dataDirChecked = false;
export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  if (isWin || dataDirChecked) return;
  dataDirChecked = true;
  // Chats, settings and keys: nobody else on this computer may look inside.
  try {
    if (fs.statSync(DATA_DIR).mode & 0o077) fs.chmodSync(DATA_DIR, 0o700);
  } catch {
    // not ours to change
  }
}

export function resolveSensibleDefaultWorkspace(cwd = process.cwd()) {
  // Never default user threads to Relay Hub's own install folder!
  if (!isUnsafeWorkspace(cwd)) return cwd;
  // On a Mac a folder of its own (made when the server starts): macOS guards Documents.
  const own = appPaths().ownWorkspace;
  return isMac || fs.existsSync(own) ? own : os.homedir();
}

// Bump this when a built-in default model changes, and list the default it replaces in
// loadConfig() so installs that never picked a model follow the new default.
export const MODEL_CATALOG_VERSION = 4;

export const DEFAULT_CONFIG = {
  modelCatalogVersion: MODEL_CATALOG_VERSION,
  updateRepo: 'kim-gihyun/Relay-Hub',
  defaultWorkspace: resolveSensibleDefaultWorkspace(),
  redactSecrets: true,
  exportMarkdownHandoffs: true,
  autoHarvestIntervalSec: 30,
  useGitWorktreesOnCompare: true,
  autoSyncNativeMemory: false,
  // Include this workspace's own agent memory notes (CLAUDE.md, AGENTS.md, GEMINI.md) in handoffs.
  // Off by default: a handoff is sent to another vendor, so sharing extra notes is opt-in.
  shareNativeMemories: false,
  compareVerifyCommand: '',
  agents: {
    claude: {
      label: 'Claude Code',
      provider: 'anthropic',
      mode: 'auto',
      apiKey: '',
      model: 'claude-opus-5-6',
      thinking: 'high',
      options: { ...DEFAULT_AGENT_OPTIONS },
      cliCommand: 'claude',
      color: '#c86442',
    },
    codex: {
      label: 'Codex',
      provider: 'openai',
      mode: 'auto',
      apiKey: '',
      model: 'gpt-6.3-astra',
      thinking: 'high',
      options: { ...DEFAULT_AGENT_OPTIONS },
      cliCommand: 'codex',
      color: '#0e8a6b',
    },
    gemini: {
      label: 'Antigravity',
      provider: 'google',
      mode: 'auto',
      apiKey: '',
      model: 'gemini-4-neon',
      thinking: 'high',
      options: { ...DEFAULT_AGENT_OPTIONS },
      cliCommand: 'gemini',
      color: '#2f68d8',
    },
  },
};

export function loadConfig() {
  ensureDataDir();
  let saved = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {};
    } catch {
      // Keep the unreadable file instead of silently overwriting it on the next save.
      try {
        const keep = `${CONFIG_PATH}.corrupt`;
        if (!fs.existsSync(keep)) fs.copyFileSync(CONFIG_PATH, keep);
      } catch {
        // best effort
      }
      saved = {};
    }
  }
  const agents = {};
  // Models that used to be Relay's own default. A saved config older than the version that
  // replaced one of them moves to the current default; from then on the saved choice is the
  // user's own (going back to an older model in the menu sticks).
  const savedCatalogVersion = Number(saved.modelCatalogVersion) || 0;
  const legacyDefaults = { claude: new Set(), codex: new Set(), gemini: new Set() };
  if (savedCatalogVersion < 3) {
    for (const model of ['claude-sonnet-4-5', 'claude-opus-4-6']) legacyDefaults.claude.add(model);
    for (const model of ['gpt-4.1', 'gpt-5.4']) legacyDefaults.codex.add(model);
    for (const model of ['gemini-2.5-pro', 'gemini-3.1-pro-preview']) legacyDefaults.gemini.add(model);
  }
  if (savedCatalogVersion < 4) legacyDefaults.claude.add('claude-opus-5-5');
  for (const id of AGENT_IDS) {
    const savedAgent = saved.agents?.[id] ? { ...saved.agents[id] } : {};
    if (savedAgent.apiKey) {
      savedAgent.apiKey = decryptSecret(savedAgent.apiKey);
    }
    if (legacyDefaults[id].has(savedAgent.model)) {
      savedAgent.model = DEFAULT_CONFIG.agents[id].model;
    }
    agents[id] = {
      ...DEFAULT_CONFIG.agents[id],
      ...savedAgent,
      label: DEFAULT_CONFIG.agents[id].label,
      // The program Relay launches for an agent is fixed in code, never read from disk.
      cliCommand: agentCliCommand(id),
      options: { ...DEFAULT_AGENT_OPTIONS, ...(savedAgent.options || {}) },
    };
  }
  const merged = {
    ...DEFAULT_CONFIG,
    ...saved,
    modelCatalogVersion: MODEL_CATALOG_VERSION,
    // The update source is pinned in code (see updater.mjs).
    updateRepo: DEFAULT_CONFIG.updateRepo,
    agents,
  };
  if (!merged.defaultWorkspace || isUnsafeWorkspace(merged.defaultWorkspace)) {
    merged.defaultWorkspace = resolveSensibleDefaultWorkspace();
  }

  return merged;
}

export function saveConfig(partial) {
  ensureDataDir();
  const current = loadConfig();
  const agents = {};
  for (const id of AGENT_IDS) {
    const incoming = partial.agents?.[id] || {};
    agents[id] = {
      ...current.agents[id],
      ...incoming,
      options: {
        ...DEFAULT_AGENT_OPTIONS,
        ...(current.agents[id]?.options || {}),
        ...(incoming.options || {}),
      },
    };
  }
  const next = {
    ...current,
    ...partial,
    modelCatalogVersion: MODEL_CATALOG_VERSION,
    agents,
  };
  const diskCopy = structuredClone(next);
  for (const id of AGENT_IDS) {
    if (diskCopy.agents[id]?.apiKey) {
      diskCopy.agents[id].apiKey = encryptSecret(diskCopy.agents[id].apiKey);
    }
  }
  // Write to a temp file and rename so a crash mid-write can never leave a truncated config.
  const tmpPath = `${CONFIG_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(diskCopy, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, CONFIG_PATH);
  return next;
}

export function sanitizeConfigForClient(cfg) {
  const clone = structuredClone(cfg);
  for (const key of Object.keys(clone.agents)) {
    const rawKey = clone.agents[key].apiKey || '';
    clone.agents[key].hasApiKey = Boolean(rawKey);
    clone.agents[key].apiKeyMasked = rawKey
      ? `${rawKey.slice(0, 6)}...${rawKey.slice(-4)}`
      : '';
    delete clone.agents[key].apiKey;
  }
  return clone;
}

const cliCache = new Map();

export function clearCliCache() {
  cliCache.clear();
}

/** Finds a program on PATH the way Windows / a shell would, without starting `where.exe`. */
/** On a Mac the Antigravity editor can add an `agy` of its own that opens the editor. */
function isEditorLauncher(command, file) {
  if (command !== 'agy' || !isMac) return false;
  return [file, fs.realpathSync(file)].some((p) => /\.app\/Contents\/|\/\.antigravity\//.test(p));
}

function findOnPath(command) {
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter);
  const extensions = isWin ? ['.com', '.exe', '.bat', '.cmd'] : [''];
  for (const raw of dirs) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of extensions) {
      const full = path.join(dir, `${command}${ext}`);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && (isWin || st.mode & 0o111) && !isEditorLauncher(command, full)) return full;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/** Places a CLI is installed to that this process's PATH may not list yet. */
function knownInstallPaths(command) {
  if (!isWin) return extraCliDirs().map((dir) => path.join(dir, command));
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const found = ['.cmd', '.exe', '.ps1'].map((ext) => path.join(roaming, 'npm', `${command}${ext}`));
  if (command === 'claude') found.push(path.join(os.homedir(), '.local', 'bin', 'claude.exe'));
  if (command === 'agy') {
    found.push(path.join(local, 'agy', 'bin', 'agy.exe'));
    const winget = path.join(local, 'Microsoft', 'WinGet');
    found.push(path.join(winget, 'Links', 'agy.exe'));
    try {
      for (const name of fs.readdirSync(path.join(winget, 'Packages'))) {
        if (/^Google\.AntigravityCLI_/i.test(name)) found.push(path.join(winget, 'Packages', name, 'agy.exe'));
      }
    } catch {
      // winget has not installed anything
    }
  }
  return found;
}

export function detectCli(command) {
  if (!command) return { available: false, path: null };
  if (cliCache.has(command)) return cliCache.get(command);
  const plainName = /^[a-z0-9_-]+$/i.test(command);
  let foundPath = plainName ? findOnPath(command) : null;
  // `onPath` is false when the program exists but this process's PATH does not list it yet
  // (it was installed after Relay started, or right after Node.js was).
  const onPath = Boolean(foundPath);
  if (!foundPath && plainName) {
    const usable = (file) => fs.existsSync(file) && (isWin || Boolean(fs.statSync(file).mode & 0o111)) && !isEditorLauncher(command, file);
    foundPath = knownInstallPaths(command).find(usable) || null;
  }
  if (!foundPath && command === 'npm') {
    // npm is part of Node.js, so it is next to the node that is running Relay even when PATH
    // was captured before Node.js was installed (first launch straight from the installer).
    const bundled = bundledNpmCli();
    if (bundled) foundPath = bundled;
  }
  const result = { available: Boolean(foundPath), path: foundPath, onPath };
  cliCache.set(command, result);
  return result;
}

/** Antigravity's own CLI when it is installed, otherwise the older Gemini CLI. */
function agentCliCommand(agentId) {
  if (agentId === 'gemini' && detectCli('agy').available) return 'agy';
  return DEFAULT_CONFIG.agents[agentId].cliCommand;
}

/** npm's own entry script inside the Node.js install that is running Relay, or null. */
export function bundledNpmCli() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Windows layout
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), // macOS / Linux layout
    path.join(nodeDir, '..', 'Resources', 'npm', 'bin', 'npm-cli.js'), // inside Relay Hub.app
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return path.resolve(candidate);
    } catch {
      // keep looking
    }
  }
  return null;
}

export function getAgentRuntimeStatus(cfg = loadConfig(), liveByAgent = liveModelCache.byAgent) {
  const cachedCodex = loadCachedCodexModels();
  const activeLimits = getUsageLimits();
  const result = {};
  for (const [id, agent] of Object.entries(cfg.agents)) {
    const cli = detectCli(agent.cliCommand);
    const hasApiKey = Boolean(agent.apiKey);
    const webBridgeConnected = isWebBridgeReadyForAgent(id);
    let resolvedMode = agent.mode;
    if (resolvedMode === 'auto') {
      if (id === 'gemini' && agent.cliCommand !== 'agy') {
        // The old Gemini CLI: prefer API key or live gemini.google.com Web Bridge before CLI (Google deprecated individual gemini-cli OAuth without GCP project)
        if (hasApiKey) resolvedMode = 'api';
        else if (webBridgeConnected) resolvedMode = 'web';
        else if (cli.available) resolvedMode = 'cli';
        else resolvedMode = 'sim';
      } else {
        if (cli.available) resolvedMode = 'cli';
        else if (hasApiKey) resolvedMode = 'api';
        else if (webBridgeConnected) resolvedMode = 'web';
        else resolvedMode = 'sim';
      }
    }

    const seen = new Set();
    const availableModels = [];
    const pushUnique = (item) => {
      if (!item?.id || seen.has(item.id)) return;
      seen.add(item.id);
      availableModels.push({ id: item.id, label: item.label || item.id });
    };

    // Priority 1: Live local Codex cache (reflects exact account models)
    if (id === 'codex') {
      for (const m of cachedCodex) pushUnique(m);
    }
    // Priority 2: what the installed Antigravity CLI offers, or Relay's own list
    const agyModels = id === 'gemini' && resolvedMode === 'cli' && agent.cliCommand === 'agy';
    for (const m of agyModels ? getAgyFamilies() : MODEL_CATALOG[id] || []) pushUnique(m);
    if (agyModels) pushUnique({ id: 'auto', label: 'Antigravity default' });
    // Priority 3: Live API models discovered from user's API key
    for (const m of liveByAgent?.[id] || []) pushUnique(m);
    // Priority 4: Ensure currently configured custom model is always selectable
    if (agent.model && !seen.has(agent.model)) {
      availableModels.unshift({ id: agent.model, label: agent.model });
    }

    result[id] = {
      id,
      label: agent.label,
      provider: agent.provider,
      color: agent.color,
      model: agent.model,
      thinking: agent.thinking || 'high',
      options: { ...DEFAULT_AGENT_OPTIONS, ...(agent.options || {}) },
      availableModels,
      thinkingLevels: THINKING_LEVELS,
      permissionModes: PERMISSION_MODES,
      configuredMode: agent.mode,
      resolvedMode,
      live: resolvedMode !== 'sim',
      cliAvailable: cli.available,
      cliPath: cli.path,
      hasApiKey,
      webBridgeConnected,
      usageLimit: activeLimits[id] || null,
    };
  }
  return result;
}

export function getMcpInstallSnippets() {
  const mcpEntry = path.join(ROOT_DIR, 'src', 'mcp-server.mjs');
  const nodePath = process.execPath;
  const esc = (p) => p.replace(/\\/g, '\\\\');
  return {
    mcpScriptPath: mcpEntry,
    // The Mac app keeps a copy for Chrome outside itself.
    extensionPath: inAppBundle ? path.join(path.dirname(DATA_DIR), 'extension') : EXTENSION_DIR,
    dataDir: DATA_DIR,
    claudeCodeCommand: `claude mcp add -s user -e RELAY_DATA_DIR="${DATA_DIR}" relay-hub -- "${nodePath}" "${mcpEntry}"`,
    codexConfigToml: `[mcp_servers.relay-hub]\ncommand = "${esc(nodePath)}"\nargs = ["${esc(mcpEntry)}"]\n\n[mcp_servers.relay-hub.env]\nRELAY_DATA_DIR = "${esc(DATA_DIR)}"`,
    genericMcpJson: JSON.stringify(
      {
        mcpServers: {
          'relay-hub': {
            command: nodePath,
            args: [mcpEntry],
            env: {
              RELAY_DATA_DIR: DATA_DIR,
            },
          },
        },
      },
      null,
      2
    ),
  };
}
