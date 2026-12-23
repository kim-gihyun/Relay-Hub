import './fast-demo.mjs'; // first: the demo agent reads its pace when it is loaded
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { openDb } from '../src/db.mjs';
import { scrubSecrets } from '../src/scrubber.mjs';
import { compileHandoffPacket } from '../src/handoff.mjs';
import { handleMcpRequest } from '../src/mcp-server.mjs';
import { createRelayServer } from '../src/server.mjs';
import { encryptSecret, decryptSecret } from '../src/crypto-store.mjs';
import { compareSemver } from '../src/updater.mjs';
import { detectCrossChatHandoffIntent } from '../src/harvester.mjs';
import {
  CONFIG_PATH,
  DATA_DIR,
  DEFAULT_CONFIG,
  loadConfig,
  resolveSensibleDefaultWorkspace,
  saveConfig,
} from '../src/config.mjs';
import { createSessionWatcher } from '../src/watcher.mjs';
import { renderMarkdown } from '../public/markdown.js';
import { upsertManagedBlock, MARKER_START, MARKER_END } from '../src/memory-sync.mjs';
import { clearWebBridgeState } from '../src/web-bridge.mjs';
import {
  clearAllUsageLimitsCache,
  clearUsageLimit,
  detectUsageLimit,
  recordUsageLimit,
} from '../src/usage-limits.mjs';
import { getAuthToken } from '../src/security.mjs';
import { getAppVersion } from '../src/updater.mjs';

// Every Relay API call needs this install's access key. The suite talks to the server the way
// the launcher does (bearer token); test/security.test.mjs covers the unauthenticated paths.
const rawFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const target = typeof input === 'string' ? input : input?.url || '';
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(target)) return rawFetch(input, init);
  const headers = new Headers(init.headers || {});
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${getAuthToken()}`);
  return rawFetch(input, { ...init, headers });
};
const APP_VERSION = getAppVersion();

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
  const dbPath = path.join(dir, 'test.db');
  const store = openDb(dbPath);
  return {
    store,
    cleanup() {
      try {
        store.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Secret scrubber redacts OpenAI, Anthropic, Google, and Bearer secrets', () => {
  const sample =
    'Keys: sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456, sk-proj-abcdefghijklmnopqrstuvwxyz123456, AIzaSyD1234567890abcdefghijklmnopqrs, Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload';
  const res = scrubSecrets(sample);
  assert.equal(res.redactedCount, 4);
  assert.ok(!res.text.includes('sk-ant-'));
  assert.ok(!res.text.includes('sk-proj-'));
  assert.ok(!res.text.includes('AIzaSyD'));
  assert.ok(res.text.includes('[REDACTED_ANTHROPIC_KEY]'));
  assert.ok(res.text.includes('[REDACTED_OPENAI_KEY]'));
  assert.ok(res.text.includes('[REDACTED_GOOGLE_API_KEY]'));
  assert.ok(res.text.includes('Bearer [REDACTED_BEARER_TOKEN]'));
});

test('SQLite store supports missions, turns, memories, and FTS5 search', () => {
  const { store, cleanup } = makeTempDb();
  try {
    const m = store.createMission({ title: 'OAuth Refactor', objective: 'Move to OAuth2' });
    store.addTurn({
      missionId: m.id,
      role: 'assistant',
      agent: 'claude',
      content: 'Implemented PKCE authorization callback and token rotation.',
    });
    store.addMemory({
      scope: 'mission',
      missionId: m.id,
      category: 'decision',
      content: 'Encrypt refresh tokens with AES-256-GCM.',
      sourceAgent: 'claude',
      pinned: true,
    });

    const chatHits = store.searchTurns('PKCE rotation');
    assert.equal(chatHits.length, 1);
    assert.equal(chatHits[0].agent, 'claude');

    const memHits = store.searchMemories('AES');
    assert.equal(memHits.length, 1);
    assert.equal(memHits[0].pinned, 1);

    const compiled = compileHandoffPacket(store, m, { fromAgent: 'claude', toAgent: 'codex' });
    assert.equal(compiled.packet.from_agent, 'claude');
    assert.equal(compiled.packet.to_agent, 'codex');
    assert.equal(compiled.packet.pinned_decisions.length, 1);
    assert.equal(compiled.packet.recent_turns.length, 1);
  } finally {
    cleanup();
  }
});

test('Phase 1 MCP JSON-RPC protocol lists tools, saves/reads handoffs, and searches chats', () => {
  const { store, cleanup } = makeTempDb();
  try {
    const initRes = handleMcpRequest(store, { id: 1, method: 'initialize', params: {} });
    assert.equal(initRes.result.serverInfo.name, 'relay-hub');

    const listRes = handleMcpRequest(store, { id: 2, method: 'tools/list' });
    assert.ok(listRes.result.tools.some((t) => t.name === 'get_handoff'));
    assert.ok(listRes.result.tools.some((t) => t.name === 'save_handoff'));

    const createRes = handleMcpRequest(store, {
      id: 3,
      method: 'tools/call',
      params: { name: 'create_mission', arguments: { title: 'MCP Sync Test', objective: 'Verify handoff' } },
    });
    const created = JSON.parse(createRes.result.content[0].text);

    handleMcpRequest(store, {
      id: 4,
      method: 'tools/call',
      params: {
        name: 'save_handoff',
        arguments: {
          mission_id: created.id,
          from_agent: 'antigravity',
          to_agent: 'claude',
          summary: 'Designed database schema and API contracts.',
          decisions: ['Use SQLite WAL mode for concurrent MCP access'],
          next_steps: ['Implement SSE streaming endpoint'],
        },
      },
    });

    const getRes = handleMcpRequest(store, {
      id: 5,
      method: 'tools/call',
      params: { name: 'get_handoff', arguments: { mission_id: created.id, to_agent: 'claude' } },
    });
    const handoffText = getRes.result.content[0].text;
    assert.ok(handoffText.includes('SQLite WAL mode'));
    assert.ok(handoffText.includes('Implement SSE streaming endpoint'));

    const resRead = handleMcpRequest(store, {
      id: 6,
      method: 'resources/read',
      params: { uri: `relay://mission/${created.id}/handoff` },
    });
    assert.ok(resRead.result.contents[0].text.includes('MCP Sync Test'));
  } finally {
    cleanup();
  }
});

test('Phase 2 HTTP + SSE server executes /chain cross-agent handoffs end-to-end', async () => {
  const { store, cleanup } = makeTempDb();
  const relay = createRelayServer({ store, port: 0, host: '127.0.0.1' });
  const { url } = await relay.start();

  try {
    const statusRes = await fetch(`${url}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    assert.ok(statusJson.mcp.claudeCodeCommand.includes('relay-hub'));

    const htmlRes = await fetch(`${url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Relay'));
    assert.equal((await fetch(`${url}/styles.css`)).status, 200);
    assert.equal((await fetch(`${url}/app.js`)).status, 200);
    assert.equal((await fetch(`${url}/particles.js`)).status, 200);

    // Force simulator mode for deterministic offline test execution
    await fetch(`${url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agents: {
          claude: { mode: 'sim' },
          codex: { mode: 'sim' },
          gemini: { mode: 'sim' },
        },
      }),
    });

    const mRes = await fetch(`${url}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Chain E2E Test', objective: 'Test 3-agent handoff' }),
    });
    const { mission } = await mRes.json();

    const chatRes = await fetch(`${url}/api/missions/${mission.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: '/chain @gemini -> @claude -> @codex Plan and review the auth module',
      }),
    });
    assert.equal(chatRes.status, 200);
    const sseText = await chatRes.text();
    assert.ok(sseText.includes('event: user_turn'));
    assert.ok(sseText.includes('event: handoff'));
    assert.ok(sseText.includes('event: agent_done'));
    assert.ok(sseText.includes('event: done'));

    const detailRes = await fetch(`${url}/api/missions/${mission.id}`);
    const detail = await detailRes.json();
    const assistantAgents = detail.turns.filter((t) => t.role === 'assistant').map((t) => t.agent);
    assert.deepEqual(assistantAgents, ['gemini', 'claude', 'codex']);
    assert.ok(detail.handoffs.length >= 2, 'Expected handoffs between gemini->claude and claude->codex');
    // The agents run in simulator mode here, and a simulated reply is a demo: nothing is
    // auto-extracted from it (real replies are covered by the web-bridge test below). The
    // mission still lists the shared memories it started with.
    assert.ok(detail.memories.length >= 1, 'Expected the mission to list its shared memories');
    assert.ok(
      detail.memories.every((m) => !['claude', 'codex', 'gemini'].includes(m.source_agent)),
      'Simulated replies must not add auto-extracted memories'
    );

    // Restore default auto mode after test
    await fetch(`${url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agents: {
          claude: { mode: 'auto' },
          codex: { mode: 'auto' },
          gemini: { mode: 'auto' },
        },
      }),
    });
  } finally {
    await relay.stop();
    cleanup();
  }
});

test('Phase 1 MCP stdio subprocess responds to initialize and tools/list over stdin/stdout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-mcp-stdio-'));
  try {
    const child = spawn(process.execPath, ['src/mcp-server.mjs'], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, RELAY_DATA_DIR: tmpDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = [];
    const done = new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const parts = buf.split('\n');
        buf = parts.pop() || '';
        for (const p of parts) {
          if (p.trim()) lines.push(JSON.parse(p));
        }
        if (lines.length >= 2) {
          child.stdin.end();
        }
      });
      child.on('close', () => resolve());
      child.on('error', reject);
      setTimeout(() => reject(new Error('MCP stdio timeout')), 5000);
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    await done;

    assert.equal(lines[0].result.serverInfo.name, 'relay-hub');
    assert.ok(lines[1].result.tools.length >= 9);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Phase 3 & 4: Web Bridge APIs (status, ingest, handoff) and @auto routing work end-to-end', async () => {
  const { store, cleanup } = makeTempDb();
  const relay = createRelayServer({ store, port: 0, host: '127.0.0.1', enableWatcher: false });
  const { url } = await relay.start();

  try {
    const bStatus = await (await fetch(`${url}/api/bridge/status`)).json();
    assert.equal(bStatus.ok, true);
    assert.ok(bStatus.activeMission);

    // Ingest a simulated ChatGPT web conversation with a secret to verify scrubbing
    const ingestRes = await fetch(`${url}/api/bridge/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourcePlatform: 'chatgpt',
        title: 'Pricing Model Brainstorm',
        url: 'https://chatgpt.com/c/demo',
        missionId: bStatus.activeMission.id,
        turns: [
          { role: 'user', content: 'Draft a subscription pricing page using key sk-proj-abcdefghijklmnopqrstuvwxyz123456' },
          { role: 'assistant', content: 'Recommended 3 tiers with transparent annual discounts.' },
        ],
      }),
    });
    const ingestJson = await ingestRes.json();
    assert.equal(ingestJson.ok, true);
    assert.equal(ingestJson.syncedTurns, 2);

    // Fetch handoff packet for Claude web and confirm secret was redacted & ChatGPT turn is included
    const handoffJson = await (
      await fetch(`${url}/api/bridge/handoff?missionId=${bStatus.activeMission.id}&to=claude-web`)
    ).json();
    assert.ok(handoffJson.markdown.includes('Pricing Model Brainstorm'));
    assert.ok(!handoffJson.markdown.includes('sk-proj-abcdefghijklmnopqrstuvwxyz123456'));
    assert.ok(handoffJson.markdown.includes('[REDACTED_OPENAI_KEY]'));
  } finally {
    await relay.stop();
    cleanup();
  }
});

test('v0.3.0: Onboarding status, Playbooks CRUD, Uploads, Thread Forking, and /consensus Debate work end-to-end', async () => {
  const { store, cleanup } = makeTempDb();
  const relay = createRelayServer({ store, port: 0, host: '127.0.0.1', enableWatcher: false });
  const { url } = await relay.start();

  try {
    // 1. Onboarding status
    const ob = await (await fetch(`${url}/api/onboarding/status`)).json();
    assert.equal(ob.agents.length, 3);
    assert.ok(ob.mcpApps.length >= 5);

    // 2. Custom playbook create + list + delete
    const pbCreate = await fetch(`${url}/api/playbooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: '/audit-all', label: 'Audit All', mode: 'consensus', agents: ['claude', 'codex', 'gemini'] }),
    });
    assert.equal(pbCreate.status, 201);
    const pbJson = await pbCreate.json();
    assert.ok(pbJson.playbooks.some((p) => p.command === '/audit-all'));
    assert.equal((await fetch(`${url}/api/playbooks/audit-all`, { method: 'DELETE' })).status, 200);

    // 3. Upload attachment (1x1 transparent PNG)
    const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const upRes = await fetch(`${url}/api/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ui-bug.png', mimeType: 'image/png', dataBase64: tinyPng }),
    });
    assert.equal(upRes.status, 201);
    const { attachment } = await upRes.json();
    assert.equal(attachment.isImage, true);
    assert.equal((await fetch(`${url}${attachment.url}`)).status, 200);

    // 4. Force sim mode for deterministic /consensus debate + synthesis + telemetry + fork
    await fetch(`${url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agents: { claude: { mode: 'sim' }, codex: { mode: 'sim' }, gemini: { mode: 'sim' } } }),
    });

    const { mission } = await (
      await fetch(`${url}/api/missions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Consensus & Fork Test' }),
      })
    ).json();

    const chatRes = await fetch(`${url}/api/missions/${mission.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '/consensus Should we use SQLite or Postgres locally?', attachments: [attachment] }),
    });
    assert.equal(chatRes.status, 200);
    await chatRes.text();

    const detail = await (await fetch(`${url}/api/missions/${mission.id}`)).json();
    const assistants = detail.turns.filter((t) => t.role === 'assistant');
    assert.equal(assistants.length, 4, 'Expected 3 independent drafts + 1 consensus synthesis');
    assert.equal(assistants[3].metadata.consensusSynthesis, true);
    assert.ok(assistants[3].metadata.durationMs >= 0);

    // 5. Fork thread at the 2nd turn
    const forkRes = await fetch(`${url}/api/missions/${mission.id}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ upToTurnId: detail.turns[1].id }),
    });
    assert.equal(forkRes.status, 201);
    const { mission: forked } = await forkRes.json();
    const forkedDetail = await (await fetch(`${url}/api/missions/${forked.id}`)).json();
    assert.equal(forkedDetail.turns.length, 2);

    // Restore auto mode
    await fetch(`${url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agents: { claude: { mode: 'auto' }, codex: { mode: 'auto' }, gemini: { mode: 'auto' } } }),
    });
  } finally {
    await relay.stop();
    cleanup();
  }
});

test('v0.4.0 Tier 1: Encrypted API keys, CSRF Origin guard, Diagnostics, Markdown Export, Updater, and Dynamic Port Fallback', async () => {
  // 1. AES-256-GCM encryption at rest
  const sampleKey = 'sk-ant-api03-testsecretvalue9876543210abcdef';
  const enc = encryptSecret(sampleKey);
  assert.ok(enc.startsWith('enc:v1:'), 'Expected encrypted secret prefix');
  assert.notEqual(enc, sampleKey);
  assert.equal(decryptSecret(enc), sampleKey);
  assert.equal(decryptSecret('legacy-plaintext-key'), 'legacy-plaintext-key');

  // Verify saveConfig never writes plaintext API key to config.json
  const prevCfg = loadConfig();
  try {
    saveConfig({
      ...prevCfg,
      agents: {
        ...prevCfg.agents,
        claude: { ...prevCfg.agents.claude, apiKey: sampleKey },
      },
    });
    const rawOnDisk = fs.readFileSync(CONFIG_PATH, 'utf8');
    assert.ok(!rawOnDisk.includes(sampleKey), 'Plaintext API key must never appear on disk');
    assert.ok(rawOnDisk.includes('enc:v1:'), 'Encrypted key token should appear on disk');
    assert.equal(loadConfig().agents.claude.apiKey, sampleKey);
  } finally {
    saveConfig(prevCfg);
  }

  // 2. Semver comparison for auto-updater
  assert.equal(compareSemver('0.4.1', '0.4.0'), 1);
  assert.equal(compareSemver('v1.0.0', '0.9.9'), 1);
  assert.equal(compareSemver('0.4.0', '0.4.0'), 0);
  assert.equal(compareSemver('0.3.9', '0.4.0'), -1);

  // 3. Server security, diagnostics, export, update check & dynamic port fallback
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocker.address().port;

  const { store, cleanup } = makeTempDb();
  const relay = createRelayServer({ store, port: blockedPort, host: '127.0.0.1', enableWatcher: false });

  try {
    const started = await relay.start();
    assert.notEqual(started.port, blockedPort, 'Should automatically fall back when initial port is occupied');
    assert.ok(started.port > blockedPort && started.port <= blockedPort + 10);

    const portMetaPath = path.join(DATA_DIR, 'server-port.json');
    assert.ok(fs.existsSync(portMetaPath), 'Expected server-port.json to be written');
    const portMeta = JSON.parse(fs.readFileSync(portMetaPath, 'utf8'));
    assert.equal(portMeta.port, started.port);

    // Localhost Origin / CSRF guard
    const evilStatus = await fetch(`${started.url}/api/status`, {
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(evilStatus.status, 403);

    const localStatus = await fetch(`${started.url}/api/status`, {
      headers: { origin: `http://127.0.0.1:${started.port}` },
    });
    assert.equal(localStatus.status, 200);
    const localStatusJson = await localStatus.json();
    assert.equal(localStatusJson.version, APP_VERSION);

    // The Web Bridge no longer trusts chat page origins - only the extension itself
    const bridgePage = await fetch(`${started.url}/api/bridge/status`, {
      headers: { origin: 'https://chatgpt.com' },
    });
    assert.equal(bridgePage.status, 403);
    const bridgeExt = await fetch(`${started.url}/api/bridge/status`, {
      headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' },
    });
    assert.equal(bridgeExt.status, 200);

    // Scrubbed diagnostics
    const diagRes = await fetch(`${started.url}/api/diagnostics`);
    assert.equal(diagRes.status, 200);
    const diag = await diagRes.json();
    assert.equal(diag.version, APP_VERSION);
    assert.equal(diag.agents.length, 3);
    assert.ok(Array.isArray(diag.mcpApps));

    // Unconfigured update check returns gracefully (default updateRepo is kim-gihyun/Relay-Hub)
    assert.equal(DEFAULT_CONFIG.updateRepo, 'kim-gihyun/Relay-Hub');
    const updRes = await fetch(`${started.url}/api/update/check?repo=invalid`);
    assert.equal(updRes.status, 200);
    const upd = await updRes.json();
    assert.equal(upd.updateAvailable, false);

    // Thread Markdown export (with secret redaction)
    const m = store.createMission({ title: 'Tier 1 Export Check', objective: 'Verify clean export' });
    store.addTurn({
      missionId: m.id,
      role: 'user',
      agent: 'user',
      content: 'Use key sk-proj-abcdefghijklmnopqrstuvwxyz123456 for staging.',
    });
    store.addTurn({
      missionId: m.id,
      role: 'assistant',
      agent: 'claude',
      model: 'claude-opus-5-5',
      content: 'Ready to export safely.',
    });
    const expRes = await fetch(`${started.url}/api/missions/${m.id}/export`);
    assert.equal(expRes.status, 200);
    assert.ok(expRes.headers.get('content-type').includes('text/markdown'));
    const md = await expRes.text();
    assert.ok(md.includes('# Tier 1 Export Check'));
    assert.ok(md.includes('Ready to export safely.'));
    assert.ok(!md.includes('sk-proj-abcdefghijklmnopqrstuvwxyz123456'));
    assert.ok(md.includes('[REDACTED_OPENAI_KEY]'));
  } finally {
    await relay.stop();
    await new Promise((resolve) => blocker.close(resolve));
    cleanup();
  }
});

test('v0.4.1: Natural-language cross-chat handoff pulls existing Antigravity/Codex/Claude chats and switches model automatically', async () => {
  const intent = detectCrossChatHandoffIntent(
    'from the antigravity multiagent ai platform chat, continue using claude code fable'
  );
  assert.ok(intent);
  assert.equal(intent.sourcePlatform, 'antigravity');
  assert.equal(intent.targetAgent, 'claude');
  assert.equal(intent.targetModel, 'claude-fable-5-2');
  assert.ok(intent.queryTokens.includes('multiagent'));

  const { store, cleanup } = makeTempDb();
  store.upsertExternalSession({
    sourcePlatform: 'antigravity',
    externalId: 'conv-multiagent-demo',
    title: 'Multiagent AI Platform Architecture',
    snippet: 'Built shared SQLite memory hub, MCP bridge, and desktop launcher.',
    rawPath: '',
    turnCount: 14,
    lastActivityAt: new Date().toISOString(),
  });

  // Verify MCP search_external_chats & read_agent_memories tools
  const mcpSearch = handleMcpRequest(store, {
    id: 21,
    method: 'tools/call',
    params: {
      name: 'search_external_chats',
      arguments: { query: 'multiagent platform', platform: 'antigravity', include_transcript: true },
    },
  });
  const mcpSearchJson = JSON.parse(mcpSearch.result.content[0].text);
  assert.equal(mcpSearchJson.matches[0].title, 'Multiagent AI Platform Architecture');
  assert.ok(mcpSearchJson.topTranscript.includes('SQLite memory hub'));

  const relay = createRelayServer({ store, port: 0, host: '127.0.0.1', enableWatcher: false });
  const { url } = await relay.start();
  try {
    await fetch(`${url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agents: { claude: { mode: 'sim' }, codex: { mode: 'sim' }, gemini: { mode: 'sim' } } }),
    });

    const { mission } = await (
      await fetch(`${url}/api/missions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Cross-Chat Resume Test' }),
      })
    ).json();

    const chatRes = await fetch(`${url}/api/missions/${mission.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agents: ['gemini'],
        prompt: 'from the antigravity multiagent ai platform chat, continue using claude code fable',
      }),
    });
    assert.equal(chatRes.status, 200);
    const sse = await chatRes.text();
    assert.ok(sse.includes('event: handoff'));
    assert.ok(sse.includes('Multiagent AI Platform Architecture'));

    const detail = await (await fetch(`${url}/api/missions/${mission.id}`)).json();
    const assist = detail.turns.find((t) => t.role === 'assistant');
    assert.equal(assist.agent, 'claude');
    assert.ok(assist.model.includes('claude-fable-5-2'));

    // Native agent memories endpoint works cleanly
    const memRes = await fetch(`${url}/api/agent-memories`);
    assert.equal(memRes.status, 200);
    const memJson = await memRes.json();
    assert.ok(Array.isArray(memJson.memories));

    await fetch(`${url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agents: { claude: { mode: 'auto' }, codex: { mode: 'auto' }, gemini: { mode: 'auto' } } }),
    });
  } finally {
    await relay.stop();
    cleanup();
  }
});

test('v0.5.0: Two-Way Web Bridge dispatch (free/paid web tabs), Claude Cowork Fan-Out, Memory Bus & Single-Sub Compare', async () => {
  clearWebBridgeState();

  // 1. Natural-language Claude Cowork + Fan-Out Compare intent parsing
  const fanIntent = detectCrossChatHandoffIntent(
    'from my claude cowork drone anemometer chat, compare with codex and antigravity'
  );
  assert.ok(fanIntent);
  assert.equal(fanIntent.sourcePlatform, 'claude-cowork');
  assert.equal(fanIntent.wantsFanOutCompare, true);
  assert.deepEqual(fanIntent.fanOutAgents, ['codex', 'gemini']);

  // 1b. Natural-language "take the antigravity chat for the relay hub ... and branch (from codex)"
  const multiRef = detectCrossChatHandoffIntent(
    'take the antigravity chat for the relay hub and\n1. make a summary\n3. similar to the Relay Hub (from the antigravity) and branch (from codex)'
  );
  assert.ok(multiRef);
  assert.equal(multiRef.sourcePlatform, 'antigravity');
  assert.ok(multiRef.queryTokens.includes('relay'));
  assert.ok(multiRef.extraRefs.some((r) => r.sourcePlatform === 'codex' && r.queryTokens.includes('branch')));

  // 1c. Regression: "continue from the latest antigravity chat and draw me a summary figure" MUST NOT override selected agent (targetAgent stays null!)
  const stayCodex = detectCrossChatHandoffIntent(
    'continue from the latest antigravity chat and draw me a summary figure'
  );
  assert.ok(stayCodex);
  assert.equal(stayCodex.sourcePlatform, 'antigravity');
  assert.equal(stayCodex.targetAgent, null, 'Must keep currently selected composer agent (e.g. Codex) instead of hijacking to Gemini');
  assert.equal(stayCodex.queryTokens.length, 0, 'Latest antigravity chat should match the most recent antigravity session');

  // 2. Non-destructive managed Memory Bus upsert
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-membus-'));
  const targetMd = path.join(tmpDir, 'CLAUDE.md');
  fs.writeFileSync(targetMd, '# My Personal Rules\nAlways keep TypeScript strict.\n', 'utf8');
  upsertManagedBlock(targetMd, `${MARKER_START}\n## Relay Hub\n- Use SQLite WAL\n${MARKER_END}`);
  let content1 = fs.readFileSync(targetMd, 'utf8');
  assert.ok(content1.includes('Always keep TypeScript strict.'));
  assert.ok(content1.includes('Use SQLite WAL'));
  // Second update replaces only inside markers and keeps user text intact
  upsertManagedBlock(targetMd, `${MARKER_START}\n## Relay Hub\n- Updated Decision\n${MARKER_END}`);
  let content2 = fs.readFileSync(targetMd, 'utf8');
  assert.ok(content2.includes('Always keep TypeScript strict.'));
  assert.ok(!content2.includes('Use SQLite WAL'));
  assert.ok(content2.includes('Updated Decision'));
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // 3. End-to-end Live Two-Way Web Bridge (e.g. free Gemini web tab!) + Auto-Indexed ChatGPT Web chat + Split Compare
  const { store, cleanup } = makeTempDb();
  const relay = createRelayServer({ store, port: 0, host: '127.0.0.1', enableWatcher: false });
  const { url } = await relay.start();

  try {
    // Register live open Gemini Web tab heartbeat (simulates free gemini.google.com browser tab)
    const hb = await fetch(`${url}/api/bridge/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'gemini', tabId: 'tab_free_gem', title: 'Gemini Free', url: 'https://gemini.google.com/app' }),
    });
    assert.equal(hb.status, 200);

    // Passive auto-index of a ChatGPT web chat
    const idxRes = await fetch(`${url}/api/bridge/index-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourcePlatform: 'chatgpt',
        title: 'Landing Page Copy',
        url: 'https://chatgpt.com/c/landing-demo',
        turns: [
          { role: 'user', content: 'Draft minimalist landing page hero' },
          { role: 'assistant', content: 'Headline: One memory across every AI.' },
        ],
      }),
    });
    assert.equal(idxRes.status, 200);
    const extList = await (await fetch(`${url}/api/external-sessions?q=Landing`)).json();
    assert.ok(extList.sessions.some((s) => s.source_platform === 'chatgpt-web' && s.title === 'Landing Page Copy'));

    // Set Gemini explicitly to web mode and Claude/Codex to sim mode, then dispatch a real web job!
    await fetch(`${url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agents: { claude: { mode: 'sim' }, codex: { mode: 'sim' }, gemini: { mode: 'web' } } }),
    });

    const { mission } = await (
      await fetch(`${url}/api/missions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Web Bridge Live Dispatch' }),
      })
    ).json();

    // Start chat request to Gemini (which queues a live web tab job)
    const chatPromise = fetch(`${url}/api/missions/${mission.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agents: ['gemini'], prompt: 'Summarize the landing page headline.' }),
    });

    // Simulate Chrome/Edge extension polling & completing the job from the open free Gemini tab
    let claimed = null;
    for (let i = 0; i < 250 && !claimed; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      const jr = await (
        await fetch(`${url}/api/bridge/jobs/next`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ platform: 'gemini' }),
        })
      ).json();
      if (jr.job) claimed = jr.job;
    }
    assert.ok(claimed, 'Expected open Gemini web tab to claim dispatched job');
    assert.ok(claimed.prompt.includes('Summarize the landing page headline.'));

    const compRes = await fetch(`${url}/api/bridge/jobs/${claimed.id}/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Decisions:\n- Keep hero headline under 6 words.\n\nRuled Out:\n- Avoid heavy dark gradients.' }),
    });
    assert.equal(compRes.status, 200);

    const chatRes = await chatPromise;
    assert.equal(chatRes.status, 200);
    await chatRes.text();

    const detail = await (await fetch(`${url}/api/missions/${mission.id}`)).json();
    const gemTurn = detail.turns.find((t) => t.role === 'assistant' && t.agent === 'gemini');
    assert.equal(gemTurn.mode, 'web');
    assert.ok(gemTurn.content.includes('Keep hero headline under 6 words.'));
    assert.ok(detail.memories.some((m) => m.category === 'rejected' && m.content.includes('Avoid heavy dark gradients')));

    // Verify Adaptive Single-Subscription Compare (only Gemini is live -> spawns 2 side-by-side variants with shared compareGroupId!)
    const cmpPromise = fetch(`${url}/api/missions/${mission.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ compare: true, agents: ['claude', 'codex', 'gemini'], prompt: 'Propose tagline options.' }),
    });

    let completedCount = 0;
    for (let i = 0; i < 250 && completedCount < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      const jr = await (
        await fetch(`${url}/api/bridge/jobs/next`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ platform: 'gemini' }),
        })
      ).json();
      if (jr.job) {
        await fetch(`${url}/api/bridge/jobs/${jr.job.id}/complete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: `Variant response #${completedCount + 1}` }),
        });
        completedCount += 1;
      }
    }
    assert.equal(completedCount, 2, 'Single-live-agent Compare should dispatch 2 variants');
    const cmpRes = await cmpPromise;
    assert.equal(cmpRes.status, 200);
    await cmpRes.text();

    const afterCmp = await (await fetch(`${url}/api/missions/${mission.id}`)).json();
    const cmpTurns = afterCmp.turns.filter((t) => t.metadata?.compareGroupId);
    assert.equal(cmpTurns.length, 2);
    assert.equal(cmpTurns[0].metadata.compareGroupId, cmpTurns[1].metadata.compareGroupId);
    assert.ok(cmpTurns[0].metadata.compareSlotLabel);

    await fetch(`${url}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agents: { claude: { mode: 'auto' }, codex: { mode: 'auto' }, gemini: { mode: 'auto' } } }),
    });
  } finally {
    clearWebBridgeState();
    await relay.stop();
    cleanup();
  }
});

test('v0.7.0: Usage-limit detection, reset parsing, LIMIT status API, and live activity SSE metadata', async () => {
  clearAllUsageLimitsCache();

  // 1. Detect usage limits across Claude, Codex, and Gemini error/result messages
  const claudeLim = detectUsageLimit("You've hit your limit · resets 5pm");
  assert.ok(claudeLim?.limited);
  assert.ok(/resets 5pm/i.test(claudeLim.resetText));

  const geminiLim = detectUsageLimit('An unexpected critical error occurred: Resource has been exhausted (Status: 429)');
  assert.ok(geminiLim?.limited);

  const codexLim = detectUsageLimit('HTTP 429 rate_limit_exceeded — try again in 2 hours');
  assert.ok(codexLim?.limited);
  assert.ok(codexLim.resetAt);

  assert.equal(detectUsageLimit('Everything built cleanly with 10/10 passing tests.'), null);

  // 2. Server surfaces usageLimit in /api/status and clears via DELETE /api/usage-limits/:agent
  const { store, cleanup } = makeTempDb();
  const relay = createRelayServer({ store, port: 0, host: '127.0.0.1', enableWatcher: false });
  const { url } = await relay.start();
  try {
    recordUsageLimit('claude', claudeLim);
    const st1 = await (await fetch(`${url}/api/status`)).json();
    assert.equal(st1.agents.claude.usageLimit.limited, true);
    assert.ok(/resets 5pm/i.test(st1.agents.claude.usageLimit.resetText));

    const delRes = await fetch(`${url}/api/usage-limits/claude`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const st2 = await (await fetch(`${url}/api/status`)).json();
    assert.equal(st2.agents.claude.usageLimit, null);
  } finally {
    clearUsageLimit('claude');
    await relay.stop();
    cleanup();
  }
});

test('v0.7.2: Markdown inline code/tables/links, sensible workspace fallback, canonical labels, and watcher summary counts', () => {
  // 1. Markdown inline code preserves `*` without italic corruption, renders safe links and tables
  const mdOut = renderMarkdown(
    'Use `a * b * c` with **bold** and [Docs](https://example.com/docs).\n\n| Agent | Status |\n| --- | --- |\n| Codex | Ready |\n| Antigravity | Web |\n'
  );
  assert.ok(mdOut.includes('<code>a * b * c</code>'), 'Asterisks inside inline code must stay literal');
  assert.ok(!mdOut.includes('<em>'), 'Inline code asterisks must not be turned into <em>');
  assert.ok(mdOut.includes('<strong>bold</strong>'));
  assert.ok(mdOut.includes('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">Docs</a>'));
  assert.ok(mdOut.includes('<table class="md-table">'));
  assert.ok(mdOut.includes('<td>Antigravity</td>'));

  // Unsafe javascript: links must not be rendered as clickable anchors
  const xssOut = renderMarkdown('[click](javascript:alert(1))');
  assert.ok(!xssOut.includes('<a '));

  // 2. Default workspace never points to AppData\Local\RelayHub\app
  const resolved = resolveSensibleDefaultWorkspace('C:\\Users\\demo\\AppData\\Local\\RelayHub\\app');
  assert.ok(!/[\\/]AppData[\\/]Local[\\/]RelayHub(?:[\\/]app)?$/i.test(resolved));

  // 3. Canonical agent labels (Claude Code / Codex / Antigravity) override stale saved labels
  const prevCfg = loadConfig();
  try {
    saveConfig({
      ...prevCfg,
      defaultWorkspace: 'C:\\Users\\demo\\AppData\\Local\\RelayHub\\app',
      agents: {
        ...prevCfg.agents,
        claude: { ...prevCfg.agents.claude, label: 'Legacy Claude' },
        gemini: { ...prevCfg.agents.gemini, label: 'Gemini / Antigravity' },
      },
    });
    const reloaded = loadConfig();
    assert.equal(reloaded.agents.claude.label, 'Claude Code');
    assert.equal(reloaded.agents.codex.label, 'Codex');
    assert.equal(reloaded.agents.gemini.label, 'Antigravity');
    assert.ok(!/[\\/]AppData[\\/]Local[\\/]RelayHub(?:[\\/]app)?$/i.test(reloaded.defaultWorkspace));
  } finally {
    saveConfig(prevCfg);
  }

  // 4. Watcher status includes claudeCowork and webBridge keys
  const { store, cleanup } = makeTempDb();
  try {
    const watcher = createSessionWatcher(store, 60);
    const st = watcher.getStatus();
    assert.equal(typeof st.claudeCowork, 'number');
    assert.equal(typeof st.webBridge, 'number');
  } finally {
    cleanup();
  }

  // 5. v0.7.3: Strict usage-limit detection MUST NOT false-positive on normal prose mentioning rate/usage limits
  const auditProse =
    'The audit of all 8 areas is finished and the full report is at report.md.\n' +
    'Finding #12: Handle rate_limit_error and usage limit reached messages gracefully across adapters.\n' +
    'I changed nothing in the project and ran no tests.';
  assert.equal(
    detectUsageLimit(auditProse, { strict: true }),
    null,
    'Normal assistant prose mentioning rate limits must not trigger false-positive LIMIT'
  );
  const realTrailingCap = "Working on it...\n\nYou've hit your limit · resets 5pm";
  const strictHit = detectUsageLimit(realTrailingCap, { strict: true });
  assert.ok(strictHit?.limited, 'Genuine trailing Claude limit cap must still be detected in strict mode');
  assert.ok(/resets 5pm/i.test(strictHit.resetText));
});

