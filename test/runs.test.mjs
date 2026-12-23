import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-runs-'));
process.env.RELAY_DATA_DIR = dataDir;
const { createRelayServer } = await import('../src/server.mjs');
const { getAuthToken } = await import('../src/security.mjs');
const { openDb } = await import('../src/db.mjs');
const { compileHandoffPacket, formatHandoffPrompt } = await import('../src/handoff.mjs');
const { detectCrossChatHandoffIntent, extractExternalSessionContext, harvestExternalSessions } = await import('../src/harvester.mjs');

const headers = () => ({ 'content-type': 'application/json', 'x-relay-token': getAuthToken() });
const db = openDb();
const store = db.store || db;
const relay = createRelayServer({ port: 0, enableWatcher: false });
const { url } = await relay.start();
await fetch(`${url}/api/config`, {
  method: 'PUT',
  headers: headers(),
  body: JSON.stringify({ agents: { claude: { mode: 'sim' }, codex: { mode: 'sim' }, gemini: { mode: 'sim' } } }),
});
test.after(async () => {
  await relay.stop();
  try {
    store.close?.();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // the runner's sandbox is deleted as a whole
  }
});

const send = (id, body, signal) =>
  fetch(`${url}/api/missions/${id}/chat`, { method: 'POST', headers: headers(), body: JSON.stringify(body), signal });
const newMission = async (title) =>
  (await (await fetch(`${url}/api/missions`, { method: 'POST', headers: headers(), body: JSON.stringify({ title }) })).json()).mission;
const turnsOf = async (id) => (await (await fetch(`${url}/api/missions/${id}`, { headers: headers() })).json()).turns;

test('closing the window leaves the work running, and a new window picks it up where it is', async () => {
  const mission = await newMission('Close the window');
  const first = new AbortController();
  const res = await send(mission.id, { prompt: '/chain @claude -> @codex explain something long' }, first.signal);
  const reader = res.body.getReader();
  let seen = '';
  while (!seen.includes('event: chunk')) seen += Buffer.from((await reader.read()).value).toString('utf8');
  first.abort();

  const { runs } = await (await fetch(`${url}/api/runs`, { headers: headers() })).json();
  assert.equal(runs[0].missionId, mission.id);

  const again = await fetch(`${url}/api/missions/${mission.id}/run`, { headers: headers() });
  assert.match(again.headers.get('content-type'), /event-stream/);
  const rest = await again.text(); // ends when the run ends
  assert.match(rest, /event: user_turn/, 'the new window is told what was asked');
  assert.match(rest, /event: done/);

  const replies = (await turnsOf(mission.id)).filter((t) => t.role === 'assistant');
  assert.deepEqual(replies.map((t) => t.agent), ['claude', 'codex'], 'both steps finished without a window');
  assert.ok(replies.every((t) => !t.metadata?.error));

  const idle = await (await fetch(`${url}/api/missions/${mission.id}/run`, { headers: headers() })).json();
  assert.equal(idle.active, false);
});

test('two chats can work at the same time', async () => {
  const [a, b] = [await newMission('A'), await newMission('B')];
  const both = await Promise.all([send(a.id, { prompt: 'one' }), send(b.id, { prompt: 'two' })]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  for (const r of both) assert.match(await r.text(), /event: done/);
});

test('a transfer carries the whole reply, code and last line included', () => {
  const mission = store.createMission({ title: 'Whole transfer' });
  const code = 'function add(a, b) {\n  return a + b;\n}';
  const long = `${'Background sentence about the design. '.repeat(120)}\n\n\`\`\`js\n${code}\n\`\`\`\n\nThe separator is a tilde.`;
  store.addTurn({ missionId: mission.id, role: 'user', agent: 'user', content: 'Write the spec' });
  store.addTurn({ missionId: mission.id, role: 'assistant', agent: 'claude', content: long });
  const now = store.addTurn({ missionId: mission.id, role: 'user', agent: 'user', content: 'Implement the spec' });
  const prompt = formatHandoffPrompt(
    compileHandoffPacket(store, mission, { toAgent: 'codex', currentPrompt: 'Implement the spec' }).packet,
    'Implement the spec'
  );
  assert.ok(prompt.includes('The separator is a tilde.'), 'the last line arrives');
  assert.ok(prompt.includes(code), 'line breaks in code survive');
  assert.equal(prompt.split('Implement the spec').length - 1, 1, 'the new request is not repeated');
  const own = compileHandoffPacket(store, mission, { toAgent: 'codex', beforeTurnId: now.id }).packet;
  assert.equal(own.recent_turns.length, 2);
});

test('a very long chat stays within its budget and keeps the newest messages', () => {
  const mission = store.createMission({ title: 'Long chat' });
  for (let i = 0; i < 30; i += 1) {
    store.addTurn({ missionId: mission.id, role: 'assistant', agent: 'claude', content: `START${i} ${'x'.repeat(9000)} END${i}` });
  }
  const { packet } = compileHandoffPacket(store, mission, { toAgent: 'codex' });
  const size = packet.recent_turns.reduce((n, t) => n + t.excerpt.length, 0);
  assert.ok(size <= 50000, String(size));
  assert.match(packet.recent_turns.at(-1).excerpt, /^START29 x+ END29$/, 'the newest is whole');
  assert.match(packet.recent_turns[0].excerpt, /START\d+ [\s\S]*characters left out[\s\S]*END\d+$/, 'older ones keep both ends');
  assert.ok(packet.earlier_turns_left_out > 0);
});

test('a chat pulled in from another app keeps its code and its ending', () => {
  const file = path.join(dataDir, 'chat.jsonl');
  const text = `${'Long answer. '.repeat(200)}\n\`\`\`py\nfor x in y:\n    print(x)\n\`\`\`\nFinal: use port 8123.`;
  fs.writeFileSync(file, `${JSON.stringify({ type: 'assistant', message: { content: text } })}\n`);
  const out = extractExternalSessionContext({ source_platform: 'claude', title: 'Other chat', raw_path: file });
  assert.ok(out.includes('for x in y:\n    print(x)') && out.includes('Final: use port 8123.'));
});

test('words about the open chat do not pull in some other chat', () => {
  for (const text of [
    'Review slugify.mjs against the original spec from this chat.',
    'continue where you left off',
    'Continue from the previous step and fix the tests',
    'resume where we stopped in this conversation',
  ]) {
    assert.equal(detectCrossChatHandoffIntent(text), null, text);
  }
  assert.equal(detectCrossChatHandoffIntent('take my claude chat about the pump and continue')?.namesAChat, true);
  assert.equal(detectCrossChatHandoffIntent('continue from codex')?.namesAChat, false);
});

test("Relay's own agent runs are not offered back as other chats", () => {
  const dir = path.join(os.homedir(), '.claude', 'projects', 'C--work');
  assert.match(dir, /relay-test-/, 'run this through npm test: it needs the throwaway profile');
  fs.mkdirSync(dir, { recursive: true });
  const line = (text) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n${'{}\n'.repeat(8000)}`;
  fs.writeFileSync(path.join(dir, 'mine.jsonl'), line('Plan the pump controller') + line('and the valve'));
  fs.writeFileSync(path.join(dir, 'relay.jsonl'), line('# Relay Cross-Agent Handoff Context\nYou are taking over') + line('later text'));
  harvestExternalSessions(store);
  const titles = store.listExternalSessions(20).map((s) => s.title);
  assert.ok(titles.some((t) => t.includes('Plan the pump')), titles.join(' | '));
  assert.ok(!titles.some((t) => /Relay Cross-Agent|later text/.test(t)), titles.join(' | '));
});
