// Web chats as destinations: the brief they get, and their answer coming back into the thread.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-webchat-'));
process.env.RELAY_DATA_DIR = path.join(dir, 'data');
process.env.USERPROFILE = dir;
process.env.HOME = dir;
const { createRelayServer } = await import('../src/server.mjs');
const { getAuthToken } = await import('../src/security.mjs');
const { openDb } = await import('../src/db.mjs');
const { compileHandoffPacket, formatHandoffPrompt } = await import('../src/handoff.mjs');

const store = openDb(path.join(dir, 'test.db'));
const relay = createRelayServer({ port: 0, store, enableWatcher: false });
const { url } = await relay.start();
after(async () => {
  await relay.stop();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
const call = async (route, body) => {
  const res = await fetch(new URL(route, url), {
    method: body ? 'POST' : 'GET',
    headers: { 'x-relay-token': getAuthToken(), 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, ...(await res.json()) };
};

const mission = store.createMission({ title: 'Pump controller', objective: 'Tune the pump', workspacePath: dir });
store.addTurn({ missionId: mission.id, role: 'user', agent: 'user', content: 'Which gain should we use?' });
store.addTurn({ missionId: mission.id, role: 'assistant', agent: 'claude', content: 'Use a gain of 0.42 for now.' });
const at = (chat, action) => `/api/missions/${mission.id}/web-chat/${chat}/${action}`;

test('a web chat gets the conversation and the request, but nothing only an agent could use', async () => {
  const { text, url: open } = await call(at('chatgpt', 'preview'), { request: 'Check the gain' });
  assert.match(text, /Which gain should we use\?/);
  assert.match(text, /gain of 0\.42/);
  assert.ok(text.trimEnd().endsWith('Check the gain'));
  assert.ok(!text.includes(dir) && !/MCP|trn_/.test(text), text);
  assert.equal(open, 'https://chatgpt.com/');
  assert.equal(store.getRecentTurns(mission.id, 10).length, 2, 'a preview saves nothing');
});

test('the pasted answer joins the thread, and the next agent sees question and answer', async () => {
  assert.equal((await call(at('chatgpt', 'send'), { request: 'Check the gain' })).turn.metadata.toChat, 'chatgpt');
  assert.equal((await call(at('chatgpt', 'reply'), { text: '  ' })).status, 400);
  const { turn } = await call(at('chatgpt', 'reply'), { text: 'The gain should be 0.37.' });
  assert.equal(turn.metadata.sourceLabel, 'ChatGPT');
  const { packet } = compileHandoffPacket(store, store.getMission(mission.id), { toAgent: 'codex' });
  const prompt = formatHandoffPrompt(packet, 'Apply it');
  assert.match(prompt, /\(sent to ChatGPT\) Check the gain/);
  assert.match(prompt, /### ChatGPT[\s\S]*0\.37/);
});

test('a connected tab gets the brief, and its answer is saved without pasting', async () => {
  assert.equal((await call(at('gemini', 'send'), { request: 'x', viaTab: true })).status, 409);
  await call('/api/bridge/heartbeat', { platform: 'gemini', tabId: 't1' });
  assert.equal((await call(at('gemini', 'send'), { request: 'Second opinion?', viaTab: true })).started, true);
  const { job } = await call('/api/bridge/jobs/next', { platform: 'gemini' });
  assert.match(job.prompt, /Second opinion\?$/);
  await call(`/api/bridge/jobs/${job.id}/complete`, { text: 'I agree with 0.37.' });
  for (let i = 0; i < 100 && (await call('/api/runs')).runs.length; i += 1) await new Promise((r) => setTimeout(r, 20));
  const last = store.getRecentTurns(mission.id, 1)[0];
  assert.equal(last.content, 'I agree with 0.37.');
  assert.equal(last.metadata.sourceLabel, 'Gemini chat');
});

test('a web chat never sees where the files are', async () => {
  const { withoutLocalPaths } = await import('../src/web-chats.mjs');
  const ws = 'C:\\Users\\Some One\\My Work\\pump';
  if (process.platform === 'win32') {
    // In code, these are routes of a web app.
    for (const code of ["router.push('/home/settings')", 'GET /Users/1', '[Guide](/home/guide)']) assert.equal(withoutLocalPaths(code, ws), code);
  }
  const mac = (text) => withoutLocalPaths(text, '/Users/some one/My Work/pump');
  assert.equal(mac('Created [plan.md](/Users/some one/My Work/pump/plan.md).'), 'Created plan.md.');
  assert.equal(mac('see /Users/bob/x.txt'), 'see ~/x.txt');
  assert.equal(mac('[docs](https://a.b/Users/x)'), '[docs](https://a.b/Users/x)');
  assert.equal(withoutLocalPaths('in /private/var/folders/a/ws', '/var/folders/a/ws'), 'in the project folder');
  const clean = (text) => withoutLocalPaths(text, ws);
  assert.equal(clean('Created [plan.md](file:///C:/Users/Some%20One/My%20Work/pump/plan.md).'), 'Created plan.md.');
  assert.equal(clean('See [a.mjs](/C:/Users/Some One/My Work/pump/a.mjs)'), 'See a.mjs');
  assert.equal(clean('Ran node "c:/users/some one/My Work/pump/src/a.mjs"'), 'Ran node "src/a.mjs"');
  assert.equal(clean('In C:\\Users\\Some One\\My Work\\pump.'), 'In the project folder.');
  assert.equal(clean('{"p":"C:\\\\Users\\\\someone\\\\x.txt"}'), '{"p":"~\\\\x.txt"}');
  assert.equal(clean('[docs](https://a.b/C:/x) and pump/a.mjs, ratio 3:1/2'), '[docs](https://a.b/C:/x) and pump/a.mjs, ratio 3:1/2');

  const local = store.createMission({ title: 'Paths', objective: '', workspacePath: dir });
  store.addTurn({ missionId: local.id, role: 'user', agent: 'user', content: 'Write it' });
  store.addTurn({ missionId: local.id, role: 'assistant', agent: 'gemini', content: `Created [w.md](file:///${dir.replace(/\\/g, '/')}/w.md) in ${dir}` });
  const { text } = await call(`/api/missions/${local.id}/web-chat/chatgpt/preview`, { request: 'Go' });
  assert.match(text, /### Antigravity\nCreated w\.md in the project folder/);
  assert.ok(!text.includes(path.basename(dir)), text);
});

test('unknown chats are refused', async () => {
  assert.equal((await call(at('constructor', 'preview'), {})).status, 404);
});

test('a thread nobody named takes its name from the first request', async () => {
  const { titleFromRequest } = await import('../src/server.mjs');
  assert.equal(titleFromRequest('New thread', '/chain @gemini -> @claude Plan the pump.\nMore text'), 'Plan the pump');
  assert.equal(titleFromRequest('My own name', 'Plan the pump'), null);
  assert.ok(titleFromRequest('Mission 4', 'word '.repeat(40)).length <= 53);
});
