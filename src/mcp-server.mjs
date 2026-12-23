#!/usr/bin/env node
import readline from 'node:readline';
import { openDb } from './db.mjs';
import { compileHandoffPacket, exportWorkspaceContextFiles, formatHandoffPrompt } from './handoff.mjs';
import { loadConfig } from './config.mjs';
import { scrubObject, scrubSecrets } from './scrubber.mjs';
import { getAppVersion } from './updater.mjs';
import { isMainModule } from './platform.mjs';
import {
  extractExternalSessionContext,
  readNativeAgentMemories,
  searchExternalSessions,
} from './harvester.mjs';

const SERVER_INFO = {
  name: 'relay-hub',
  version: getAppVersion(),
};

const MEMORY_CATEGORIES = ['decision', 'fact', 'preference', 'task', 'constraint', 'rejected'];
const TURN_ROLES = ['user', 'assistant', 'system'];

const clampInt = (value, fallback, min, max) => {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};
const str = (value, max) => String(value ?? '').slice(0, max);
const strList = (value, maxItems, maxLen) =>
  (Array.isArray(value) ? value : [])
    .filter((v) => typeof v === 'string' && v.trim())
    .slice(0, maxItems)
    .map((v) => v.trim().slice(0, maxLen));

const TOOLS = [
  {
    name: 'list_missions',
    description:
      'List all shared cross-agent missions/conversations stored in Relay Hub, including active agent, workspace path, and turn counts.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'create_mission',
    description: 'Create a new shared cross-agent mission in Relay Hub.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short mission title' },
        objective: { type: 'string', description: 'Goal or scope of the mission' },
        workspace_path: { type: 'string', description: 'Optional local folder path' },
        active_agent: {
          type: 'string',
          enum: ['claude', 'codex', 'gemini', 'antigravity'],
          description: 'Initial active agent',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'get_handoff',
    description:
      'Get the latest cross-agent Handoff Packet for a mission (objective, pinned decisions, open tasks, workspace git status, and recent turns from other agents) so you can continue seamlessly where another AI left off.',
    inputSchema: {
      type: 'object',
      properties: {
        mission_id: {
          type: 'string',
          description: 'Mission ID. Omit to use the most recently updated mission.',
        },
        to_agent: {
          type: 'string',
          description: 'Your agent name (e.g. claude, codex, gemini, antigravity).',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: 'Return format (default: markdown).',
        },
      },
    },
  },
  {
    name: 'save_handoff',
    description:
      'Save a structured handoff note so another AI agent (Claude, ChatGPT/Codex, Gemini/Antigravity) can pick up right where you left off.',
    inputSchema: {
      type: 'object',
      properties: {
        mission_id: {
          type: 'string',
          description: 'Mission ID (or omit to attach to the most recently updated mission).',
        },
        from_agent: { type: 'string', description: 'Your agent identifier (e.g. claude, codex, gemini, antigravity).' },
        to_agent: { type: 'string', description: 'Intended next agent (or "any").' },
        summary: { type: 'string', description: 'Concise summary of what was accomplished and where things stand.' },
        completed_steps: { type: 'array', items: { type: 'string' }, description: 'Completed steps' },
        next_steps: { type: 'array', items: { type: 'string' }, description: 'Open tasks for the next agent' },
        decisions: { type: 'array', items: { type: 'string' }, description: 'Key decisions to pin to shared memory' },
      },
      required: ['from_agent', 'summary'],
    },
  },
  {
    name: 'log_turn',
    description:
      'Append a message or progress update from an external agent session into a shared Relay mission so the Relay UI and other agents stay up to date.',
    inputSchema: {
      type: 'object',
      properties: {
        mission_id: { type: 'string', description: 'Mission ID (omit for latest active mission).' },
        agent: { type: 'string', description: 'Agent name (claude, codex, gemini, antigravity, user).' },
        role: { type: 'string', enum: ['user', 'assistant', 'system'], description: 'Message role (default: assistant).' },
        content: { type: 'string', description: 'Message content or work summary.' },
        model: { type: 'string', description: 'Optional model identifier.' },
      },
      required: ['agent', 'content'],
    },
  },
  {
    name: 'search_chats',
    description:
      'Full-text search across all chats and turns from Claude, ChatGPT/Codex, Gemini, and Antigravity stored in Relay Hub.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keywords' },
        mission_id: { type: 'string', description: 'Optional mission ID filter' },
        agent: { type: 'string', description: 'Optional agent filter (claude, codex, gemini, antigravity, user)' },
        limit: { type: 'integer', description: 'Max results (default 10)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_turn',
    description: 'Retrieve the full untruncated text and metadata for a specific turn ID.',
    inputSchema: {
      type: 'object',
      properties: {
        turn_id: { type: 'string', description: 'Turn ID (e.g. trn_...)' },
      },
      required: ['turn_id'],
    },
  },
  {
    name: 'read_memory',
    description:
      'Read or search shared memory (global user preferences + project-specific facts, decisions, constraints, and open tasks).',
    inputSchema: {
      type: 'object',
      properties: {
        mission_id: { type: 'string', description: 'Optional mission ID to include project-scoped memories.' },
        query: { type: 'string', description: 'Optional keyword search query.' },
        category: {
          type: 'string',
          enum: ['decision', 'fact', 'preference', 'task', 'constraint', 'rejected'],
          description: 'Optional category filter.',
        },
      },
    },
  },
  {
    name: 'save_memory',
    description:
      'Save a durable fact, decision, preference, constraint, or open task into Relay shared memory so all AI platforms can access it.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The memory statement to store.' },
        scope: { type: 'string', enum: ['global', 'mission'], description: 'global or mission (default: mission if mission_id set).' },
        mission_id: { type: 'string', description: 'Mission ID for mission-scoped memory.' },
        category: {
          type: 'string',
          enum: ['decision', 'fact', 'preference', 'task', 'constraint', 'rejected'],
          description: 'Memory category (default: fact).',
        },
        source_agent: { type: 'string', description: 'Agent writing this memory (default: external).' },
      },
      required: ['content'],
    },
  },
  {
    name: 'search_external_chats',
    description:
      'Search existing local chat databases across Antigravity, Claude Code, Codex, and Gemini CLI, optionally returning the full extracted transcript/summary of the top matching chat.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords or title fragment of the chat to find.' },
        platform: {
          type: 'string',
          enum: ['antigravity', 'claude-code', 'codex', 'gemini-cli'],
          description: 'Optional source platform filter.',
        },
        include_transcript: {
          type: 'boolean',
          description: 'If true, include extracted transcript/summary for the top match.',
        },
      },
    },
  },
  {
    name: 'read_agent_memories',
    description:
      'Read secret-scrubbed digests of each agent platform native memory files (Claude CLAUDE.md + project memories, Codex MEMORY.md + AGENTS.md, Gemini GEMINI.md).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

function resolveMission(store, missionId) {
  if (missionId) return store.getMission(missionId);
  const all = store.listMissions();
  return all[0] || null;
}

export function handleMcpRequest(store, req) {
  // Anything that is not a JSON-RPC request object is answered with an error, never a crash.
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const { id = null, method } = req;
  const params = req.params && typeof req.params === 'object' ? req.params : {};

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion || '2024-11-05',
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'notifications/initialized') {
    return null; // Notification: no response
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'resources/list') {
    const missions = store.listMissions().slice(0, 20);
    const resources = [
      {
        uri: 'relay://missions',
        name: 'All Relay Missions',
        mimeType: 'application/json',
        description: 'List of active shared cross-agent missions.',
      },
      {
        uri: 'relay://memory/global',
        name: 'Global Shared Memory',
        mimeType: 'text/markdown',
        description: 'Cross-project preferences and global memories.',
      },
      ...missions.map((m) => ({
        uri: `relay://mission/${m.id}/handoff`,
        name: `Handoff: ${m.title}`,
        mimeType: 'text/markdown',
        description: `Live handoff context for mission ${m.id}`,
      })),
    ];
    return { jsonrpc: '2.0', id, result: { resources } };
  }

  if (method === 'resources/read') {
    const uri = params.uri || '';
    if (uri === 'relay://missions') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(store.listMissions(), null, 2),
            },
          ],
        },
      };
    }
    if (uri === 'relay://memory/global') {
      const mems = store.listMemories({ includeGlobal: true });
      const text = mems.length
        ? mems.map((m) => `- [${m.category}] (${m.source_agent}): ${m.content}`).join('\n')
        : '(No global memories recorded yet.)';
      return {
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'text/markdown', text }] },
      };
    }
    const match = uri.match(/^relay:\/\/mission\/([^/]+)\/handoff$/);
    if (match) {
      const mission = store.getMission(match[1]);
      if (!mission) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Mission not found: ${match[1]}` },
        };
      }
      const { packet } = compileHandoffPacket(store, mission, { toAgent: 'any' });
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'text/markdown',
              text: formatHandoffPrompt(packet, '(Resource read)'),
            },
          ],
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Unknown resource URI: ${uri}` },
    };
  }

  if (method === 'tools/call') {
    const toolName = params.name;
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    try {
      const output = executeTool(store, toolName, args);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: output }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error: ${err.message}` }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function executeTool(store, name, args) {
  const cfg = loadConfig();
  // Everything handed back to an agent goes through the same secret redaction as handoffs.
  const out = (data) =>
    JSON.stringify(cfg.redactSecrets !== false ? scrubObject(data).value : data, null, 2);
  const clean = (text) => (cfg.redactSecrets !== false ? scrubSecrets(String(text ?? '')).text : String(text ?? ''));

  switch (name) {
    case 'list_missions': {
      const missions = store.listMissions();
      return out(missions);
    }

    case 'create_mission': {
      if (!args.title) throw new Error('title is required');
      const mission = store.createMission({
        title: str(args.title, 160),
        objective: str(args.objective, 2000),
        workspacePath: str(args.workspace_path, 1024),
        activeAgent: str(args.active_agent || 'claude', 40),
      });
      return out(mission);
    }

    case 'get_handoff': {
      const mission = resolveMission(store, args.mission_id);
      if (!mission) {
        return 'No missions exist in Relay Hub yet. Call create_mission first.';
      }
      const compiled = compileHandoffPacket(store, mission, {
        toAgent: args.to_agent || 'external-agent',
        redactSecrets: cfg.redactSecrets,
      });
      if (args.format === 'json') {
        return JSON.stringify(compiled.packet, null, 2);
      }
      return formatHandoffPrompt(compiled.packet, '(Loaded via Relay MCP get_handoff)');
    }

    case 'save_handoff': {
      if (!args.summary || !args.from_agent) throw new Error('from_agent and summary are required');
      args = {
        ...args,
        from_agent: str(args.from_agent, 40),
        to_agent: str(args.to_agent || 'any', 40),
        summary: clean(str(args.summary, 6000)),
        completed_steps: strList(args.completed_steps, 20, 400).map(clean),
      };
      let mission = resolveMission(store, args.mission_id);
      if (!mission) {
        mission = store.createMission({
          title: 'Shared Agent Mission',
          objective: args.summary.slice(0, 600),
          activeAgent: args.from_agent,
        });
      }
      // Notes written by an agent are stored as context for the next agent. Only the user
      // can pin a memory (pinning makes it permanent, high-priority context).
      for (const d of strList(args.decisions, 12, 400)) {
        store.addMemory({
          scope: 'mission',
          missionId: mission.id,
          category: 'decision',
          content: clean(d),
          sourceAgent: args.from_agent,
          pinned: false,
        });
      }
      for (const t of strList(args.next_steps, 12, 400)) {
        store.addMemory({
          scope: 'mission',
          missionId: mission.id,
          category: 'task',
          content: clean(t),
          sourceAgent: args.from_agent,
          pinned: false,
        });
      }
      const compiled = compileHandoffPacket(store, mission, {
        fromAgent: args.from_agent,
        toAgent: args.to_agent || 'any',
        redactSecrets: cfg.redactSecrets,
      });
      compiled.packet.summary = args.summary;
      if (args.completed_steps.length) {
        compiled.packet.completed_steps = args.completed_steps;
      }
      const saved = store.saveHandoff({
        missionId: mission.id,
        fromAgent: args.from_agent,
        toAgent: args.to_agent || 'any',
        summary: args.summary,
        packet: compiled.packet,
      });
      store.addTurn({
        missionId: mission.id,
        role: 'handoff',
        agent: args.from_agent,
        mode: 'mcp',
        content: args.summary,
        metadata: { handoffId: saved.id, toAgent: args.to_agent || 'any' },
      });
      if (cfg.exportMarkdownHandoffs) {
        exportWorkspaceContextFiles(store, mission);
      }
      return JSON.stringify({ status: 'saved', handoff_id: saved.id, mission_id: mission.id }, null, 2);
    }

    case 'log_turn': {
      if (!args.agent || !args.content) throw new Error('agent and content are required');
      const agentName = str(args.agent, 40);
      let mission = resolveMission(store, args.mission_id);
      if (!mission) {
        mission = store.createMission({
          title: `External Session (${agentName})`,
          activeAgent: agentName,
        });
      }
      const turn = store.addTurn({
        missionId: mission.id,
        role: TURN_ROLES.includes(args.role) ? args.role : 'assistant',
        agent: agentName,
        mode: 'mcp',
        model: str(args.model, 80),
        content: clean(str(args.content, 200000)),
      });
      return JSON.stringify({ status: 'logged', turn_id: turn.id, mission_id: mission.id }, null, 2);
    }

    case 'search_chats': {
      const results = store.searchTurns(str(args.query, 400), {
        missionId: args.mission_id || null,
        agent: args.agent || null,
        limit: clampInt(args.limit, 10, 1, 50),
      });
      return out(results);
    }

    case 'get_turn': {
      const turn = store.getTurn(args.turn_id);
      if (!turn) throw new Error(`Turn not found: ${str(args.turn_id, 80)}`);
      return out(turn);
    }

    case 'read_memory': {
      if (args.query) {
        const matches = store.searchMemories(str(args.query, 400), { missionId: args.mission_id || null });
        return out(matches);
      }
      const rows = store.listMemories({
        missionId: args.mission_id || null,
        includeGlobal: true,
        category: MEMORY_CATEGORIES.includes(args.category) ? args.category : null,
      });
      return out(rows);
    }

    case 'save_memory': {
      if (!args.content) throw new Error('content is required');
      const scope = args.scope === 'global' || args.scope === 'mission' ? args.scope : args.mission_id ? 'mission' : 'global';
      const mem = store.addMemory({
        scope,
        missionId: scope === 'mission' ? args.mission_id || null : null,
        category: MEMORY_CATEGORIES.includes(args.category) ? args.category : 'fact',
        content: clean(str(args.content, 2000)),
        sourceAgent: str(args.source_agent || 'external', 40),
        // Pinning is a user decision made in the Relay UI; an agent cannot pin its own notes.
        pinned: false,
      });
      return out(mem);
    }

    case 'search_external_chats': {
      const hits = searchExternalSessions(store, str(args.query, 400), {
        platform: args.platform ? str(args.platform, 40) : null,
        limit: 12,
      });
      const result = {
        matches: hits.map((h) => ({
          id: h.id,
          platform: h.source_platform,
          title: h.title,
          snippet: h.snippet,
          lastActivityAt: h.last_activity_at,
        })),
      };
      if (args.include_transcript && hits[0]) {
        result.topTranscript = extractExternalSessionContext(hits[0], 12);
      }
      return out(result);
    }

    case 'read_agent_memories': {
      return out({ memories: readNativeAgentMemories() });
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// Run stdio loop only when invoked directly
if (isMainModule(import.meta.url)) {
  const store = openDb();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } })}\n`
      );
      return;
    }

    let res;
    try {
      res = handleMcpRequest(store, msg);
    } catch (err) {
      // One bad request must never take the server (and the agent's MCP connection) down.
      res = {
        jsonrpc: '2.0',
        id: msg && typeof msg === 'object' ? (msg.id ?? null) : null,
        error: { code: -32603, message: `Internal error: ${err.message}` },
      };
    }
    const isNotification = msg && typeof msg === 'object' && !Array.isArray(msg) && msg.id === undefined;
    if (res && !isNotification) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    }
  });

  rl.on('close', () => {
    try {
      store.close();
    } catch {
      // ignore
    }
  });
}
