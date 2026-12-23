import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream';
import {
  AGENT_IDS,
  DATA_DIR,
  DB_PATH,
  DEFAULT_HOST,
  DEFAULT_PORT,
  PUBLIC_DIR,
  ROOT_DIR,
  clearCliCache,
  ensureDataDir,
  getAgentRuntimeStatus,
  getMcpInstallSnippets,
  loadConfig,
  refreshLiveProviderModels,
  sanitizeConfigForClient,
  saveConfig,
} from './config.mjs';
import { isDefaultDb, openDb } from './db.mjs';
import {
  compileHandoffPacket,
  exportWorkspaceContextFiles,
  formatHandoffPrompt,
  primeWorkspaceSnapshot,
} from './handoff.mjs';
import { WEB_CHATS, buildChatBrief, platformLabel, saveChatReply, saveSentToChat } from './web-chats.mjs';
import { chooseSmartAgent, executeAgentTurn } from './adapters/index.mjs';
import { waitForClosingClis } from './adapters/cli-adapters.mjs';
import { OPEN_FROM, addShellPath, appPaths, expandHome, inAppBundle, isMainModule } from './platform.mjs';
import {
  getWorkspaceDiff,
  inspectWorkspaceAsync,
  readWorkspaceFile,
  revertWorkspaceFile,
} from './workspace.mjs';
import {
  detectCrossChatHandoffIntent,
  extractExternalSessionContext,
  findAllMatchingExternalSessions,
  readNativeAgentMemories,
  searchExternalSessions,
} from './harvester.mjs';
import { createSessionWatcher } from './watcher.mjs';
import { clipMiddle } from './text-budget.mjs';
import { RunBusyError, createRunRegistry } from './runs.mjs';
import {
  applyPatchToWorkspace,
  captureWorktreeChanges,
  createAgentWorktree,
  removeAgentWorktree,
  verifyWorktree,
} from './worktree.mjs';
import { syncMemoriesToNativeAgents } from './memory-sync.mjs';
import {
  claimNextWebJob,
  completeWebJob,
  enqueueWebJob,
  getLiveWebTabs,
  isWebBridgeReadyForAgent,
  recordWebTabHeartbeat,
  saveWebExternalSession,
} from './web-bridge.mjs';
import {
  clearUsageLimit,
  detectUsageLimit,
  getUsageLimits,
  recordUsageLimit,
} from './usage-limits.mjs';
import { scrubSecrets } from './scrubber.mjs';
import {
  cancelCliSignIn,
  getOnboardingStatus,
  getSetupState,
  installAgentCli,
  launchCliSignIn,
  openUrlInForeground,
  saveSetupState,
  signOutAgentCli,
  stopAllSignIns,
  submitCliAuthCode,
  syncAllMcpApps,
  testAgentConnection,
  refreshAgyModels,
  updateAllClis,
  verifyAgentConnection,
} from './onboarding.mjs';
import {
  UI_CONTENT_SECURITY_POLICY,
  applySecurityHeaders,
  buildSessionCookie,
  getAuthToken,
  getBridgeToken,
  healthProof,
  isAllowedHost,
  isAuthorizedForApi,
  isAuthorizedForBridge,
  isExtensionOrigin,
  isLocalUiOrigin,
  isPathInside,
  safeEqual,
  samePath,
} from './security.mjs';
import {
  loadAttachmentPayload,
  resolveUploadFilePath,
  saveUploadedAttachment,
} from './uploads.mjs';
import {
  deleteCustomPlaybook,
  listPlaybooks,
  saveCustomPlaybook,
} from './playbooks.mjs';
import { logEvent, readRecentLogs } from './logger.mjs';
import {
  SPLIT_MAX_TASKS,
  assignSplitTasks,
  detectSplit,
  formatSplitText,
  parseSplitText,
} from '../public/split.js';
import { checkForUpdate, downloadAndRunUpdate, getAppVersion } from './updater.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const VALID_AGENTS_PATTERN = AGENT_IDS.join('|');

// Web chat platforms the browser extension may report. Anything else is rejected so a
// client-supplied platform name can never reach a file path or a stored label.
const WEB_BRIDGE_PLATFORMS = new Set(['chatgpt', 'claude', 'gemini']);

const MAX_JSON_BODY_BYTES = 22 * 1024 * 1024;

// Model names and effort levels end up on an agent CLI's command line, so only plain
// identifier-like values are ever accepted from a request.
const SAFE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\-/\[\]]{0,79}$/;
const SAFE_THINKING = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const SAFE_MODES = new Set(['auto', 'cli', 'api', 'web', 'sim']);
const SAFE_PERMISSIONS = new Set(['default', 'auto', 'plan', 'bypass']);
const OPTION_FLAGS = ['ultraCode', 'worktree', 'subagents', 'reviewMode', 'chrome', 'sandbox', 'connectors'];

const safeModel = (value) => {
  const v = typeof value === 'string' ? value.trim() : '';
  return v && SAFE_MODEL_PATTERN.test(v) ? v : null;
};
const safeThinking = (value) => (SAFE_THINKING.has(value) ? value : null);

/** Keep only known option keys with the right types (drops anything else a client sends). */
function sanitizeAgentOptions(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  if (SAFE_PERMISSIONS.has(raw.permissionMode)) out.permissionMode = raw.permissionMode;
  for (const flag of OPTION_FLAGS) {
    if (raw[flag] !== undefined) out[flag] = raw[flag] === true;
  }
  return out;
}

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/**
 * CORS for the Web Bridge. Only browser-extension origins are echoed back: the
 * extension's service worker talks to Relay, never the chat page itself, so
 * https://claude.ai / chatgpt.com / gemini.google.com page scripts get no access.
 * Returns false when the Origin must be refused outright.
 */
function applyBridgeCors(req, res, listeningPort) {
  const origin = req.headers.origin || '';
  if (!origin) return true;
  if (isLocalUiOrigin(origin, listeningPort)) return true;
  if (!isExtensionOrigin(origin)) return false;
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('vary', 'Origin');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type, x-relay-bridge-token');
  res.setHeader('access-control-max-age', '600');
  return true;
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        // Keep reading (and dropping) the rest: a closed connection would hide this answer.
        chunks.length = 0;
        fail(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'JSON body must be an object'));
        }
        resolve(parsed);
      } catch (err) {
        reject(new HttpError(400, `Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', fail);
  });
}

/** Sends a file. One that cannot be read (locked, just deleted) ends this answer, not the server. */
function streamFile(res, filePath, onDone = () => {}) {
  pipeline(fs.createReadStream(filePath), res, onDone);
}

function readBuildVersion() {
  try {
    const buildMarkerPath = path.join(path.dirname(PUBLIC_DIR), '.relay-build-version');
    return fs.existsSync(buildMarkerPath) ? fs.readFileSync(buildMarkerPath, 'utf8').trim() : 'dev';
  } catch {
    return 'dev';
  }
}

/** Minimal page shown when the UI is opened without the per-install access token. */
function renderLockedPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay Hub — locked</title>
<link rel="stylesheet" href="/locked.css">
</head>
<body>
<main class="locked-card">
  <h1>Relay Hub is locked</h1>
  <p>This window was opened without Relay's access key, so your chats stay private.</p>
  <ol>
    <li>Open <strong>Relay Hub</strong> from ${OPEN_FROM} — it signs this window in automatically.</li>
    <li>Or paste the access key from <code>auth-token</code> in Relay's data folder below.</li>
  </ol>
  <form id="unlock-form" autocomplete="off">
    <label for="unlock-token">Access key</label>
    <input id="unlock-token" name="token" type="password" spellcheck="false" autocomplete="off" required>
    <button type="submit">Unlock</button>
    <p id="unlock-status" role="alert" aria-live="assertive"></p>
  </form>
</main>
<script src="/locked.js"></script>
</body>
</html>`;
}

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

function sendSse(res, event, data) {
  // The client may already be gone (Stop button, closed window); never write to a dead stream.
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // socket closed mid-write
  }
}

/** True when an agent failure is really a sign-in problem, so the UI can offer "Sign in again". */
function looksLikeAuthError(message) {
  return /not (?:logged|signed) in|please (?:log|sign) in|run [`'"]?(?:claude|codex|gemini)(?: auth)? login|\/login\b|authentication (?:failed|required|error)|unauthori[sz]ed|\b401\b|invalid (?:api[ _-]?key|x-api-key|credentials|token)|(?:token|session|credentials?) (?:has |have )?expired|oauth|re-?authenticate|no credentials|missing credentials|sign-in for personal Google accounts|Gemini Code Assist for individuals/i.test(
    String(message || '')
  );
}

function extractAutoMemories(text) {
  const extracted = [];
  const lines = String(text || '').split(/\r?\n/);
  let currentCategory = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:#{1,4}\s*)?decisions?\s*:$/i.test(trimmed)) {
      currentCategory = 'decision';
      continue;
    }
    if (/^(?:#{1,4}\s*)?(?:next steps?|open tasks?|todo)\s*:$/i.test(trimmed)) {
      currentCategory = 'task';
      continue;
    }
    if (/^(?:#{1,4}\s*)?(?:ruled out|dead ends?|rejected approaches?|avoid)\s*:$/i.test(trimmed)) {
      currentCategory = 'rejected';
      continue;
    }
    if (!trimmed || /^#{1,4}\s/.test(trimmed)) {
      if (trimmed) currentCategory = null;
      continue;
    }
    if (currentCategory && /^[-*•]\s+/.test(trimmed)) {
      const content = trimmed.replace(/^[-*•]\s+(\[[ xX]\]\s*)?/, '').trim();
      if (content.length >= 8 && content.length <= 260) {
        extracted.push({ category: currentCategory, content });
      }
    }
  }
  return extracted.slice(0, 6);
}

// ---------------------------------------------------------------------------
// Split work: one send, a different task for each agent (see public/split.js for the syntax).
// ---------------------------------------------------------------------------

const SPLIT_AGENT_STRENGTHS = {
  claude: 'architecture, careful implementation and codebase edits',
  codex: 'edge-case review, tests and quick prototypes',
  gemini: 'planning, long-context reading and cross-file analysis',
};

const splitOneLine = (text, max = 300) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/**
 * Reads a split out of a chat request, or returns null when the request is not one.
 * A split comes either from the Split panel (`body.split`, with the typed text as the shared
 * goal) or from the typed syntax. Throws a 400 when it is a split that cannot run, so nothing
 * is saved or sent for it.
 */
function readSplitRequest(body, prompt, connectedAgents) {
  // `split: false` marks text Relay sends on its own (retry, "continue with", combine): it may
  // quote agent names at the start of a line, and must go to one agent as written.
  if (body.split === false) return null;
  const panel = body.split && typeof body.split === 'object' && !Array.isArray(body.split) ? body.split : null;
  const typed = panel ? null : detectSplit(prompt);
  if (!panel && !typed) return null;

  const order = panel?.order === 'sequence' ? 'sequence' : 'parallel';
  const lead = AGENT_IDS.includes(panel?.lead) ? panel.lead : null;
  const auto = panel ? panel.auto === true : typed.tasks.length === 0;
  const brief = panel ? prompt : typed.brief;

  if (auto) {
    if (!brief) {
      throw new HttpError(400, 'Describe the job to divide, for example: /split Ship the billing page');
    }
    return {
      auto: true,
      brief,
      tasks: [],
      order,
      lead,
      summarize: panel ? panel.summarize !== false : true,
      // Written the way it would be typed, so sending this text again runs the same split.
      content: panel ? `/split ${brief}` : prompt,
    };
  }

  const wanted = panel
    ? (Array.isArray(panel.tasks) ? panel.tasks : []).map((t) => ({
        target: String(t?.agent || '').trim().toLowerCase(),
        task: String(t?.task || '').trim(),
      }))
    : typed.tasks;
  if (!wanted.length) {
    throw new HttpError(400, 'Add at least one task, for example: @claude build the API');
  }
  for (const t of wanted) {
    if (t.target !== 'others' && !AGENT_IDS.includes(t.target)) {
      throw new HttpError(400, `"${t.target.slice(0, 40)}" is not an agent. Use claude, codex, gemini or others.`);
    }
    if (!t.task) throw new HttpError(400, `The task for @${t.target} is empty. Say what it should do.`);
  }
  const tasks = assignSplitTasks(wanted, { connected: connectedAgents });
  if (tasks.length > SPLIT_MAX_TASKS) {
    throw new HttpError(
      400,
      `Split work runs up to ${SPLIT_MAX_TASKS} tasks at once; this one would start ${tasks.length}. Combine some of them.`
    );
  }
  return {
    auto: false,
    brief,
    tasks,
    order,
    lead,
    summarize: panel?.summarize === true,
    // The transcript shows a panel split the same way a typed one looks.
    content: panel ? formatSplitText({ brief, tasks: wanted }) : prompt,
  };
}

/** The lead only divides the job in the planning step, so it runs as read-only as its CLI allows. */
function splitPlannerOptions(agentId) {
  return {
    permissionMode: agentId === 'codex' ? 'plan' : 'default',
    ultraCode: false,
    subagents: false,
    reviewMode: false,
    worktree: false,
  };
}

function buildSplitPlannerPrompt({ brief, lead, candidates, order, labelOf }) {
  const together = order === 'sequence' ? 'one after another' : 'at the same time';
  return [
    '# Split work: divide the job',
    `The user wants this job shared out between AI agents so separate parts get done ${together}. You are the lead. Only divide the work now: do not start it and do not change any files.`,
    '',
    '## The job',
    brief,
    '',
    '## Agents you can give work to',
    ...candidates.map(
      (id) => `- @${id}: ${labelOf(id)}${id === lead ? ' (you)' : ''}, good at ${SPLIT_AGENT_STRENGTHS[id]}`
    ),
    '',
    '## How to answer',
    candidates.length > 1
      ? "Write one line per task, each starting with the agent's @name, and nothing else. Give every listed agent one task; leave an agent out only if there is truly nothing for it."
      : `Only one agent is connected. Divide the job into 2 or 3 independent tasks, one line each, every line starting with @${candidates[0]}, and nothing else.`,
    `Each task must stand on its own: say exactly what to do and which files or areas it covers, and keep the tasks from overlapping${
      order === 'sequence' ? '' : ' so no two agents edit the same file'
    }. At most ${SPLIT_MAX_TASKS} lines.`,
    '',
    'Example:',
    `@${candidates[0]} <task>`,
    `@${candidates[1] || candidates[0]} <another task>`,
  ].join('\n');
}

/** A name for a thread nobody has named yet, taken from its first request; null keeps the name. */
export function titleFromRequest(current, request) {
  if (!/^(?:New thread|Mission \d+)$/.test(String(current || ''))) return null;
  const line = String(request || '')
    .replace(/^\/\w+\s*/, '')
    .replace(/@\w+/g, '')
    .replace(/(?:->|→)/g, ' ')
    .split('\n')
    .map((l) => l.replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim())
    .find((l) => l.length > 2);
  if (!line) return null;
  const sentence = line.match(/^.{8,52}?(?=[.!?:](?:\s|$))/)?.[0];
  if (sentence) return sentence;
  if (line.length <= 52) return line;
  return `${line.slice(0, 52).replace(/\s+\S*$/, '')}…`;
}

function buildSplitWorkerPrompt({ brief, tasks, index, order, labelOf, hasTools = false }) {
  const mine = tasks[index];
  const others = tasks.map((t, i) => ({ ...t, i })).filter((t) => t.i !== index);
  const lines = [
    `# Split work: your part (task ${index + 1} of ${tasks.length})`,
    order === 'sequence'
      ? 'The user divided one job between several AI agents who work one after another. Do your own task only.'
      : 'The user divided one job between several AI agents who are working at the same time. Do your own task only.',
  ];
  if (brief) lines.push('', '## Overall goal', brief);
  if (others.length) {
    lines.push('', '## What the others are doing (not your job)');
    for (const other of others) {
      lines.push(`- ${labelOf(other.agent)} (task ${other.i + 1}): ${splitOneLine(other.task)}`);
    }
  }
  lines.push('', '## Rules');
  if (others.length) {
    lines.push(
      order === 'sequence'
        ? '- The agents before you have finished, and their reports are in the context above. Build on their work instead of redoing it.'
        : '- The others are working in the same folder right now. Do not edit, move or delete files that belong to their tasks.',
      '- If your task depends on their part, say which assumption you made instead of doing their part for them.'
    );
  }
  if (hasTools) lines.push('- You have file tools in this folder: make the changes yourself instead of describing them.');
  lines.push(
    '- Finish with a short report: what you did, which files you changed, and anything the others or the user need to know.',
    '',
    `## Your task (${labelOf(mine.agent)})`,
    mine.task
  );
  return lines.join('\n');
}

function buildSplitSummaryPrompt({ brief, tasks, results, labelOf }) {
  const lines = [
    '# Split work: combine the results',
    'The user divided one job between several AI agents. Their reports are below. Write one combined result for the user, and do not redo the work.',
  ];
  if (brief) lines.push('', '## Overall goal', brief);
  lines.push('', '## Reports');
  tasks.forEach((task, i) => {
    const turn = results[i];
    const failed = !turn || turn.metadata?.error;
    lines.push(
      '',
      `### Task ${i + 1}, ${labelOf(task.agent)}: ${splitOneLine(task.task)}`,
      failed ? `(This task did not finish${turn ? `: ${splitOneLine(turn.content, 400)}` : '.'})` : clipMiddle(turn.content, 12000)
    );
  });
  lines.push(
    '',
    '## What to write',
    '1. What got done, task by task, in a line or two each.',
    '2. Anything that failed, was skipped or is still open.',
    '3. Conflicts between the parts: the same file changed twice, or assumptions that do not match.',
    '4. Final takeaways under **Decisions:**, **Ruled Out:** or **Next Steps:**.'
  );
  return lines.join('\n');
}

function parsePromptRouting(rawPrompt, defaultAgents, runtimeStatuses, lastAssistantAgent = null) {
  const trimmed = String(rawPrompt || '').trim();

  // Check Playbook slash commands (/ship, /consensus, /debug, /second-opinion, custom)
  const playbooks = listPlaybooks();
  const slashMatch = trimmed.match(/^(\/[a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
  if (slashMatch) {
    const cmd = slashMatch[1].toLowerCase();
    const rest = (slashMatch[2] || '').trim();
    const pb = playbooks.find((p) => p.command === cmd);
    if (pb) {
      const renderedPrompt = pb.promptTemplate.includes('{{input}}')
        ? pb.promptTemplate.replace(/\{\{input\}\}/g, rest || '(Review the latest context above)')
        : rest || pb.promptTemplate;
      if (pb.mode === 'second_opinion') {
        const alt =
          AGENT_IDS.find((id) => id !== lastAssistantAgent) || 'codex';
        return {
          mode: 'single',
          agents: [alt],
          cleanPrompt: renderedPrompt,
          playbook: pb.command,
        };
      }
      return {
        mode: pb.mode,
        agents: pb.agents,
        synthesizer: pb.synthesizer || null,
        cleanPrompt: renderedPrompt,
        playbook: pb.command,
      };
    }
  }

  // /chain @gemini -> @claude -> @codex ...
  const chainRegex = new RegExp(
    `^\\/chain\\s+((?:@(?:${VALID_AGENTS_PATTERN})\\s*(?:->|,)\\s*)+@(?:${VALID_AGENTS_PATTERN}))\\s+([\\s\\S]+)$`,
    'i'
  );
  const chainMatch = trimmed.match(chainRegex);
  if (chainMatch) {
    const seqRegex = new RegExp(`@(${VALID_AGENTS_PATTERN})`, 'gi');
    const sequence = [...chainMatch[1].matchAll(seqRegex)].map((m) => m[1].toLowerCase());
    return { mode: 'chain', agents: sequence, cleanPrompt: chainMatch[2].trim() };
  }

  // @auto smart routing
  const autoMatch = trimmed.match(/^@auto\s+([\s\S]+)$/i);
  if (autoMatch) {
    const clean = autoMatch[1].trim();
    const chosen = chooseSmartAgent(clean, runtimeStatuses);
    return { mode: 'single', agents: [chosen], cleanPrompt: clean, smartRouted: true };
  }

  // @all or @compare
  const allMatch = trimmed.match(/^@(?:all|compare)\s+([\s\S]+)$/i);
  if (allMatch) {
    return { mode: 'compare', agents: ['claude', 'codex', 'gemini'], cleanPrompt: allMatch[1].trim() };
  }

  // Single @agent prefix
  const singleRegex = new RegExp(`^@(${VALID_AGENTS_PATTERN})\\s+([\\s\\S]+)$`, 'i');
  const singleMatch = trimmed.match(singleRegex);
  if (singleMatch) {
    return { mode: 'single', agents: [singleMatch[1].toLowerCase()], cleanPrompt: singleMatch[2].trim() };
  }

  const chosen = Array.isArray(defaultAgents) && defaultAgents.length ? defaultAgents : ['claude'];
  if (chosen.length === 1 && chosen[0] === 'auto') {
    const smart = chooseSmartAgent(trimmed, runtimeStatuses);
    return { mode: 'single', agents: [smart], cleanPrompt: trimmed, smartRouted: true };
  }
  return {
    mode: chosen.length > 1 ? 'compare' : 'single',
    agents: chosen,
    cleanPrompt: trimmed,
  };
}

function ensureStarterMission(store, cfg) {
  const existing = store.listMissions();
  if (existing.length > 0) return;
  const mission = store.createMission({
    title: 'Welcome — Cross-Agent Workspace',
    objective:
      'Collaborate across Claude / Claude Code, ChatGPT / Codex, and Gemini / Antigravity with shared memory, files, and live handoffs.',
    workspacePath: cfg.defaultWorkspace,
    activeAgent: 'gemini',
  });
  store.addMemory({
    scope: 'global',
    category: 'preference',
    content: 'Keep responses concise, structured, and directly actionable across all AI agents.',
    sourceAgent: 'user',
    pinned: true,
  });
  store.addMemory({
    scope: 'mission',
    missionId: mission.id,
    category: 'decision',
    content: 'Relay Hub stores canonical history and memory in local SQLite and shares it via MCP + Web Bridge.',
    sourceAgent: 'system',
    pinned: true,
  });
}

export function createRelayServer({
  store = openDb(),
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  enableWatcher = true,
} = {}) {
  const cfgInit = loadConfig();
  ensureStarterMission(store, cfgInit);
  const runs = createRunRegistry();
  const watcher = createSessionWatcher(store, cfgInit.autoHarvestIntervalSec || 30, {
    threaded: isDefaultDb(store), // a worker can only open the default database
  });
  let listeningPort = null;

  /** Workspace roots the file APIs may touch: the default workspace and every thread's folder. */
  const knownWorkspaceRoots = () => {
    const roots = new Set();
    const add = (p) => {
      const clean = String(p || '').trim();
      if (clean) roots.add(path.resolve(clean));
    };
    add(loadConfig().defaultWorkspace);
    for (const m of store.listMissions()) add(m.workspace_path);
    return [...roots];
  };

  /** Resolve a client-supplied workspace path, refusing anything that is not a registered root. */
  const resolveWorkspaceRoot = (requested) => {
    const fallback = loadConfig().defaultWorkspace;
    const candidate = String(requested || '').trim() || fallback;
    if (!candidate) throw new HttpError(400, 'No workspace folder is set for this thread');
    const match = knownWorkspaceRoots().find((root) => samePath(root, candidate));
    if (!match) {
      throw new HttpError(
        403,
        'That folder is not a workspace of any Relay thread. Set it as the thread workspace first.'
      );
    }
    return match;
  };

  const server = http.createServer(async (req, res) => {
    let currentRun = null;
    applySecurityHeaders(res);

    // 1. Host allow-list — blocks DNS-rebinding (the attacker's hostname never matches).
    if (!isAllowedHost(req.headers.host, listeningPort)) {
      logEvent('warn', 'security', 'Blocked request with unexpected Host header', {
        host: String(req.headers.host || '').slice(0, 120),
      });
      return sendJson(res, 421, { error: 'Relay only answers on 127.0.0.1 / localhost' });
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host}`);
    } catch {
      return sendJson(res, 400, { error: 'Bad request URL' });
    }
    const pathname = url.pathname;
    const origin = req.headers.origin || '';
    const method = req.method || 'GET';
    const isMutation = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';

    if (pathname.startsWith('/api/bridge/')) {
      // 2a. Web Bridge: extension origins only, then the paired bridge token.
      if (!applyBridgeCors(req, res, listeningPort)) {
        logEvent('warn', 'security', 'Blocked Web Bridge request from page origin', { origin, pathname });
        return sendJson(res, 403, { error: 'Origin not allowed for the Relay Web Bridge' });
      }
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (!isAuthorizedForBridge(req)) {
        return sendJson(res, 401, {
          error: 'pairing_required',
          message: 'Paste the pairing code from Relay → Connect Agents into the Relay Web Bridge extension.',
        });
      }
    } else if (pathname.startsWith('/api/')) {
      // 2b. Everything else: same-origin UI only, never a cross-site page.
      if (origin && !isLocalUiOrigin(origin, listeningPort)) {
        logEvent('warn', 'security', 'Blocked cross-origin API request', { origin, pathname });
        return sendJson(res, 403, { error: 'Cross-origin request blocked by Relay localhost guard' });
      }
      // Browsers label every request; anything that is not the UI itself ("same-origin") or a
      // user-typed navigation ("none") is refused. This also covers another local web app on a
      // different port, which SameSite cookies alone would not stop. Non-browser clients send
      // no such header and are judged on their token.
      const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        logEvent('warn', 'security', 'Blocked cross-site API request', { pathname, fetchSite });
        return sendJson(res, 403, { error: 'Cross-site request blocked by Relay localhost guard' });
      }
      const isPublic =
        (pathname === '/api/health' && method === 'GET') ||
        (pathname === '/api/auth/session' && method === 'POST');
      // 3. Per-install secret (session cookie for the UI, bearer token for the launcher).
      if (!isPublic && !isAuthorizedForApi(req)) {
        return sendJson(res, 401, {
          error: 'auth_required',
          message: `Open Relay Hub from ${OPEN_FROM} to sign this window in.`,
        });
      }
    }

    if (pathname.startsWith('/api/') && isMutation) {
      // A cross-site "simple" POST can only send text/plain or form bodies, so requiring
      // JSON keeps no-cors requests from ever reaching a handler.
      const hasBody =
        Number(req.headers['content-length'] || 0) > 0 || Boolean(req.headers['transfer-encoding']);
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (hasBody && !/^application\/json\b/.test(contentType)) {
        return sendJson(res, 415, { error: 'Relay API requests must use Content-Type: application/json' });
      }
    }

    try {
      // --- Health & session bootstrap (the only unauthenticated API routes) ---
      if (pathname === '/api/health' && method === 'GET') {
        const proof = healthProof(url.searchParams.get('challenge'), listeningPort);
        return sendJson(res, 200, {
          ok: true,
          app: 'relay-hub',
          version: getAppVersion(),
          buildVersion: readBuildVersion(),
          ...(proof ? { proof } : {}),
        });
      }

      if (pathname === '/api/auth/session' && method === 'POST') {
        const body = await readJsonBody(req, 4096);
        if (!safeEqual(String(body.token || '').trim(), getAuthToken())) {
          logEvent('warn', 'security', 'Rejected UI unlock attempt with a wrong access key');
          return sendJson(res, 401, { error: 'That access key is not valid for this Relay install.' });
        }
        res.setHeader('set-cookie', buildSessionCookie());
        return sendJson(res, 200, { ok: true });
      }

      // --- API Routes ---
      if (pathname === '/api/shutdown' && req.method === 'POST') {
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(shutdown, 50);
        return;
      }

      if (pathname === '/api/status' && req.method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        if (force) clearCliCache();
        const cfg = loadConfig();
        // The window waits for this answer when it opens; it must not wait for a provider.
        const liveModels = refreshLiveProviderModels(cfg, force);
        if (force) await liveModels;
        else liveModels.catch(() => {});
        const buildVersion = readBuildVersion();
        return sendJson(res, 200, {
          ok: true,
          version: getAppVersion(),
          buildVersion,
          agents: getAgentRuntimeStatus(cfg),
          liveWebTabs: getLiveWebTabs(),
          config: sanitizeConfigForClient(cfg),
          mcp: getMcpInstallSnippets(),
          playbooks: listPlaybooks(),
          watcher: watcher.getStatus(),
        });
      }

      // --- Diagnostics, Export, Backup & Auto-Updater ---
      if (pathname === '/api/diagnostics' && req.method === 'GET') {
        const cfg = loadConfig();
        const ob = await getOnboardingStatus();
        const buildVersion = readBuildVersion();
        const report = {
          generatedAt: new Date().toISOString(),
          version: getAppVersion(),
          buildVersion,
          nodeVersion: process.version,
          platform: `${os.platform()} ${os.release()} (${os.arch()})`,
          missionsCount: store.listMissions().length,
          agents: ob.agents.map((a) => ({
            id: a.id,
            mode: a.resolvedMode,
            cliAvailable: a.cliAvailable,
            cliSignedIn: a.cliSignedIn,
            hasApiKey: a.hasApiKey,
          })),
          mcpApps: ob.mcpApps.map((m) => ({ id: m.id, detected: m.detected, registered: m.registered })),
          updateRepo: cfg.updateRepo || '',
          recentLogs: readRecentLogs(80),
        };
        return sendJson(res, 200, report);
      }

      if (pathname === '/api/backup/db' && req.method === 'GET') {
        // A copy made by the database itself: the newest chats can still be in its side file.
        const copy = path.join(DATA_DIR, `backup-${process.pid}-${Date.now()}.tmp`);
        const drop = () => fs.rm(copy, { force: true }, () => {});
        try {
          store.raw.prepare('VACUUM INTO ?').run(copy);
        } catch (err) {
          drop();
          throw err;
        }
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename="relay-backup-${stamp}.db"`,
          'cache-control': 'no-store',
        });
        streamFile(res, copy, drop);
        return;
      }

      // The update source is pinned in code: neither the repository nor the download URL can
      // be chosen by a client, and the installer is only run after its SHA-256 is verified.
      if (pathname === '/api/update/check' && req.method === 'GET') {
        const result = await checkForUpdate();
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/update/install' && req.method === 'POST') {
        await readJsonBody(req);
        const result = await downloadAndRunUpdate();
        return sendJson(res, result.ok ? 200 : 409, result);
      }

      // --- Onboarding & Zero-Terminal Agent Linking ---
      if (pathname === '/api/onboarding/status' && req.method === 'GET') {
        const status = await getOnboardingStatus({ fresh: url.searchParams.get('fresh') === '1' });
        return sendJson(res, 200, { ...status, setup: getSetupState() });
      }

      if (pathname === '/api/onboarding/setup' && req.method === 'GET') {
        return sendJson(res, 200, { setup: getSetupState() });
      }

      if (pathname === '/api/onboarding/setup' && req.method === 'PUT') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { setup: saveSetupState(body) });
      }

      // Real end-to-end check: sends one tiny prompt through the same path a chat uses.
      if (pathname === '/api/onboarding/verify' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await verifyAgentConnection(body.agentId);
        return sendJson(res, 200, { ...result, setup: getSetupState() });
      }

      if (pathname === '/api/onboarding/install-cli' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await installAgentCli(body.agentId);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/onboarding/login-cli' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(
          res,
          200,
          await launchCliSignIn(body.agentId, { switchAccount: body.switchAccount === true })
        );
      }

      if (pathname === '/api/onboarding/cancel-login' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await cancelCliSignIn(body.agentId));
      }

      if (pathname === '/api/onboarding/logout-cli' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await signOutAgentCli(body.agentId));
      }

      // Pairing code for the optional browser extension (only unlocks /api/bridge/*).
      if (pathname === '/api/bridge-pairing' && req.method === 'GET') {
        return sendJson(res, 200, { pairingCode: getBridgeToken() });
      }

      if (pathname === '/api/open-url' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = openUrlInForeground(body.url);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      const clearLimitMatch = pathname.match(/^\/api\/usage-limits\/([^/]+)$/);
      if (clearLimitMatch && req.method === 'DELETE') {
        clearUsageLimit(clearLimitMatch[1]);
        return sendJson(res, 200, { ok: true, usageLimits: getUsageLimits() });
      }

      if (pathname === '/api/usage-limits' && req.method === 'GET') {
        return sendJson(res, 200, { usageLimits: getUsageLimits() });
      }

      if (pathname === '/api/onboarding/update-clis' && req.method === 'POST') {
        const result = await updateAllClis();
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/onboarding/submit-code' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await submitCliAuthCode(body.agentId, body.code);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/onboarding/test-agent' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await testAgentConnection(body.agentId);
        return sendJson(res, 200, result);
      }

      // Body (all optional): { unregister: true } removes the entries instead of adding them,
      // { apps: [...] } limits the change to the apps the user ticked.
      if (pathname === '/api/onboarding/sync-mcp' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(
          res,
          200,
          await syncAllMcpApps({
            unregister: body.unregister === true,
            apps: Array.isArray(body.apps) ? body.apps.slice(0, 12).map((id) => String(id)) : null,
          })
        );
      }

      // --- Multimodal Uploads ---
      if (pathname === '/api/uploads' && req.method === 'POST') {
        const body = await readJsonBody(req).catch((err) => {
          throw err.status === 413 ? new HttpError(413, 'Attachment exceeds 15 MB limit') : err;
        });
        const saved = saveUploadedAttachment(body);
        return sendJson(res, 201, { attachment: saved });
      }

      const uploadMatch = pathname.match(/^\/api\/uploads\/([^/]+)$/);
      if (uploadMatch && req.method === 'GET') {
        const resolved = resolveUploadFilePath(decodeURIComponent(uploadMatch[1]));
        if (!resolved) return sendJson(res, 404, { error: 'Upload not found' });
        // Uploads are user files: never let the browser render one as an active document.
        const inlineSafe = /^image\/(?:png|jpeg|gif|webp)$/i.test(resolved.mimeType);
        res.writeHead(200, {
          'content-type': inlineSafe ? resolved.mimeType : 'application/octet-stream',
          'content-disposition': inlineSafe ? 'inline' : 'attachment',
          'content-security-policy': "default-src 'none'; sandbox",
          'cache-control': 'private, max-age=3600',
        });
        streamFile(res, resolved.full);
        return;
      }

      // --- Playbooks ---
      if (pathname === '/api/playbooks' && req.method === 'GET') {
        return sendJson(res, 200, { playbooks: listPlaybooks() });
      }

      if (pathname === '/api/playbooks' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const playbook = saveCustomPlaybook(body);
        return sendJson(res, 201, { playbook, playbooks: listPlaybooks() });
      }

      const pbMatch = pathname.match(/^\/api\/playbooks\/([^/]+)$/);
      if (pbMatch && req.method === 'DELETE') {
        const deleted = deleteCustomPlaybook(pbMatch[1]);
        return sendJson(res, deleted ? 200 : 404, { deleted, playbooks: listPlaybooks() });
      }

      if (pathname === '/api/config' && req.method === 'PUT') {
        const body = await readJsonBody(req);
        const current = loadConfig();
        const nextAgents = { ...current.agents };
        if (body.agents) {
          for (const id of AGENT_IDS) {
            if (!body.agents[id]) continue;
            const incoming = body.agents[id];
            if (!incoming || typeof incoming !== 'object') continue;
            nextAgents[id] = {
              ...current.agents[id],
              mode: SAFE_MODES.has(incoming.mode) ? incoming.mode : current.agents[id].mode,
              model: safeModel(incoming.model) ?? current.agents[id].model,
              thinking: safeThinking(incoming.thinking) ?? current.agents[id].thinking,
              options: incoming.options
                ? { ...(current.agents[id].options || {}), ...sanitizeAgentOptions(incoming.options) }
                : current.agents[id].options,
              // The CLI command is fixed per agent; it is never taken from an API request,
              // because it ends up as the program Relay launches.
              cliCommand: current.agents[id].cliCommand,
              apiKey: incoming.clearApiKey
                ? ''
                : typeof incoming.apiKey === 'string' && incoming.apiKey.trim()
                  ? incoming.apiKey.trim().slice(0, 400)
                  : current.agents[id].apiKey,
            };
          }
        }
        const saved = saveConfig({
          defaultWorkspace:
            body.defaultWorkspace !== undefined
              ? expandHome(body.defaultWorkspace).slice(0, 1024)
              : current.defaultWorkspace,
          updateRepo: current.updateRepo,
          redactSecrets:
            body.redactSecrets !== undefined ? Boolean(body.redactSecrets) : current.redactSecrets,
          exportMarkdownHandoffs:
            body.exportMarkdownHandoffs !== undefined
              ? Boolean(body.exportMarkdownHandoffs)
              : current.exportMarkdownHandoffs,
          useGitWorktreesOnCompare:
            body.useGitWorktreesOnCompare !== undefined
              ? Boolean(body.useGitWorktreesOnCompare)
              : current.useGitWorktreesOnCompare,
          autoSyncNativeMemory:
            body.autoSyncNativeMemory !== undefined
              ? Boolean(body.autoSyncNativeMemory)
              : current.autoSyncNativeMemory,
          shareNativeMemories:
            body.shareNativeMemories !== undefined
              ? Boolean(body.shareNativeMemories)
              : current.shareNativeMemories,
          compareVerifyCommand:
            body.compareVerifyCommand !== undefined
              ? String(body.compareVerifyCommand).replace(/[\r\n]+/g, ' ').trim().slice(0, 300)
              : current.compareVerifyCommand,
          agents: nextAgents,
        });
        clearCliCache();
        return sendJson(res, 200, {
          ok: true,
          agents: getAgentRuntimeStatus(saved),
          config: sanitizeConfigForClient(saved),
        });
      }

      // --- Phase 4 & v0.5.0: Live Two-Way Web Extension Bridge APIs ---
      if (pathname === '/api/bridge/status' && req.method === 'GET') {
        const missions = store.listMissions();
        return sendJson(res, 200, {
          ok: true,
          app: 'relay-hub',
          version: getAppVersion(),
          liveWebTabs: getLiveWebTabs(),
          activeMission: missions[0] || null,
          missions: missions.slice(0, 15).map((m) => ({
            id: m.id,
            title: m.title,
            active_agent: m.active_agent,
            turn_count: m.turn_count,
          })),
        });
      }

      if (pathname === '/api/bridge/heartbeat' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, recordWebTabHeartbeat(body));
      }

      if (pathname === '/api/bridge/index-session' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const session = saveWebExternalSession(store, body);
        return sendJson(res, 200, { ok: Boolean(session), session });
      }

      // Claiming a job changes state, so it is a POST (a GET could be triggered by a stray link).
      if (pathname === '/api/bridge/jobs/next' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const platform = String(body.platform || url.searchParams.get('platform') || '').toLowerCase();
        if (!WEB_BRIDGE_PLATFORMS.has(platform)) {
          return sendJson(res, 400, { error: 'Unknown web platform' });
        }
        const job = claimNextWebJob(platform);
        return sendJson(res, 200, { ok: true, job });
      }

      const bridgeCompleteMatch = pathname.match(/^\/api\/bridge\/jobs\/([^/]+)\/complete$/);
      if (bridgeCompleteMatch && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = completeWebJob(bridgeCompleteMatch[1], body);
        return sendJson(res, result.ok ? 200 : 404, result);
      }

      if (pathname === '/api/bridge/handoff' && req.method === 'GET') {
        const missionId = url.searchParams.get('missionId');
        const toAgent = url.searchParams.get('to') || 'web-ai';
        const mission = missionId ? store.getMission(missionId) : store.listMissions()[0];
        if (!mission) return sendJson(res, 404, { error: 'No active mission found' });
        const cfg = loadConfig();
        const compiled = compileHandoffPacket(store, mission, {
          toAgent,
          redactSecrets: cfg.redactSecrets,
        });
        const promptBlock = formatHandoffPrompt(
          compiled.packet,
          'Continue smoothly from the context above. Acknowledge where the prior AI left off and proceed.'
        );
        return sendJson(res, 200, {
          missionId: mission.id,
          missionTitle: mission.title,
          approxTokens: compiled.approxTokens,
          markdown: promptBlock,
          packet: compiled.packet,
        });
      }

      if (pathname === '/api/bridge/ingest' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cfg = loadConfig();
        const platform = String(body.sourcePlatform || '').toLowerCase();
        if (!WEB_BRIDGE_PLATFORMS.has(platform)) {
          return sendJson(res, 400, { error: 'Unknown web platform' });
        }
        const title = String(body.title || `Web Chat (${platform})`).replace(/\s+/g, ' ').slice(0, 120);
        const rawUrl = String(body.url || '').slice(0, 600);
        const pageUrl = /^https:\/\/[^\s`<>"']+$/i.test(rawUrl) ? rawUrl : '';
        const rawTurns = Array.isArray(body.turns) ? body.turns.slice(-200) : [];

        let mission = body.missionId ? store.getMission(body.missionId) : store.listMissions()[0];
        if (!mission) {
          mission = store.createMission({
            title,
            objective: `Synced from ${platform}`,
            workspacePath: cfg.defaultWorkspace,
          });
        }

        const agentMap = {
          chatgpt: 'codex',
          claude: 'claude',
          gemini: 'gemini',
        };
        const mappedAgent = agentMap[platform] || 'gemini';

        const formattedLines = rawTurns
          .slice(-16)
          .map((t) => {
            const speaker = t.role === 'user' ? 'User' : platform;
            const clean = String(t.content || '').trim().slice(0, 1800);
            return `**${speaker}:** ${clean}`;
          })
          .filter(Boolean);

        let content =
          formattedLines.length > 0
            ? `### Synced from ${platform} Web — "${title}"\n${pageUrl ? `Source: \`${pageUrl}\`\n` : ''}\n${formattedLines.join('\n\n')}`
            : `Synced session "${title}" from ${platform}.`;

        if (cfg.redactSecrets) {
          content = scrubSecrets(content).text;
        }

        const turn = store.addTurn({
          missionId: mission.id,
          role: 'assistant',
          agent: mappedAgent,
          mode: 'web-bridge',
          model: `${platform}-web`,
          content,
          metadata: { sourcePlatform: platform, sourceLabel: platformLabel(platform), url: pageUrl, turnCount: rawTurns.length },
        });

        store.upsertExternalSession({
          sourcePlatform: `${platform}-web`,
          externalId: pageUrl || `${platform}-${Date.now()}`,
          title,
          snippet: content.replace(/\s+/g, ' ').slice(0, 220),
          turnCount: rawTurns.length || 1,
        });

        if (cfg.exportMarkdownHandoffs) {
          exportWorkspaceContextFiles(store, store.getMission(mission.id));
        }

        return sendJson(res, 200, {
          ok: true,
          missionId: mission.id,
          missionTitle: mission.title,
          turnId: turn.id,
          syncedTurns: rawTurns.length,
        });
      }

      // Missions
      if (pathname === '/api/missions' && req.method === 'GET') {
        return sendJson(res, 200, { missions: store.listMissions() });
      }

      if (pathname === '/api/missions' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cfg = loadConfig();
        const mission = store.createMission({
          title: body.title || 'New Mission',
          objective: body.objective || '',
          workspacePath: expandHome(body.workspacePath ?? cfg.defaultWorkspace),
          activeAgent: body.activeAgent || 'claude',
        });
        return sendJson(res, 201, { mission });
      }

      const missionMatch = pathname.match(/^\/api\/missions\/([^/]+)$/);
      if (missionMatch) {
        const missionId = missionMatch[1];
        if (req.method === 'GET') {
          const mission = store.getMission(missionId);
          if (!mission) return sendJson(res, 404, { error: 'Mission not found' });
          const turns = store.listTurns(missionId);
          const memories = store.listMemories({ missionId, includeGlobal: true });
          // The full packets are large and the window does not use them.
          const handoffs = store.listHandoffs(missionId, 10).map(({ packet, packet_json, ...h }) => h);
          return sendJson(res, 200, { mission, turns, memories, handoffs, running: Boolean(runs.get(missionId)) });
        }
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          if (typeof body.workspacePath === 'string') body.workspacePath = expandHome(body.workspacePath);
          const mission = store.updateMission(missionId, body);
          if (!mission) return sendJson(res, 404, { error: 'Mission not found' });
          return sendJson(res, 200, { mission });
        }
        if (req.method === 'DELETE') {
          runs.stop(missionId); // nobody can see or stop its agents once the chat is gone
          const deleted = store.deleteMission(missionId);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      const exportMatch = pathname.match(/^\/api\/missions\/([^/]+)\/export$/);
      if (exportMatch && req.method === 'GET') {
        const mission = store.getMission(exportMatch[1]);
        if (!mission) return sendJson(res, 404, { error: 'Mission not found' });
        const turns = store.listTurns(mission.id, 100000);
        const memories = store.listMemories({ missionId: mission.id, includeGlobal: false });
        const mdLines = [
          `# ${mission.title}`,
          `Exported from Relay v${getAppVersion()} on ${new Date().toISOString()}`,
          mission.workspace_path ? `Workspace: \`${mission.workspace_path}\`` : '',
          '',
        ];
        if (memories.length) {
          mdLines.push('## Shared Memory', ...memories.map((m) => `- **[${m.category}]** (${m.source_agent}): ${m.content}`), '');
        }
        mdLines.push('## Conversation', '');
        for (const t of turns) {
          if (t.role === 'handoff') {
            mdLines.push(`> *Handoff (${t.metadata?.fromAgent || t.agent} → ${t.metadata?.toAgent || 'next'}):* ${t.content}`, '');
          } else {
            const label = t.role === 'user' ? 'User' : `${t.agent}${t.model ? ` (${t.model})` : ''}`;
            mdLines.push(`### ${label}`, '', t.content, '');
          }
        }
        const safeMd = scrubSecrets(mdLines.join('\n')).text;
        const safeFile = mission.title.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60) || 'relay-thread';
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="${safeFile}.md"`,
          'cache-control': 'no-store',
        });
        res.end(safeMd);
        return;
      }

      const forkMatch = pathname.match(/^\/api\/missions\/([^/]+)\/fork$/);
      if (forkMatch && req.method === 'POST') {
        const body = await readJsonBody(req);
        const forked = store.forkMission(forkMatch[1], body.upToTurnId || null);
        if (!forked) return sendJson(res, 404, { error: 'Mission not found' });
        return sendJson(res, 201, { mission: forked });
      }

      const handoffPreviewMatch = pathname.match(/^\/api\/missions\/([^/]+)\/handoff$/);
      if (handoffPreviewMatch && req.method === 'GET') {
        const mission = store.getMission(handoffPreviewMatch[1]);
        if (!mission) return sendJson(res, 404, { error: 'Mission not found' });
        const toAgent = url.searchParams.get('to') || 'any';
        const cfg = loadConfig();
        const compiled = compileHandoffPacket(store, mission, {
          toAgent,
          redactSecrets: cfg.redactSecrets,
        });
        return sendJson(res, 200, compiled);
      }

      // Web chats as destinations: preview the brief, send it, and take the answer back.
      const webChatMatch = pathname.match(/^\/api\/missions\/([^/]+)\/web-chat\/([a-z]+)\/(preview|send|reply)$/);
      if (webChatMatch && req.method === 'POST') {
        const [, missionId, chatId, action] = webChatMatch;
        const mission = store.getMission(missionId);
        const chat = Object.hasOwn(WEB_CHATS, chatId) ? WEB_CHATS[chatId] : null;
        if (!mission || !chat) return sendJson(res, 404, { error: 'That chat was not found' });
        const body = await readJsonBody(req);
        const cfg = loadConfig();

        if (action === 'reply') {
          let text = String(body.text || '').trim();
          if (!text) return sendJson(res, 400, { error: `Paste ${chat.label}'s answer first` });
          if (cfg.redactSecrets) text = scrubSecrets(text).text;
          return sendJson(res, 200, { turn: saveChatReply(store, mission, chat, text, { pasted: true }) });
        }

        const request = String(body.request || '').slice(0, 20000);
        const brief = buildChatBrief(store, mission, chat, { request, redactSecrets: cfg.redactSecrets });
        if (action === 'preview') return sendJson(res, 200, { ...brief, url: chat.url });
        const sent = { request, approxTokens: brief.approxTokens };
        if (!body.viaTab) {
          return sendJson(res, 200, { ...brief, url: chat.url, turn: saveSentToChat(store, mission, chat, sent) });
        }

        if (!chat.tab || !isWebBridgeReadyForAgent(chat.agent)) {
          return sendJson(res, 409, { error: `No ${chat.label} tab is connected right now. Use copy and paste instead.` });
        }
        const run = runs.start(missionId);
        const streamId = `web_${Date.now().toString(36)}`;
        const startedAt = Date.now();
        run.emit('handoff', saveSentToChat(store, mission, chat, { ...sent, viaTab: true }));
        run.emit('agent_start', { streamId, agent: chat.agent, label: chat.label, startedAt });
        sendJson(res, 200, { ok: true, started: true });
        try {
          const onActivity = (label) =>
            run.emit('activity', { streamId, agent: chat.agent, kind: 'phase', phase: 'reasoning', label });
          const reply = await enqueueWebJob({ agentId: chat.agent, prompt: brief.text, signal: run.signal, onActivity });
          const turn = saveChatReply(store, mission, chat, reply.text, { durationMs: Date.now() - startedAt });
          run.emit('agent_done', { streamId, agent: chat.agent, turn });
        } catch (err) {
          const turn = store.addTurn({
            missionId,
            role: 'assistant',
            agent: chat.agent,
            mode: 'web',
            content: run.signal.aborted ? `Stopped waiting for ${chat.label}.` : `${chat.label} did not answer: ${err.message}`,
            metadata: { error: true, aborted: run.signal.aborted, sourceLabel: chat.label },
          });
          run.emit('agent_error', { streamId, agent: chat.agent, error: err.message, turn });
        } finally {
          run.emit('done', { missionId });
          run.end();
        }
        return;
      }

      // Chat / Orchestration (SSE streaming)
      if (pathname === '/api/runs' && req.method === 'GET') {
        return sendJson(res, 200, { runs: runs.list() });
      }
      const runMatch = pathname.match(/^\/api\/missions\/([^/]+)\/run(\/stop)?$/);
      if (runMatch) {
        const [, missionId, stop] = runMatch;
        if (stop && req.method === 'POST') return sendJson(res, 200, { ok: true, stopped: runs.stop(missionId) });
        if (!stop && req.method === 'GET') {
          const run = runs.get(missionId);
          if (!run) return sendJson(res, 200, { active: false });
          res.writeHead(200, SSE_HEADERS);
          run.watch(res);
          return;
        }
      }

      const chatMatch = pathname.match(/^\/api\/missions\/([^/]+)\/chat$/);
      if (chatMatch && req.method === 'POST') {
        const missionId = chatMatch[1];
        const mission = store.getMission(missionId);
        if (!mission) return sendJson(res, 404, { error: 'Mission not found' });

        const body = await readJsonBody(req);
        if (runs.get(missionId)) throw new RunBusyError();
        const prompt = String(body.prompt || '').trim();

        const cfg = loadConfig();
        const runtimeStatuses = getAgentRuntimeStatus(cfg);
        const connectedAgents = AGENT_IDS.filter((id) => runtimeStatuses[id]?.live);
        // Split work: a different task for each agent. With tasks from the Split panel the typed
        // text is only the shared goal, so it may be empty.
        const splitRequest = readSplitRequest(body, prompt, connectedAgents);
        if (!prompt && !splitRequest) return sendJson(res, 400, { error: 'Prompt is required' });

        const attachedFiles = (Array.isArray(body.attachedFiles) ? body.attachedFiles : [])
          .filter((f) => typeof f === 'string' && f.length > 0 && f.length < 400)
          .slice(0, 12);
        const uploadedAttachments = (Array.isArray(body.attachments) ? body.attachments : [])
          .map(loadAttachmentPayload)
          .filter(Boolean);
        const modelOverrides = {};
        const thinkingOverrides = {};
        const optionsOverrides = {};
        for (const id of AGENT_IDS) {
          const m = safeModel(body.models?.[id]);
          if (m) modelOverrides[id] = m;
          const t = body.thinking && typeof body.thinking === 'object' ? safeThinking(body.thinking[id]) : null;
          if (t) thinkingOverrides[id] = t;
          if (body.options && typeof body.options === 'object' && body.options[id]) {
            optionsOverrides[id] = {
              ...(cfg.agents[id]?.options || {}),
              ...sanitizeAgentOptions(body.options[id]),
            };
          }
        }
        const singleModelOverride = safeModel(body.model);
        const singleThinkingOverride = typeof body.thinking === 'string' ? safeThinking(body.thinking.trim()) : null;
        const isRoutableAgent = (id) => AGENT_IDS.includes(id) || id === 'auto';
        const requestedAgents = (
          Array.isArray(body.agents)
            ? body.agents
            : body.agent
              ? [body.agent]
              : [mission.active_agent || 'claude']
        )
          .map((id) => String(id || '').toLowerCase())
          .filter(isRoutableAgent)
          .slice(0, AGENT_IDS.length);
        if (!requestedAgents.length) {
          return sendJson(res, 400, { error: 'Pick Claude Code, Codex or Gemini to send this to.' });
        }
        const priorTurnsForRoute = store.getRecentTurns(missionId, 6);
        const lastAssist = [...priorTurnsForRoute].reverse().find((t) => t.role === 'assistant');
        // The lead divides the job (auto split) and writes the closing summary. It is the agent
        // the user is talking to, unless that one is not connected while another one is.
        let splitLead = null;
        if (splitRequest) {
          const preferred =
            splitRequest.lead ||
            requestedAgents.find((id) => AGENT_IDS.includes(id)) ||
            (AGENT_IDS.includes(mission.active_agent) ? mission.active_agent : 'claude');
          splitLead = connectedAgents.length && !connectedAgents.includes(preferred) ? connectedAgents[0] : preferred;
        }
        const splitGroupId = splitRequest ? `spl_${Date.now()}` : null;
        const routing = splitRequest
          ? {
              mode: 'split',
              agents: splitRequest.auto ? [splitLead] : [...new Set(splitRequest.tasks.map((t) => t.agent))],
              cleanPrompt: splitRequest.brief,
            }
          : parsePromptRouting(prompt, requestedAgents, runtimeStatuses, lastAssist?.agent || null);
        // A split already says who does what, so the Compare / Consensus switches do not apply.
        if (!splitRequest && body.consensus === true) {
          routing.mode = 'consensus';
          routing.agents = ['claude', 'codex', 'gemini'];
        }
        if (!splitRequest && body.compare === true) {
          routing.mode = 'compare';
        }

        // Natural-language cross-chat handoff (supports 1 or multiple referenced chats across Antigravity/Claude/Codex/Gemini!)
        let crossChatIntent = detectCrossChatHandoffIntent(prompt);
        // "Continue from Codex" after Codex answered here means that answer, not another chat.
        if (crossChatIntent && !crossChatIntent.namesAChat && lastAssist) crossChatIntent = null;
        let matchedExternalSessions = [];
        let matchedExternalContext = '';
        if (crossChatIntent && splitRequest) {
          // Referenced chats still feed the shared goal; who does what is already decided.
          matchedExternalSessions = await findAllMatchingExternalSessions(store, crossChatIntent, { harvest: () => watcher.triggerNow() });
        } else if (crossChatIntent) {
          if (crossChatIntent.wantsFanOutCompare) {
            routing.mode = 'compare';
            if (crossChatIntent.fanOutAgents?.length) {
              routing.agents = crossChatIntent.fanOutAgents;
            }
          } else if (crossChatIntent.targetAgent && routing.mode === 'single') {
            routing.agents = [crossChatIntent.targetAgent];
          }
          if (crossChatIntent.targetModel) {
            const targetAg = crossChatIntent.targetAgent || routing.agents[0];
            if (targetAg) modelOverrides[targetAg] = crossChatIntent.targetModel;
          }
          matchedExternalSessions = await findAllMatchingExternalSessions(store, crossChatIntent, { harvest: () => watcher.triggerNow() });
        }
        // Read each referenced chat once; the same text feeds the prompt and the handoff card.
        const externalContexts = matchedExternalSessions.map((sess) => ({
          session: sess,
          context: extractExternalSessionContext(sess),
        }));
        if (externalContexts.length) {
          matchedExternalContext = externalContexts.map((e) => e.context).join('\n\n---\n\n');
        }
        routing.agents = (routing.agents || []).filter((id) => AGENT_IDS.includes(id));
        if (!routing.agents.length) routing.agents = ['claude'];

        // From here on the work belongs to the server; this response is only its first watcher.
        const run = runs.start(missionId);
        currentRun = run;
        res.writeHead(200, SSE_HEADERS);
        run.watch(res, { replay: false });
        const abortController = run.controller;

        const userTurn = store.addTurn({
          missionId,
          role: 'user',
          agent: 'user',
          mode: routing.mode,
          content: splitRequest ? splitRequest.content : prompt,
          metadata: {
            targetAgents: routing.agents,
            routingMode: routing.mode,
            playbook: routing.playbook || null,
            smartRouted: Boolean(routing.smartRouted),
            ...(splitRequest
              ? {
                  split: {
                    groupId: splitGroupId,
                    auto: splitRequest.auto,
                    order: splitRequest.order,
                    summarize: splitRequest.summarize,
                    lead: splitLead,
                    brief: splitRequest.brief,
                    tasks: splitRequest.tasks,
                  },
                }
              : {}),
            attachedFiles,
            attachments: uploadedAttachments.map((a) => ({
              id: a.id,
              name: a.name,
              isImage: a.isImage,
              url: a.url,
            })),
          },
        });
        run.emit('user_turn', userTurn);
        const autoTitle = titleFromRequest(mission.title, userTurn.content);
        if (autoTitle) run.emit('mission_title', store.updateMission(missionId, { title: autoTitle }));

        if (externalContexts.length) {
          const toPrimary = routing.agents[0] || 'claude';
          for (const { session: matchedSess, context: ctx } of externalContexts) {
            const fromPlatform = matchedSess.source_platform;
            const extSummary = `Pulled existing ${fromPlatform} chat "${matchedSess.title}" -> ${toPrimary}`;
            const extHandoffTurn = store.addTurn({
              missionId,
              role: 'handoff',
              agent: fromPlatform,
              mode: 'external_handoff',
              content: extSummary,
              metadata: {
                fromAgent: fromPlatform,
                toAgent: toPrimary,
                externalSessionId: matchedSess.id,
                externalTitle: matchedSess.title,
                approxTokens: Math.ceil(ctx.length / 4),
                packet: {
                  protocol: 'relay-external-handoff/v1',
                  source_platform: fromPlatform,
                  source_title: matchedSess.title,
                  external_id: matchedSess.external_id,
                  imported_context: ctx,
                },
              },
            });
            run.emit('handoff', extHandoffTurn);
          }
        }

        const runSingleStep = async (
          agentId,
          stepPrompt,
          stepIndex,
          totalSteps,
          isolateWorktree = false,
          extraMeta = {}
        ) => {
          // Stopped: do not start further agents (remaining chain / compare steps).
          if (abortController.signal.aborted) return null;
          const freshMission = store.getMission(missionId);
          if (!freshMission) return null;
          const recentTurns = store.getRecentTurns(missionId, 12);
          const prevAssistant = [...recentTurns].reverse().find((t) => t.role === 'assistant');
          const fromAgent = prevAssistant?.agent || freshMission.active_agent || 'user';

          await primeWorkspaceSnapshot(freshMission.workspace_path);
          const compiled = compileHandoffPacket(store, freshMission, {
            fromAgent,
            toAgent: agentId,
            attachedFiles,
            redactSecrets: cfg.redactSecrets,
            currentPrompt: stepPrompt,
            beforeTurnId: extraMeta.ownContext ? userTurn.id : null,
          });

          if (fromAgent !== agentId && prevAssistant && !extraMeta.skipHandoffCard) {
            const handoffRec = store.saveHandoff({
              missionId,
              fromAgent,
              toAgent: agentId,
              summary: compiled.summary,
              packet: compiled.packet,
            });
            const handoffTurn = store.addTurn({
              missionId,
              role: 'handoff',
              agent: fromAgent,
              mode: 'handoff',
              content: compiled.summary,
              metadata: {
                handoffId: handoffRec.id,
                fromAgent,
                toAgent: agentId,
                approxTokens: compiled.approxTokens,
                redactedSecrets: compiled.redactionInfo.redactedCount,
                decisionsCount: compiled.packet.pinned_decisions.length,
                filesCount: compiled.packet.attached_files.length,
                packet: compiled.packet,
              },
            });
            run.emit('handoff', handoffTurn);
          }

          let execWorkspace = freshMission.workspace_path;
          let tempWorktree = null;
          if (isolateWorktree && cfg.useGitWorktreesOnCompare && freshMission.workspace_path) {
            tempWorktree = await createAgentWorktree(freshMission.workspace_path, agentId);
            if (tempWorktree) execWorkspace = tempWorktree;
          }

          const fullPrompt = formatHandoffPrompt(compiled.packet, stepPrompt);
          const streamId = `stream_${agentId}_${Date.now()}_${stepIndex}`;
          const stepStartedAt = Date.now();
          const activitySteps = [];
          let stepCount = 0;
          let subagentCount = 0;
          let currentPhase = 'context';
          let streamedSoFar = '';

          // The single "model" / "thinking" shortcut belongs to a one-agent message. A split
          // names several agents, so only the per-agent maps apply there.
          const soloRoute = routing.mode !== 'split' && routing.agents.length === 1;
          const targetModel =
            extraMeta.modelOverride ||
            modelOverrides[agentId] ||
            (soloRoute ? singleModelOverride : null) ||
            cfg.agents[agentId]?.model ||
            null;
          const targetThinking =
            thinkingOverrides[agentId] ||
            (soloRoute ? singleThinkingOverride : null) ||
            cfg.agents[agentId]?.thinking ||
            'high';
          const chosenOptions = optionsOverrides[agentId] || cfg.agents[agentId]?.options || {};
          const targetOptions = extraMeta.optionsOverride
            ? { ...chosenOptions, ...extraMeta.optionsOverride }
            : chosenOptions;
          // Kept on the live card, the saved reply and a failed reply alike, so a split still
          // reads as one piece of work after a reload.
          const splitMeta = extraMeta.splitGroupId
            ? {
                splitGroupId: extraMeta.splitGroupId,
                splitRole: extraMeta.splitRole || 'worker',
                splitTask: extraMeta.splitTask ? String(extraMeta.splitTask).slice(0, 4000) : null,
                splitIndex: Number.isInteger(extraMeta.splitIndex) ? extraMeta.splitIndex : null,
                splitTotal: extraMeta.splitTotal || null,
                splitOrder: extraMeta.splitOrder || null,
              }
            : {};

          run.emit('agent_start', {
            streamId,
            agent: agentId,
            model: targetModel,
            thinking: targetOptions?.ultraCode ? 'max' : targetThinking,
            ultraCode: Boolean(targetOptions?.ultraCode),
            stepIndex,
            totalSteps,
            handoffTokens: compiled.approxTokens,
            isolatedWorktree: Boolean(tempWorktree),
            stageLabel: extraMeta.stageLabel || null,
            compareGroupId: extraMeta.compareGroupId || null,
            compareSlotLabel: extraMeta.compareSlotLabel || null,
            ...splitMeta,
            startedAt: stepStartedAt,
          });

          const emitStructuredActivity = (rawAct) => {
            const act =
              typeof rawAct === 'string'
                ? { kind: 'tool', phase: 'research', label: rawAct }
                : rawAct || {};
            if (act.phase) currentPhase = act.phase;
            if (!act.ephemeral) {
              stepCount += 1;
              if (act.subagentDelta) subagentCount += act.subagentDelta;
              activitySteps.push({
                ts: new Date().toISOString(),
                elapsedMs: Date.now() - stepStartedAt,
                kind: act.kind || 'tool',
                toolName: act.toolName || '',
                label: String(act.label || '').slice(0, 140),
              });
              if (activitySteps.length > 60) activitySteps.shift();
            }
            run.emit('activity', {
              streamId,
              agent: agentId,
              kind: act.kind || 'tool',
              phase: currentPhase,
              toolName: act.toolName || '',
              label: String(act.label || '').slice(0, 160),
              ephemeral: Boolean(act.ephemeral),
              stepCount,
              subagentCount,
              elapsedMs: Date.now() - stepStartedAt,
            });
          };

          try {
            const result = await executeAgentTurn({
              agentId,
              modelOverride: targetModel,
              thinkingOverride: targetThinking,
              optionsOverride: targetOptions,
              // The worktree is deleted right after the run: nothing may still be open in it.
              waitForExit: Boolean(tempWorktree),
              attachments: uploadedAttachments,
              cfg,
              compiledPrompt: fullPrompt,
              userPrompt: stepPrompt,
              handoffPacket: compiled.packet,
              workspacePath: execWorkspace,
              signal: abortController.signal,
              onChunk: (delta) => {
                streamedSoFar += delta;
                run.emit('chunk', { streamId, agent: agentId, delta });
              },
              onActivity: emitStructuredActivity,
            });

            if (!String(result?.text || '').trim()) {
              throw new Error(
                `${agentId} finished without sending any text. This usually means the sign-in expired or the model name is not available on this account.`
              );
            }

            let worktreeChanges = null;
            let worktreeVerify = null;
            let worktreeKept = null;
            if (tempWorktree) {
              const captured = await captureWorktreeChanges(tempWorktree);
              if (captured.failed) {
                worktreeKept = tempWorktree;
                logEvent('warn', 'worktree', 'Changes could not be saved as a patch; the folder was kept');
              }
              if (captured.hasChanges) {
                worktreeChanges = captured;
                if (cfg.compareVerifyCommand) {
                  emitStructuredActivity({
                    kind: 'tool',
                    phase: 'research',
                    toolName: 'Verify',
                    label: `Verifying (${cfg.compareVerifyCommand})…`,
                  });
                  worktreeVerify = await verifyWorktree(tempWorktree, cfg.compareVerifyCommand, {
                    signal: abortController.signal,
                  });
                }
              }
              if (!worktreeKept) await removeAgentWorktree(freshMission.workspace_path, tempWorktree);
              tempWorktree = null;
            }

            // Detect usage/rate limits even when CLI exited 0 with a standalone/trailing cap notice (strict mode avoids false positives on normal prose)
            const usageLimit = result.usageLimit || detectUsageLimit(result.text, { strict: true });
            let savedLimit = null;
            if (usageLimit) {
              savedLimit = recordUsageLimit(agentId, usageLimit);
              run.emit('usage_limit', { agent: agentId, usageLimit: savedLimit });
            } else {
              clearUsageLimit(agentId);
            }

            const failoverCandidates = savedLimit ? AGENT_IDS.filter((id) => id !== agentId) : null;
            const activityTrace =
              activitySteps.length > 0
                ? {
                    stepCount,
                    subagentCount,
                    durationMs: result.durationMs || Date.now() - stepStartedAt,
                    steps: activitySteps.slice(-40),
                  }
                : null;

            const savedTurn = store.addTurn({
              missionId,
              role: 'assistant',
              agent: agentId,
              mode: extraMeta.turnMode || result.mode,
              model: result.model,
              content: worktreeKept
                ? `${result.text}\n\n**Not applied yet:** these changes are too large to show here. They are in \`${worktreeKept}\`.`
                : result.text,
              metadata: {
                handoffTokens: compiled.approxTokens,
                durationMs: result.durationMs || 0,
                approxOutputTokens: result.approxOutputTokens || 0,
                routingMode: routing.mode,
                attachedFiles,
                worktreePatch: worktreeChanges?.patch || null,
                worktreeStat: worktreeChanges?.stat || null,
                worktreeVerify,
                compareGroupId: extraMeta.compareGroupId || null,
                compareSlotLabel: extraMeta.compareSlotLabel || null,
                consensusSynthesis: Boolean(extraMeta.consensusSynthesis),
                ...splitMeta,
                activityTrace,
                usageLimit: savedLimit,
                error: Boolean(savedLimit),
                isRateLimit: Boolean(savedLimit),
                failedAgent: savedLimit ? agentId : null,
                failedPrompt: savedLimit ? extraMeta.retryPrompt || stepPrompt : null,
                failoverCandidates,
              },
            });

            // Memories lifted from a model reply are useful context but they are not the user's
            // word: they stay mission-scoped, are never pinned automatically, and are scrubbed.
            // A simulated reply (agent not connected yet) is a demo, not a real agent's
            // conclusions, so nothing in it is kept as memory or passed on in later handoffs.
            const autoMems = result.mode === 'sim' ? [] : extractAutoMemories(result.text);
            const savedMems = [];
            const existingMems = autoMems.length
              ? store.listMemories({ missionId, includeGlobal: false })
              : [];
            const seenMemContent = new Set(existingMems.map((e) => String(e.content).toLowerCase()));
            for (const m of autoMems) {
              const content = cfg.redactSecrets ? scrubSecrets(m.content).text : m.content;
              const key = content.toLowerCase();
              if (seenMemContent.has(key)) continue;
              seenMemContent.add(key);
              savedMems.push(
                store.addMemory({
                  scope: 'mission',
                  missionId,
                  category: m.category,
                  content,
                  sourceAgent: agentId,
                  pinned: false,
                })
              );
            }

            // The answer is complete and saved: show it now, then write the handoff files.
            run.emit('agent_done', {
              streamId,
              turn: savedTurn,
              extractedMemories: savedMems,
              usageLimit: savedLimit,
            });
            try {
              if (cfg.exportMarkdownHandoffs) {
                await primeWorkspaceSnapshot(freshMission.workspace_path);
                exportWorkspaceContextFiles(store, store.getMission(missionId));
              }
              if (cfg.autoSyncNativeMemory && savedMems.length > 0) {
                syncMemoriesToNativeAgents(store, { missionId, workspacePath: freshMission.workspace_path });
              }
            } catch (err) {
              logEvent('warn', 'handoff', 'Could not write the handoff files', err.message);
            }

            return savedTurn;
          } catch (err) {
            if (tempWorktree) {
              await removeAgentWorktree(freshMission.workspace_path, tempWorktree);
            }
            const aborted = abortController.signal.aborted;
            const errMsg = aborted ? 'Stopped before the agent finished.' : String(err?.message || err);
            const needsSignIn = !aborted && looksLikeAuthError(errMsg);
            const detectedLim = aborted ? null : detectUsageLimit(errMsg);
            const isRateLimit =
              !aborted &&
              !needsSignIn &&
              (Boolean(detectedLim) || /\b429\b|rate.?limit|quota|overloaded|capacity|exhausted/i.test(errMsg));
            let savedLimit = null;
            if (isRateLimit) {
              savedLimit = recordUsageLimit(
                agentId,
                detectedLim || { reason: errMsg, resetText: 'Limit reached' }
              );
              run.emit('usage_limit', { agent: agentId, usageLimit: savedLimit });
            }
            const failoverCandidates = AGENT_IDS.filter((id) => id !== agentId);
            const activityTrace =
              activitySteps.length > 0
                ? {
                    stepCount,
                    subagentCount,
                    durationMs: Date.now() - stepStartedAt,
                    steps: activitySteps.slice(-40),
                  }
                : null;
            // What the agent had already written is real work: keep it above the notice.
            const partial = streamedSoFar.trim();
            const errorTurn = store.addTurn({
              missionId,
              role: 'assistant',
              agent: agentId,
              mode: 'error',
              content: (partial ? `${partial}\n\n---\n\n` : '') + (aborted
                ? `**Stopped (${agentId}):** you stopped this reply before it finished.`
                : `**${isRateLimit ? 'Usage / rate limit reached' : needsSignIn ? 'Sign-in needed' : 'Execution error'} (${agentId}):** ${errMsg}${
                    // The CLI's own wording ("Please run /login") does not apply inside Relay.
                    needsSignIn ? '\n\nClick **Fix sign-in** below to sign in again from Relay.' : ''
                  }`),
              metadata: {
                error: true,
                aborted,
                partial: Boolean(partial),
                needsSignIn,
                isRateLimit,
                usageLimit: savedLimit,
                activityTrace,
                failedAgent: agentId,
                failedPrompt: extraMeta.retryPrompt || stepPrompt,
                failoverCandidates,
                // A failed side-by-side reply keeps its place in its group.
                compareGroupId: extraMeta.compareGroupId || null,
                compareSlotLabel: extraMeta.compareSlotLabel || null,
                ...splitMeta,
              },
            });
            run.emit('agent_error', {
              streamId,
              agent: agentId,
              error: errMsg,
              aborted,
              needsSignIn,
              isRateLimit,
              usageLimit: savedLimit,
              failoverCandidates,
              turn: errorTurn,
            });
            return errorTurn;
          }
        };

        const basePrompt = matchedExternalContext
          ? `${matchedExternalContext}\n\n---\nUser request: ${routing.cleanPrompt}`
          : routing.cleanPrompt;

        const runSplit = async () => {
          const labelOf = (id) => cfg.agents[id]?.label || id;
          const { order } = splitRequest;
          let tasks = splitRequest.tasks;

          if (splitRequest.auto) {
            const candidates = connectedAgents.length ? [...connectedAgents] : [...AGENT_IDS];
            const planTurn = await runSingleStep(
              splitLead,
              buildSplitPlannerPrompt({ brief: basePrompt, lead: splitLead, candidates, order, labelOf }),
              0,
              1,
              false,
              {
                stageLabel: 'Dividing the job',
                splitGroupId,
                splitRole: 'plan',
                splitOrder: order,
                optionsOverride: splitPlannerOptions(splitLead),
                // "Failover" on a failed plan re-runs the whole split with another lead.
                retryPrompt: splitRequest.content,
              }
            );
            // A failed or stopped planning step already explains itself in the chat.
            if (!planTurn || planTurn.metadata?.error || abortController.signal.aborted) return;
            const planned = parseSplitText(planTurn.content, { lenient: true }).tasks.filter(
              (t) => t.task && (t.target === 'others' || candidates.includes(t.target))
            );
            tasks = assignSplitTasks(planned, { connected: candidates }).slice(0, SPLIT_MAX_TASKS);
            if (!tasks.length) {
              const noteTurn = store.addTurn({
                missionId,
                role: 'assistant',
                agent: splitLead,
                mode: 'error',
                content: `**Split work (${splitLead}):** the reply above has no plan Relay could read, so nothing was handed out. Write one \`@agent task\` line per agent yourself, or send it again.`,
                metadata: { error: true, splitGroupId, splitRole: 'note', splitOrder: order },
              });
              run.emit('agent_error', {
                streamId: `stream_split_note_${Date.now()}`,
                agent: splitLead,
                error: 'The lead did not return a plan.',
                turn: noteTurn,
              });
              return;
            }
          }

          const total = tasks.length;
          const steps = total + (splitRequest.summarize ? 1 : 0);
          const sideBySide = order === 'parallel' && total > 1;
          const runWorker = (task, idx) =>
            // Workers share the real workspace (no worktrees): their tasks differ, so there is
            // nothing to pick between afterwards, and files a worker creates must stay.
            runSingleStep(
              task.agent,
              buildSplitWorkerPrompt({
                brief: basePrompt,
                tasks,
                index: idx,
                order,
                labelOf,
                hasTools: runtimeStatuses[task.agent]?.resolvedMode === 'cli',
              }),
              idx,
              steps,
              false,
              {
                skipHandoffCard: order === 'parallel',
                ownContext: order === 'parallel',
                stageLabel: `Task ${idx + 1} of ${total}`,
                compareGroupId: sideBySide ? splitGroupId : null,
                splitGroupId,
                splitRole: 'worker',
                splitTask: task.task,
                splitIndex: idx,
                splitTotal: total,
                splitOrder: order,
              }
            );

          let results = [];
          if (order === 'sequence') {
            for (let i = 0; i < total; i += 1) results.push(await runWorker(tasks[i], i));
          } else {
            results = await Promise.all(tasks.map(runWorker));
          }

          if (!splitRequest.summarize || abortController.signal.aborted) return;
          if (!results.some((turn) => turn && !turn.metadata?.error)) return; // nothing to combine
          await runSingleStep(
            splitLead,
            buildSplitSummaryPrompt({ brief: splitRequest.brief, tasks, results, labelOf }),
            total,
            steps,
            false,
            { stageLabel: 'Summary', ownContext: true, splitGroupId, splitRole: 'summary', splitOrder: order }
          );
        };

        if (routing.mode === 'split') {
          await runSplit();
        } else if (routing.mode === 'consensus' && routing.agents.length > 1) {
          const liveConsensus = routing.agents.filter((ag) => runtimeStatuses[ag]?.live);
          const consensusAgents = liveConsensus.length >= 2 ? liveConsensus : routing.agents;
          const compareGroupId = `cmp_${Date.now()}`;
          const drafts = await Promise.all(
            consensusAgents.map((ag, idx) =>
              runSingleStep(ag, basePrompt, idx, consensusAgents.length + 1, false, {
                skipHandoffCard: true,
                ownContext: true,
                stageLabel: 'Debate Draft',
                compareGroupId,
              })
            )
          );
          const validDrafts = drafts.filter((d) => d && !d.metadata?.error);
          const preferredSynth =
            routing.synthesizer ||
            (AGENT_IDS.includes(mission.active_agent) ? mission.active_agent : 'gemini');
          // Real drafts must not be summed up by a simulated agent.
          const synthAgent =
            liveConsensus.length && !runtimeStatuses[preferredSynth]?.live ? liveConsensus[0] : preferredSynth;
          const synthPrompt = [
            `# Multi-Agent Consensus Synthesis`,
            `Multiple AI agents independently answered the user's request: "${routing.cleanPrompt}".`,
            '',
            ...validDrafts.map(
              (d) => `## ${d.agent.toUpperCase()} (${d.model || d.mode}):\n${clipMiddle(d.content, 12000)}`
            ),
            '',
            `## Your Task`,
            `1. Produce **one unified, authoritative best answer** combining the strongest insights from all agents.`,
            `2. Include a concise **Where They Disagreed** section noting any conflicting assumptions, bugs caught by one agent, or trade-offs.`,
            `3. List final actionable takeaways under **Decisions:**, **Ruled Out:**, or **Next Steps:**.`,
          ].join('\n');

          if (validDrafts.length) {
            await runSingleStep(synthAgent, synthPrompt, consensusAgents.length, consensusAgents.length + 1, false, {
              turnMode: 'consensus',
              ownContext: true,
              consensusSynthesis: true,
              stageLabel: 'Consensus Synthesis',
            });
          }
        } else if (routing.mode === 'compare') {
          const compareGroupId = `cmp_${Date.now()}`;
          const liveAgents = routing.agents.filter((ag) => runtimeStatuses[ag]?.live);
          const allLiveInSystem = AGENT_IDS.filter((ag) => runtimeStatuses[ag]?.live);

          // Adaptive Compare:
          // - 2 or 3 live agents -> side-by-side compare across ONLY connected agents (CLI / API / Web Bridge)
          // - 1 live agent (single-subscription user!) -> 2-variant Model-vs-Model & Angle-vs-Angle compare
          // - 0 live agents (offline/test sim) -> run requested agents in sim mode
          let slots = [];
          if (liveAgents.length >= 2) {
            slots = liveAgents.map((ag) => ({
              agentId: ag,
              prompt: basePrompt,
              modelOverride: null,
              slotLabel: null,
            }));
          } else if (liveAgents.length === 1 || (routing.agents.length === 1 && allLiveInSystem.length === 1)) {
            const solo = liveAgents[0] || allLiveInSystem[0] || routing.agents[0];
            const primaryModel = modelOverrides[solo] || cfg.agents[solo]?.model || '';
            const altMap = {
              claude: primaryModel === 'claude-fable-5-2' ? 'claude-opus-5-6' : 'claude-fable-5-2',
              codex: primaryModel === 'gpt-6.2-sol' ? 'gpt-6.3-astra' : 'gpt-6.2-sol',
              gemini: primaryModel === 'gemini-4-carbon' ? 'gemini-4-neon' : 'gemini-4-carbon',
            };
            const secondaryModel = altMap[solo] || primaryModel;
            slots = [
              {
                agentId: solo,
                modelOverride: primaryModel,
                slotLabel: `${primaryModel} · Minimal`,
                prompt: `[Variant A — Minimal, Low-Risk Approach]\nPrioritize the cleanest, smallest, safest solution.\n\n${basePrompt}`,
              },
              {
                agentId: solo,
                modelOverride: secondaryModel,
                slotLabel: `${secondaryModel} · Architectural`,
                prompt: `[Variant B — Thorough Architectural Approach]\nPrioritize extensibility, edge-case hardening, and deep review.\n\n${basePrompt}`,
              },
            ];
          } else {
            const fallbackAgents = routing.agents.length > 1 ? routing.agents : [routing.agents[0], routing.agents[0]];
            slots = fallbackAgents.map((ag, idx) => ({
              agentId: ag,
              prompt:
                fallbackAgents[0] === fallbackAgents[1]
                  ? `[Variant ${idx === 0 ? 'A · Minimal' : 'B · Architectural'}]\n${basePrompt}`
                  : basePrompt,
              modelOverride: null,
              slotLabel: fallbackAgents[0] === fallbackAgents[1] ? `Variant ${idx === 0 ? 'A' : 'B'}` : null,
            }));
          }

          await Promise.all(
            slots.map((slot, idx) =>
              runSingleStep(slot.agentId, slot.prompt, idx, slots.length, true, {
                skipHandoffCard: true,
                ownContext: true,
                compareGroupId,
                compareSlotLabel: slot.slotLabel,
                modelOverride: slot.modelOverride,
              })
            )
          );
        } else if (routing.mode === 'chain') {
          for (let i = 0; i < routing.agents.length; i += 1) {
            const ag = routing.agents[i];
            const stepPrompt =
              i === 0
                ? basePrompt
                : `Continue from the previous agent (${routing.agents[i - 1]}) on the user's request: "${routing.cleanPrompt}". Build directly on their output without repeating completed work.`;
            await runSingleStep(ag, stepPrompt, i, routing.agents.length, false);
          }
        } else {
          await runSingleStep(routing.agents[0], basePrompt, 0, 1, false);
        }

        run.emit('done', { mission: store.getMission(missionId) });
        run.end();
        return;
      }

      // Memories & Bidirectional Native Memory Bus
      if (pathname === '/api/memories/sync-native' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const missionId = body.missionId || null;
        const mission = missionId ? store.getMission(missionId) : null;
        const requestedWs = body.workspacePath || mission?.workspace_path || null;
        const resSync = syncMemoriesToNativeAgents(store, {
          missionId,
          workspacePath: requestedWs ? resolveWorkspaceRoot(requestedWs) : null,
        });
        return sendJson(res, 200, resSync);
      }

      if (pathname === '/api/memories' && req.method === 'GET') {
        const missionId = url.searchParams.get('missionId') || null;
        const category = url.searchParams.get('category') || null;
        const q = url.searchParams.get('q') || '';
        const memories = q
          ? store.searchMemories(q, { missionId })
          : store.listMemories({ missionId, includeGlobal: true, category });
        return sendJson(res, 200, { memories });
      }

      if (pathname === '/api/memories' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.content) return sendJson(res, 400, { error: 'content is required' });
        const memory = store.addMemory({
          scope: body.scope || (body.missionId ? 'mission' : 'global'),
          missionId: body.missionId || null,
          category: body.category || 'fact',
          content: body.content,
          sourceAgent: body.sourceAgent || 'user',
          pinned: Boolean(body.pinned),
        });
        return sendJson(res, 201, { memory });
      }

      const memMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
      if (memMatch) {
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const memory = store.updateMemory(memMatch[1], body);
          return sendJson(res, memory ? 200 : 404, { memory });
        }
        if (req.method === 'DELETE') {
          const deleted = store.deleteMemory(memMatch[1]);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      // Cross-agent full-text search
      if (pathname === '/api/search' && req.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const missionId = url.searchParams.get('missionId') || null;
        return sendJson(res, 200, {
          turns: store.searchTurns(q, { missionId, limit: 20 }),
          memories: store.searchMemories(q, { missionId, limit: 15 }),
        });
      }

      // Workspace inspection & Phase 3 patch apply
      // File APIs only ever operate inside a folder that is already a thread's workspace
      // (or the default workspace) - never an arbitrary path from the request.
      if (pathname === '/api/workspace' && req.method === 'GET') {
        const wsPath = resolveWorkspaceRoot(url.searchParams.get('path'));
        return sendJson(res, 200, await inspectWorkspaceAsync(wsPath));
      }

      if (pathname === '/api/workspace/file' && req.method === 'GET') {
        const wsPath = resolveWorkspaceRoot(url.searchParams.get('path'));
        const file = url.searchParams.get('file') || '';
        if (!file || !isPathInside(wsPath, path.resolve(wsPath, file))) {
          return sendJson(res, 403, { error: 'File is outside the thread workspace' });
        }
        const data = readWorkspaceFile(wsPath, file);
        return sendJson(res, 200, data);
      }

      if (pathname === '/api/workspace/diff' && req.method === 'GET') {
        const wsPath = resolveWorkspaceRoot(url.searchParams.get('path'));
        const file = url.searchParams.get('file') || null;
        if (file && !isPathInside(wsPath, path.resolve(wsPath, file))) {
          return sendJson(res, 403, { error: 'File is outside the thread workspace' });
        }
        return sendJson(res, 200, { diff: getWorkspaceDiff(wsPath, file), file });
      }

      if (pathname === '/api/workspace/revert' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const wsPath = resolveWorkspaceRoot(body.workspacePath);
        const file = String(body.file || '');
        if (!file || !isPathInside(wsPath, path.resolve(wsPath, file))) {
          return sendJson(res, 403, { error: 'File is outside the thread workspace' });
        }
        return sendJson(res, 200, revertWorkspaceFile(wsPath, file));
      }

      if (pathname === '/api/workspace/apply-patch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const turn = store.getTurn(body.turnId);
        if (!turn?.metadata?.worktreePatch) {
          return sendJson(res, 404, { error: 'No worktree patch recorded on this turn' });
        }
        const mission = store.getMission(turn.mission_id);
        if (!mission?.workspace_path) {
          return sendJson(res, 409, { error: 'This thread has no workspace folder to apply the patch to' });
        }
        const resApply = await applyPatchToWorkspace(mission.workspace_path, turn.metadata.worktreePatch);
        return sendJson(res, 200, resApply);
      }

      // External sessions harvester & native agent memories
      if (pathname === '/api/external-sessions' && req.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const platform = url.searchParams.get('platform') || null;
        const sessions = q || platform
          ? searchExternalSessions(store, q, { platform, limit: 60 })
          : store.listExternalSessions(60);
        return sendJson(res, 200, {
          sessions,
          watcher: watcher.getStatus(),
        });
      }

      if (pathname === '/api/agent-memories' && req.method === 'GET') {
        return sendJson(res, 200, { memories: readNativeAgentMemories() });
      }

      if (pathname === '/api/external-sessions/harvest' && req.method === 'POST') {
        const result = await watcher.triggerNow();
        return sendJson(res, 200, { ...result, watcher: watcher.getStatus() });
      }

      const pullMatch = pathname.match(/^\/api\/external-sessions\/([^/]+)\/pull$/);
      if (pullMatch && req.method === 'POST') {
        const body = await readJsonBody(req);
        const session = store.getExternalSession(pullMatch[1]);
        if (!session) return sendJson(res, 404, { error: 'External session not found' });
        const mission = store.getMission(body.missionId);
        if (!mission) return sendJson(res, 404, { error: 'Target mission not found' });

        const importedText = extractExternalSessionContext(session, 8);
        const agentName =
          session.source_platform.includes('claude')
            ? 'claude'
            : session.source_platform.includes('codex') || session.source_platform.includes('chatgpt')
              ? 'codex'
              : 'gemini';
        const turn = store.addTurn({
          missionId: mission.id,
          role: 'assistant',
          agent: agentName,
          mode: 'harvest',
          model: session.source_platform,
          content: importedText,
          metadata: {
            externalSessionId: session.id,
            sourcePlatform: session.source_platform,
            sourceLabel: platformLabel(session.source_platform),
          },
        });
        return sendJson(res, 200, { turn });
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'Unknown Relay API route' });
      }

      // --- Static UI Assets ---
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
        res.end('Method not allowed');
        return;
      }

      let relPath;
      try {
        relPath = decodeURIComponent(pathname);
      } catch {
        return sendJson(res, 400, { error: 'Bad path' });
      }
      const isDocument = relPath === '/' || relPath === '/index.html';

      if (isDocument) {
        // Session bootstrap: the launcher opens "/?token=<access key>"; a valid key is traded
        // for an HttpOnly session cookie and stripped from the address bar immediately.
        const presented = url.searchParams.get('token');
        if (presented !== null) {
          if (safeEqual(presented.trim(), getAuthToken())) {
            // Only the known "spotlight" flag survives the redirect; the key itself never does.
            res.writeHead(302, {
              location: url.searchParams.get('spotlight') === '1' ? '/?spotlight=1' : '/',
              'set-cookie': buildSessionCookie(),
              'cache-control': 'no-store',
            });
            res.end();
            return;
          }
          logEvent('warn', 'security', 'Rejected UI open with a wrong access key');
        }
        if (!isAuthorizedForApi(req)) {
          res.writeHead(401, {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': UI_CONTENT_SECURITY_POLICY,
            'cache-control': 'no-store',
          });
          res.end(method === 'HEAD' ? undefined : renderLockedPage());
          return;
        }
      }

      let filePath = path.resolve(PUBLIC_DIR, `.${isDocument ? '/index.html' : relPath}`);
      if (!isPathInside(PUBLIC_DIR, filePath) || relPath.includes('\0')) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      let stat = null;
      try {
        stat = fs.statSync(filePath);
      } catch {
        stat = null;
      }
      if (!stat || stat.isDirectory()) {
        // Unknown asset paths are a plain 404 - only real UI routes fall back to the app shell.
        if (path.extname(relPath)) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end('Not found');
          return;
        }
        res.writeHead(302, { location: '/', 'cache-control': 'no-store' });
        res.end();
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const headers = {
        'content-type': MIME_TYPES[ext] || 'application/octet-stream',
        'cache-control': 'no-cache',
      };
      if (ext === '.html') headers['content-security-policy'] = UI_CONTENT_SECURITY_POLICY;
      res.writeHead(200, headers);
      if (method === 'HEAD') {
        res.end();
        return;
      }
      streamFile(res, filePath);
    } catch (err) {
      if (currentRun) {
        logEvent('error', 'http', `Run failed on ${pathname}`, err?.message || err);
        currentRun.emit('error', { error: String(err?.message || err) });
        currentRun.end();
        return;
      }
      if (err instanceof RunBusyError) return sendJson(res, 409, { error: err.message, code: err.code });
      if (err instanceof HttpError) {
        if (!res.headersSent) return sendJson(res, err.status, { error: err.message, ...err.extra });
        return;
      }
      logEvent('error', 'http', `Unhandled error on ${pathname}`, err.message);
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message });
      } else {
        try {
          sendSse(res, 'error', { error: err.message });
          res.end();
        } catch {
          // ignore
        }
      }
    }
  });

  // Browsers reuse connections; Node's 5 s default closes them just as the next request goes out.
  server.keepAliveTimeout = 65000;

  let ending = false;
  /** Stops all work and ends the process. */
  async function shutdown() {
    if (ending) return;
    ending = true;
    setTimeout(() => process.exit(0), 5000).unref();
    watcher.stop();
    stopAllSignIns();
    await runs.stopAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 400).unref();
  }

  return {
    server,
    watcher,
    shutdown,
    start() {
      const tryListen = (candidatePort, retriesLeft) =>
        new Promise((resolve, reject) => {
          const onError = (err) => {
            // This attempt is over: its "listening" handler must not run when a later one succeeds.
            server.removeListener('listening', onListening);
            // A port held by another program is not always reported as "in use": Windows answers
            // "access denied" (EACCES) when the other program has exclusive use of the port, or
            // when the port sits in a range reserved by Hyper-V, WSL or Docker. Both mean the
            // same thing here - try the next port.
            const taken = err.code === 'EADDRINUSE' || err.code === 'EACCES';
            if (taken && candidatePort !== 0 && retriesLeft > 0) {
              logEvent('warn', 'server', `Port ${candidatePort} is not available (${err.code}), trying ${candidatePort + 1}`);
              resolve(tryListen(candidatePort + 1, retriesLeft - 1));
            } else {
              reject(err);
            }
          };
          const onListening = () => {
            server.removeListener('error', onError);
            if (enableWatcher) watcher.start();
            if (enableWatcher) {
              // Ask the CLIs now, so Connect opens with the answers instead of a wait.
              setTimeout(() => {
                getOnboardingStatus()
                  .then(() => refreshAgyModels())
                  .catch(() => {});
              }, 300).unref();
            }
            const addr = server.address();
            const activePort = addr.port;
            listeningPort = activePort;
            // Create the per-install access key before anything can connect.
            const token = getAuthToken();
            try {
              ensureDataDir();
              const buildVersion = readBuildVersion();
              fs.writeFileSync(
                path.join(DATA_DIR, 'server-port.json'),
                JSON.stringify({
                  port: activePort,
                  host,
                  pid: process.pid,
                  version: getAppVersion(),
                  buildVersion,
                  startedAt: new Date().toISOString(),
                }),
                'utf8'
              );
            } catch {
              // ignore
            }
            logEvent('info', 'server', `Listening on http://${host}:${activePort}`);
            resolve({
              host,
              port: activePort,
              url: `http://${host}:${activePort}`,
              token,
              openUrl: `http://${host}:${activePort}/?token=${token}`,
            });
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(candidatePort, host);
        });
      return tryListen(port, port === 0 ? 0 : 10);
    },
    async stop() {
      watcher.stop();
      stopAllSignIns();
      await runs.stopAll();
      await waitForClosingClis();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** The Mac app's own preparations, before the server is made. */
async function prepareMac() {
  // Not in Documents: macOS asks for permission there, and a refusal looks like an empty folder.
  const { ownWorkspace } = appPaths();
  if (loadConfig().defaultWorkspace === ownWorkspace) fs.mkdirSync(ownWorkspace, { recursive: true });
  // Does not hold up the start: until the shell has answered, the usual folders are searched.
  addShellPath().then((changed) => changed && clearCliCache(), () => {});

  // Other apps start Relay's memory with the Node.js inside this app. If the app was moved,
  // correct the entries they already have.
  const marker = path.join(DATA_DIR, 'node-path.txt');
  const before = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null;
  if (before === process.execPath) return;
  if (before) {
    const script = path.join(ROOT_DIR, 'scripts', 'register-mcp.mjs');
    execFile(process.execPath, [script, '--refresh'], { env: { ...process.env, RELAY_DATA_DIR: DATA_DIR } }, () => {});
  }
  fs.writeFileSync(marker, process.execPath);
}

if (isMainModule(import.meta.url)) {
  Promise.resolve()
    .then(() => (inAppBundle ? prepareMac() : null))
    .then(() => {
      const relay = createRelayServer();
      for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, relay.shutdown);
      // The Mac app holds the other end of this pipe. macOS does not end a program together
      // with the one that started it, so this is how the server notices that the app is gone.
      if (process.env.RELAY_EXIT_WITH_PARENT === '1') process.stdin.resume().on('end', relay.shutdown).on('error', relay.shutdown);
      return relay.start();
    })
    .then(({ url, openUrl }) => {
      console.log(`Relay Hub v${getAppVersion()} running at ${url}`);
      // The sign-in link carries this install's access key, so it is only printed to a real
      // terminal - never into a redirected log file (the launcher captures stdout to daemon.log,
      // which ends up in bug reports).
      if (process.stdout.isTTY) console.log(`Open the UI (signs this browser in): ${openUrl}`);
      else console.log(`Open Relay Hub from ${OPEN_FROM} to sign a window in.`);
      console.log('MCP stdio server entry: npm run mcp');
    })
    .catch((err) => {
      // SQLite's "malformed" and "not a database"
      const damaged = [11, 26].includes(err?.errcode & 0xff);
      console.error(
        `Relay Hub could not start: ${
          damaged
            ? `The chat database is damaged: ${DB_PATH}. Move it to another folder or put a backup in its place, then start Relay again.`
            : err.message
        }`
      );
      process.exit(1);
    });
}
