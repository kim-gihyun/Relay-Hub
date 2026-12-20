import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AGENT_IDS,
  DATA_DIR,
  DB_PATH,
  DEFAULT_HOST,
  DEFAULT_PORT,
  PUBLIC_DIR,
  clearCliCache,
  ensureDataDir,
  getAgentRuntimeStatus,
  getMcpInstallSnippets,
  loadConfig,
  refreshLiveProviderModels,
  sanitizeConfigForClient,
  saveConfig,
} from './config.mjs';
import { openDb } from './db.mjs';
import {
  compileHandoffPacket,
  exportWorkspaceContextFiles,
  formatHandoffPrompt,
} from './handoff.mjs';
import { chooseSmartAgent, executeAgentTurn } from './adapters/index.mjs';
import {
  getWorkspaceDiff,
  inspectWorkspace,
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
  getLiveWebTabs,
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
  getOnboardingStatus,
  installAgentCli,
  launchCliSignIn,
  openUrlInForeground,
  submitCliAuthCode,
  syncAllMcpApps,
  testAgentConnection,
  updateAllClis,
} from './onboarding.mjs';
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
};

const VALID_AGENTS_PATTERN = AGENT_IDS.join('|');

function setBridgeCorsHeaders(req, res) {
  const origin = req.headers.origin || '';
  const allowed =
    !origin ||
    origin.startsWith('http://127.0.0.1') ||
    origin.startsWith('http://localhost') ||
    origin.startsWith('chrome-extension://') ||
    origin.startsWith('extension://') ||
    origin.startsWith('https://chatgpt.com') ||
    origin.startsWith('https://claude.ai') ||
    origin.startsWith('https://gemini.google.com');

  if (allowed && origin) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type');
  }
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > 22_000_000) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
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
  const watcher = createSessionWatcher(store, cfgInit.autoHarvestIntervalSec || 30);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    if (pathname.startsWith('/api/bridge/')) {
      setBridgeCorsHeaders(req, res);
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    } else if (pathname.startsWith('/api/')) {
      // Strict localhost Origin / CSRF protection for all non-bridge API endpoints
      const origin = req.headers.origin || '';
      if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
        logEvent('warn', 'security', 'Blocked cross-origin API request', { origin, pathname });
        return sendJson(res, 403, { error: 'Cross-origin request blocked by Relay localhost guard' });
      }
    }

    try {
      // --- API Routes ---
      if (pathname === '/api/shutdown' && req.method === 'POST') {
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => {
          watcher.stop();
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 400).unref?.();
        }, 50);
        return;
      }

      if (pathname === '/api/status' && req.method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        if (force) clearCliCache();
        const cfg = loadConfig();
        const liveModels = await refreshLiveProviderModels(cfg, force);
        const buildMarkerPath = path.join(path.dirname(PUBLIC_DIR), '.relay-build-version');
        const buildVersion = fs.existsSync(buildMarkerPath)
          ? fs.readFileSync(buildMarkerPath, 'utf8').trim()
          : 'dev';
        return sendJson(res, 200, {
          ok: true,
          version: getAppVersion(),
          buildVersion,
          agents: getAgentRuntimeStatus(cfg, liveModels),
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
        const ob = getOnboardingStatus();
        const buildMarkerPath = path.join(path.dirname(PUBLIC_DIR), '.relay-build-version');
        const buildVersion = fs.existsSync(buildMarkerPath)
          ? fs.readFileSync(buildMarkerPath, 'utf8').trim()
          : 'dev';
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
        if (!fs.existsSync(DB_PATH)) return sendJson(res, 404, { error: 'Database file not found' });
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename="relay-backup-${stamp}.db"`,
          'cache-control': 'no-store',
        });
        fs.createReadStream(DB_PATH).pipe(res);
        return;
      }

      if (pathname === '/api/update/check' && req.method === 'GET') {
        const cfg = loadConfig();
        const repoParam = url.searchParams.get('repo') || cfg.updateRepo;
        const result = await checkForUpdate(repoParam);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/update/install' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await downloadAndRunUpdate(body.downloadUrl);
        return sendJson(res, 200, result);
      }

      // --- Onboarding & Zero-Terminal Agent Linking ---
      if (pathname === '/api/onboarding/status' && req.method === 'GET') {
        return sendJson(res, 200, getOnboardingStatus());
      }

      if (pathname === '/api/onboarding/install-cli' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await installAgentCli(body.agentId);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/onboarding/login-cli' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await launchCliSignIn(body.agentId));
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

      if (pathname === '/api/onboarding/sync-mcp' && req.method === 'POST') {
        return sendJson(res, 200, syncAllMcpApps());
      }

      // --- Multimodal Uploads ---
      if (pathname === '/api/uploads' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const saved = saveUploadedAttachment(body);
        return sendJson(res, 201, { attachment: saved });
      }

      const uploadMatch = pathname.match(/^\/api\/uploads\/([^/]+)$/);
      if (uploadMatch && req.method === 'GET') {
        const resolved = resolveUploadFilePath(decodeURIComponent(uploadMatch[1]));
        if (!resolved) return sendJson(res, 404, { error: 'Upload not found' });
        res.writeHead(200, { 'content-type': resolved.mimeType, 'cache-control': 'private, max-age=3600' });
        fs.createReadStream(resolved.full).pipe(res);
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
            nextAgents[id] = {
              ...current.agents[id],
              mode: incoming.mode ?? current.agents[id].mode,
              model: incoming.model ?? current.agents[id].model,
              thinking: incoming.thinking ?? current.agents[id].thinking,
              options: incoming.options
                ? { ...(current.agents[id].options || {}), ...incoming.options }
                : current.agents[id].options,
              cliCommand: incoming.cliCommand ?? current.agents[id].cliCommand,
              apiKey: incoming.clearApiKey
                ? ''
                : incoming.apiKey !== undefined
                  ? incoming.apiKey
                  : current.agents[id].apiKey,
            };
          }
        }
        const saved = saveConfig({
          defaultWorkspace: body.defaultWorkspace ?? current.defaultWorkspace,
          updateRepo: body.updateRepo !== undefined ? String(body.updateRepo).trim() : current.updateRepo,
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
          compareVerifyCommand:
            body.compareVerifyCommand !== undefined
              ? String(body.compareVerifyCommand).trim()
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

      if (pathname === '/api/bridge/jobs/next' && req.method === 'GET') {
        const platform = url.searchParams.get('platform') || '';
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
        const platform = String(body.sourcePlatform || 'web-chat');
        const title = String(body.title || `Web Chat (${platform})`).slice(0, 120);
        const pageUrl = String(body.url || '');
        const rawTurns = Array.isArray(body.turns) ? body.turns : [];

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
        const mappedAgent = agentMap[platform.toLowerCase()] || 'gemini';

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
          metadata: { sourcePlatform: platform, url: pageUrl, turnCount: rawTurns.length },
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
          workspacePath: body.workspacePath ?? cfg.defaultWorkspace,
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
          const handoffs = store.listHandoffs(missionId, 10);
          return sendJson(res, 200, { mission, turns, memories, handoffs });
        }
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const mission = store.updateMission(missionId, body);
          if (!mission) return sendJson(res, 404, { error: 'Mission not found' });
          return sendJson(res, 200, { mission });
        }
        if (req.method === 'DELETE') {
          const deleted = store.deleteMission(missionId);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      const exportMatch = pathname.match(/^\/api\/missions\/([^/]+)\/export$/);
      if (exportMatch && req.method === 'GET') {
        const mission = store.getMission(exportMatch[1]);
        if (!mission) return sendJson(res, 404, { error: 'Mission not found' });
        const turns = store.listTurns(mission.id, 500);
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

      // Chat / Orchestration (SSE streaming)
      const chatMatch = pathname.match(/^\/api\/missions\/([^/]+)\/chat$/);
      if (chatMatch && req.method === 'POST') {
        const missionId = chatMatch[1];
        const mission = store.getMission(missionId);
        if (!mission) return sendJson(res, 404, { error: 'Mission not found' });

        const body = await readJsonBody(req);
        const prompt = String(body.prompt || '').trim();
        if (!prompt) return sendJson(res, 400, { error: 'Prompt is required' });

        const cfg = loadConfig();
        const runtimeStatuses = getAgentRuntimeStatus(cfg);

        const attachedFiles = Array.isArray(body.attachedFiles) ? body.attachedFiles : [];
        const uploadedAttachments = (Array.isArray(body.attachments) ? body.attachments : [])
          .map(loadAttachmentPayload)
          .filter(Boolean);
        const modelOverrides = body.models && typeof body.models === 'object' ? body.models : {};
        const thinkingOverrides = body.thinking && typeof body.thinking === 'object' ? body.thinking : {};
        const optionsOverrides = body.options && typeof body.options === 'object' ? body.options : {};
        const singleModelOverride = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null;
        const singleThinkingOverride = typeof body.thinking === 'string' && body.thinking.trim() ? body.thinking.trim() : null;
        const requestedAgents = Array.isArray(body.agents)
          ? body.agents
          : body.agent
            ? [body.agent]
            : [mission.active_agent || 'claude'];
        const priorTurnsForRoute = store.getRecentTurns(missionId, 6);
        const lastAssist = [...priorTurnsForRoute].reverse().find((t) => t.role === 'assistant');
        const routing = parsePromptRouting(
          prompt,
          requestedAgents,
          runtimeStatuses,
          lastAssist?.agent || null
        );
        if (body.consensus === true) {
          routing.mode = 'consensus';
          routing.agents = ['claude', 'codex', 'gemini'];
        }
        if (body.compare === true) {
          routing.mode = 'compare';
        }

        // Natural-language cross-chat handoff (supports 1 or multiple referenced chats across Antigravity/Claude/Codex/Gemini!)
        const crossChatIntent = detectCrossChatHandoffIntent(prompt);
        let matchedExternalSessions = [];
        let matchedExternalContext = '';
        if (crossChatIntent) {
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
          matchedExternalSessions = findAllMatchingExternalSessions(store, crossChatIntent);
          if (matchedExternalSessions.length) {
            matchedExternalContext = matchedExternalSessions
              .map((sess) => extractExternalSessionContext(sess, 10))
              .join('\n\n---\n\n');
          }
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });

        const abortController = new AbortController();
        req.on('close', () => abortController.abort());

        const userTurn = store.addTurn({
          missionId,
          role: 'user',
          agent: 'user',
          mode: routing.mode,
          content: prompt,
          metadata: {
            targetAgents: routing.agents,
            routingMode: routing.mode,
            playbook: routing.playbook || null,
            smartRouted: Boolean(routing.smartRouted),
            attachedFiles,
            attachments: uploadedAttachments.map((a) => ({
              id: a.id,
              name: a.name,
              isImage: a.isImage,
              url: a.url,
            })),
          },
        });
        sendSse(res, 'user_turn', userTurn);

        if (matchedExternalSessions.length) {
          const toPrimary = routing.agents[0] || 'claude';
          for (const matchedSess of matchedExternalSessions) {
            const ctx = extractExternalSessionContext(matchedSess, 10);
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
            sendSse(res, 'handoff', extHandoffTurn);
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
          const freshMission = store.getMission(missionId);
          const recentTurns = store.getRecentTurns(missionId, 12);
          const prevAssistant = [...recentTurns].reverse().find((t) => t.role === 'assistant');
          const fromAgent = prevAssistant?.agent || freshMission.active_agent || 'user';

          const compiled = compileHandoffPacket(store, freshMission, {
            fromAgent,
            toAgent: agentId,
            attachedFiles,
            redactSecrets: cfg.redactSecrets,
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
            sendSse(res, 'handoff', handoffTurn);
          }

          let execWorkspace = freshMission.workspace_path;
          let tempWorktree = null;
          if (isolateWorktree && cfg.useGitWorktreesOnCompare && freshMission.workspace_path) {
            tempWorktree = createAgentWorktree(freshMission.workspace_path, agentId);
            if (tempWorktree) execWorkspace = tempWorktree;
          }

          const fullPrompt = formatHandoffPrompt(compiled.packet, stepPrompt);
          const streamId = `stream_${agentId}_${Date.now()}_${stepIndex}`;
          const stepStartedAt = Date.now();
          const activitySteps = [];
          let stepCount = 0;
          let subagentCount = 0;
          let currentPhase = 'context';

          const targetModel =
            extraMeta.modelOverride ||
            modelOverrides[agentId] ||
            (routing.agents.length === 1 ? singleModelOverride : null) ||
            cfg.agents[agentId]?.model ||
            null;
          const targetThinking =
            thinkingOverrides[agentId] ||
            (routing.agents.length === 1 ? singleThinkingOverride : null) ||
            cfg.agents[agentId]?.thinking ||
            'high';
          const targetOptions = optionsOverrides[agentId] || cfg.agents[agentId]?.options || {};

          sendSse(res, 'agent_start', {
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
            sendSse(res, 'activity', {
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
              attachments: uploadedAttachments,
              cfg,
              compiledPrompt: fullPrompt,
              userPrompt: stepPrompt,
              handoffPacket: compiled.packet,
              workspacePath: execWorkspace,
              signal: abortController.signal,
              onChunk: (delta) => {
                sendSse(res, 'chunk', { streamId, agent: agentId, delta });
              },
              onActivity: emitStructuredActivity,
            });

            let worktreeChanges = null;
            let worktreeVerify = null;
            if (tempWorktree) {
              const captured = captureWorktreeChanges(tempWorktree);
              if (captured.hasChanges) {
                worktreeChanges = captured;
                if (cfg.compareVerifyCommand) {
                  emitStructuredActivity({
                    kind: 'tool',
                    phase: 'research',
                    toolName: 'Verify',
                    label: `Verifying (${cfg.compareVerifyCommand})…`,
                  });
                  worktreeVerify = verifyWorktree(tempWorktree, cfg.compareVerifyCommand);
                }
              }
              removeAgentWorktree(freshMission.workspace_path, tempWorktree);
            }

            // Detect usage/rate limits even when CLI exited 0 with a standalone/trailing cap notice (strict mode avoids false positives on normal prose)
            const usageLimit = result.usageLimit || detectUsageLimit(result.text, { strict: true });
            let savedLimit = null;
            if (usageLimit) {
              savedLimit = recordUsageLimit(agentId, usageLimit);
              sendSse(res, 'usage_limit', { agent: agentId, usageLimit: savedLimit });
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
              content: result.text || '(Empty response)',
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
                activityTrace,
                usageLimit: savedLimit,
                error: Boolean(savedLimit),
                isRateLimit: Boolean(savedLimit),
                failedAgent: savedLimit ? agentId : null,
                failedPrompt: savedLimit ? stepPrompt : null,
                failoverCandidates,
              },
            });

            const autoMems = extractAutoMemories(result.text);
            const savedMems = [];
            for (const m of autoMems) {
              const existing = store.listMemories({ missionId, includeGlobal: false });
              const dup = existing.some(
                (e) => e.content.toLowerCase() === m.content.toLowerCase()
              );
              if (!dup) {
                savedMems.push(
                  store.addMemory({
                    scope: 'mission',
                    missionId,
                    category: m.category,
                    content: m.content,
                    sourceAgent: agentId,
                    pinned: m.category === 'decision' || m.category === 'rejected',
                  })
                );
              }
            }

            if (cfg.exportMarkdownHandoffs) {
              exportWorkspaceContextFiles(store, store.getMission(missionId));
            }
            if (cfg.autoSyncNativeMemory && savedMems.length > 0) {
              syncMemoriesToNativeAgents(store, { missionId, workspacePath: freshMission.workspace_path });
            }

            sendSse(res, 'agent_done', {
              streamId,
              turn: savedTurn,
              extractedMemories: savedMems,
              usageLimit: savedLimit,
            });
            return savedTurn;
          } catch (err) {
            if (tempWorktree) {
              removeAgentWorktree(freshMission.workspace_path, tempWorktree);
            }
            const errMsg = String(err?.message || err);
            const detectedLim = detectUsageLimit(errMsg);
            const isRateLimit = Boolean(detectedLim) || /429|rate.?limit|quota|overloaded|capacity|exhausted/i.test(errMsg);
            let savedLimit = null;
            if (isRateLimit) {
              savedLimit = recordUsageLimit(
                agentId,
                detectedLim || { reason: errMsg, resetText: 'Limit reached' }
              );
              sendSse(res, 'usage_limit', { agent: agentId, usageLimit: savedLimit });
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
            const errorTurn = store.addTurn({
              missionId,
              role: 'assistant',
              agent: agentId,
              mode: 'error',
              content: `**${isRateLimit ? 'Usage / rate limit reached' : 'Execution error'} (${agentId}):** ${errMsg}`,
              metadata: {
                error: true,
                isRateLimit,
                usageLimit: savedLimit,
                activityTrace,
                failedAgent: agentId,
                failedPrompt: stepPrompt,
                failoverCandidates,
              },
            });
            sendSse(res, 'agent_error', {
              streamId,
              agent: agentId,
              error: errMsg,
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

        if (routing.mode === 'consensus' && routing.agents.length > 1) {
          const liveConsensus = routing.agents.filter((ag) => runtimeStatuses[ag]?.live);
          const consensusAgents = liveConsensus.length >= 2 ? liveConsensus : routing.agents;
          const compareGroupId = `cmp_${Date.now()}`;
          const drafts = await Promise.all(
            consensusAgents.map((ag, idx) =>
              runSingleStep(ag, basePrompt, idx, consensusAgents.length + 1, false, {
                skipHandoffCard: true,
                stageLabel: 'Debate Draft',
                compareGroupId,
              })
            )
          );
          const validDrafts = drafts.filter((d) => d && !d.metadata?.error);
          const synthAgent =
            routing.synthesizer ||
            (AGENT_IDS.includes(mission.active_agent) ? mission.active_agent : 'gemini');
          const synthPrompt = [
            `# Multi-Agent Consensus Synthesis`,
            `Multiple AI agents independently answered the user's request: "${routing.cleanPrompt}".`,
            '',
            ...validDrafts.map(
              (d) => `## ${d.agent.toUpperCase()} (${d.model || d.mode}):\n${d.content.slice(0, 3500)}`
            ),
            '',
            `## Your Task`,
            `1. Produce **one unified, authoritative best answer** combining the strongest insights from all agents.`,
            `2. Include a concise **Where They Disagreed** section noting any conflicting assumptions, bugs caught by one agent, or trade-offs.`,
            `3. List final actionable takeaways under **Decisions:**, **Ruled Out:**, or **Next Steps:**.`,
          ].join('\n');

          await runSingleStep(synthAgent, synthPrompt, consensusAgents.length, consensusAgents.length + 1, false, {
            turnMode: 'consensus',
            consensusSynthesis: true,
            stageLabel: 'Consensus Synthesis',
          });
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
              claude: primaryModel === 'claude-fable-5-2' ? 'claude-opus-5-5' : 'claude-fable-5-2',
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

        sendSse(res, 'done', { mission: store.getMission(missionId) });
        res.end();
        return;
      }

      // Memories & Bidirectional Native Memory Bus
      if (pathname === '/api/memories/sync-native' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const missionId = body.missionId || null;
        const mission = missionId ? store.getMission(missionId) : null;
        const resSync = syncMemoriesToNativeAgents(store, {
          missionId,
          workspacePath: body.workspacePath || mission?.workspace_path || null,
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
      if (pathname === '/api/workspace' && req.method === 'GET') {
        const wsPath = url.searchParams.get('path') || loadConfig().defaultWorkspace;
        return sendJson(res, 200, inspectWorkspace(wsPath));
      }

      if (pathname === '/api/workspace/file' && req.method === 'GET') {
        const wsPath = url.searchParams.get('path') || loadConfig().defaultWorkspace;
        const file = url.searchParams.get('file') || '';
        const data = readWorkspaceFile(wsPath, file);
        return sendJson(res, 200, data);
      }

      if (pathname === '/api/workspace/diff' && req.method === 'GET') {
        const wsPath = url.searchParams.get('path') || loadConfig().defaultWorkspace;
        const file = url.searchParams.get('file') || null;
        return sendJson(res, 200, { diff: getWorkspaceDiff(wsPath, file), file });
      }

      if (pathname === '/api/workspace/revert' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const wsPath = body.workspacePath || loadConfig().defaultWorkspace;
        return sendJson(res, 200, revertWorkspaceFile(wsPath, body.file));
      }

      if (pathname === '/api/workspace/apply-patch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const turn = store.getTurn(body.turnId);
        if (!turn?.metadata?.worktreePatch) {
          return sendJson(res, 404, { error: 'No worktree patch recorded on this turn' });
        }
        const mission = store.getMission(turn.mission_id);
        const resApply = applyPatchToWorkspace(mission.workspace_path, turn.metadata.worktreePatch);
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
        const result = watcher.triggerNow();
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
          metadata: { externalSessionId: session.id, sourcePlatform: session.source_platform },
        });
        return sendJson(res, 200, { turn });
      }

      // --- Static UI Assets ---
      let filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
      if (!filePath.startsWith(PUBLIC_DIR)) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(PUBLIC_DIR, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'content-type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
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

  return {
    server,
    watcher,
    start() {
      const tryListen = (candidatePort, retriesLeft) =>
        new Promise((resolve, reject) => {
          const onError = (err) => {
            if (err.code === 'EADDRINUSE' && candidatePort !== 0 && retriesLeft > 0) {
              logEvent('warn', 'server', `Port ${candidatePort} busy, trying ${candidatePort + 1}`);
              resolve(tryListen(candidatePort + 1, retriesLeft - 1));
            } else {
              reject(err);
            }
          };
          server.once('error', onError);
          server.listen(candidatePort, host, () => {
            server.removeListener('error', onError);
            if (enableWatcher) watcher.start();
            const addr = server.address();
            const activePort = addr.port;
            try {
              ensureDataDir();
              const buildMarkerPath = path.join(path.dirname(PUBLIC_DIR), '.relay-build-version');
              const buildVersion = fs.existsSync(buildMarkerPath)
                ? fs.readFileSync(buildMarkerPath, 'utf8').trim()
                : 'dev';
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
            resolve({ host, port: activePort, url: `http://${host}:${activePort}` });
          });
        });
      return tryListen(port, port === 0 ? 0 : 10);
    },
    stop() {
      watcher.stop();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const relay = createRelayServer();
  relay.start().then(({ url }) => {
    console.log(`Relay Hub v0.2.0 running at ${url}`);
    console.log(`MCP stdio server entry: npm run mcp`);
  });
}
