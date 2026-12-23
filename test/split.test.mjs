import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { createRelayServer } from '../src/server.mjs';
import { clearWebBridgeState } from '../src/web-bridge.mjs';
import { getAuthToken } from '../src/security.mjs';
import { assignSplitTasks, detectSplit, formatSplitText, parseSplitText } from '../public/split.js';

// ---------------------------------------------------------------------------
// Reading a split out of what the person typed
// ---------------------------------------------------------------------------

test('lines that start with an agent name become that agent\'s task, and the text above them is the shared goal', () => {
  const split = detectSplit(
    'Add login to the app.\n@claude build the API\n@codex: write the tests\n@antigravity - update the README'
  );
  assert.deepEqual(split, {
    command: false,
    brief: 'Add login to the app.',
    tasks: [
      { target: 'claude', task: 'build the API' },
      { target: 'codex', task: 'write the tests' },
      { target: 'gemini', task: 'update the README' },
    ],
  });
});

test('a task keeps the lines under it until the next agent line', () => {
  const split = detectSplit('@claude refactor auth\n- keep the old routes\n\n- add tests\n@others review what Claude changes');
  assert.deepEqual(split.tasks, [
    { target: 'claude', task: 'refactor auth\n- keep the old routes\n\n- add tests' },
    { target: 'others', task: 'review what Claude changes' },
  ]);
  assert.equal(split.brief, '');
});

test('an ordinary message is not mistaken for a split', () => {
  assert.equal(detectSplit('@claude fix the login bug'), null, 'one agent, one task: a normal message');
  assert.equal(detectSplit('@claude do A\n@claude do B'), null, 'the same agent twice is still one recipient');
  assert.equal(detectSplit('send it to\n@home later'), null, 'an @word that is not an agent');
  assert.equal(detectSplit('/ship build it\n@claude api\n@codex tests'), null, 'another slash command keeps its meaning');
  assert.equal(detectSplit('@all compare this\n@claude a\n@codex b'), null, '@all keeps its meaning');
  assert.equal(detectSplit('@claude\n@codex write tests'), null, 'a task that is still empty');
  assert.equal(detectSplit('/splitter @claude a\n@codex b'), null, 'a different command that merely starts with /split');
});

test('/split accepts a single assignment, and with no assignment leaves the whole job for the lead to divide', () => {
  assert.deepEqual(detectSplit('/split @codex write the tests'), {
    command: true,
    brief: '',
    tasks: [{ target: 'codex', task: 'write the tests' }],
  });
  assert.deepEqual(detectSplit('/split Ship the billing page'), {
    command: true,
    brief: 'Ship the billing page',
    tasks: [],
  });
  assert.deepEqual(detectSplit('/delegate @gemini plan it').tasks, [{ target: 'gemini', task: 'plan it' }]);
  assert.deepEqual(detectSplit('/split'), { command: true, brief: '', tasks: [] });
});

test('@others means every connected agent that has no task of its own', () => {
  const tasks = [
    { target: 'claude', task: 'build' },
    { target: 'others', task: 'review' },
  ];
  assert.deepEqual(assignSplitTasks(tasks, { connected: ['claude', 'codex', 'gemini'] }), [
    { agent: 'claude', task: 'build' },
    { agent: 'codex', task: 'review' },
    { agent: 'gemini', task: 'review' },
  ]);
  assert.deepEqual(assignSplitTasks(tasks, { connected: ['claude', 'gemini'] }), [
    { agent: 'claude', task: 'build' },
    { agent: 'gemini', task: 'review' },
  ]);
});

test('with one connected agent, @others becomes a second task for it rather than going to an agent that cannot answer', () => {
  const tasks = [
    { target: 'claude', task: 'build' },
    { target: 'others', task: 'review' },
  ];
  assert.deepEqual(assignSplitTasks(tasks, { connected: ['claude'] }), [
    { agent: 'claude', task: 'build' },
    { agent: 'claude', task: 'review' },
  ]);
});

test('with nothing connected, @others still names the remaining agents', () => {
  const tasks = [
    { target: 'codex', task: 'build' },
    { target: 'others', task: 'review' },
  ];
  assert.deepEqual(assignSplitTasks(tasks, { connected: [] }), [
    { agent: 'codex', task: 'build' },
    { agent: 'claude', task: 'review' },
    { agent: 'gemini', task: 'review' },
  ]);
});

test('a plan written by an AI is read even when it is dressed up as a markdown list', () => {
  const reply = [
    'Here is how I would divide it:',
    '',
    '```',
    '- **@claude**: build the API',
    '2. `@codex` — write the tests',
    '* @gemini update the docs',
    '```',
    '',
    'Let me know if you want changes.',
  ].join('\n');
  assert.deepEqual(parseSplitText(reply, { lenient: true }).tasks, [
    { target: 'claude', task: 'build the API' },
    { target: 'codex', task: 'write the tests' },
    { target: 'gemini', task: 'update the docs' },
  ]);
});

test('a split written out as text reads back as the same split', () => {
  const split = {
    brief: 'Add login.',
    tasks: [
      { target: 'claude', task: 'build the API\nkeep the old routes' },
      { target: 'others', task: 'review it' },
    ],
  };
  const text = formatSplitText(split);
  assert.equal(text, 'Add login.\n\n@claude build the API\nkeep the old routes\n@others review it');
  assert.deepEqual(parseSplitText(text), split);
});

// ---------------------------------------------------------------------------
// Running a split: the test plays the three agents through the Web Bridge, so it sees the
// exact prompt each one receives and decides what each one answers.
// ---------------------------------------------------------------------------

const rawFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const target = typeof input === 'string' ? input : input?.url || '';
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(target)) return rawFetch(input, init);
  const headers = new Headers(init.headers || {});
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${getAuthToken()}`);
  return rawFetch(input, { ...init, headers });
};

const JSON_HEADERS = { 'content-type': 'application/json' };
const AGENTS = ['claude', 'codex', 'gemini'];
const WEB_TAB = {
  claude: { platform: 'claude', url: 'https://claude.ai/new' },
  codex: { platform: 'chatgpt', url: 'https://chatgpt.com/' },
  gemini: { platform: 'gemini', url: 'https://gemini.google.com/app' },
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRelay(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-split-'));
  const store = openDb(path.join(dir, 'test.db'));
  const relay = createRelayServer({ store, port: 0, host: '127.0.0.1', enableWatcher: false });
  const { url } = await relay.start();
  try {
    await run(url);
  } finally {
    // A failed assertion skips the test's own stop(); never leave a player polling a dead server.
    for (const player of [...activePlayers]) await player.stop();
    clearWebBridgeState();
    await relay.stop();
    try {
      store.close();
    } catch {
      // already closed
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The listed agents answer through a (test-driven) browser tab; the rest are not connected. */
async function connect(url, connected) {
  const agents = {};
  for (const id of AGENTS) agents[id] = { mode: connected.includes(id) ? 'web' : 'sim' };
  await fetch(`${url}/api/config`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ agents }) });
  for (const id of connected) {
    const res = await fetch(`${url}/api/bridge/heartbeat`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ platform: WEB_TAB[id].platform, tabId: `tab_${id}`, title: id, url: WEB_TAB[id].url }),
    });
    assert.equal(res.status, 200);
  }
}

/**
 * Plays the connected agents: claims every prompt Relay sends out and answers it with
 * `reply(agent, prompt, nthJobForThatAgent)`. A reply of `{ error }` makes that agent fail.
 */
const activePlayers = new Set();

function playAgents(url, reply) {
  const seen = [];
  const perAgent = { claude: 0, codex: 0, gemini: 0 };
  const answering = [];
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      let idle = true;
      for (const agent of AGENTS) {
        if (stopped) break;
        const claimed = await (
          await fetch(`${url}/api/bridge/jobs/next`, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ platform: WEB_TAB[agent].platform }),
          })
        ).json();
        if (!claimed.job) continue;
        idle = false;
        perAgent[agent] += 1;
        const nth = perAgent[agent];
        seen.push({ agent, prompt: claimed.job.prompt });
        answering.push(
          (async () => {
            const answer = await reply(agent, claimed.job.prompt, nth);
            await fetch(`${url}/api/bridge/jobs/${claimed.job.id}/complete`, {
              method: 'POST',
              headers: JSON_HEADERS,
              body: JSON.stringify(typeof answer === 'string' ? { text: answer } : answer),
            });
          })()
        );
      }
      if (idle) await sleep(10);
    }
  })();
  const player = {
    seen,
    async stop() {
      stopped = true;
      activePlayers.delete(player);
      await loop.catch(() => {});
      await Promise.allSettled(answering);
    },
  };
  activePlayers.add(player);
  return player;
}

async function newMission(url, title) {
  const res = await fetch(`${url}/api/missions`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ title }) });
  return (await res.json()).mission;
}

async function chat(url, missionId, body) {
  const res = await fetch(`${url}/api/missions/${missionId}/chat`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status !== 200) return { status: res.status, error: JSON.parse(text).error, events: [] };
  const events = text
    .split('\n\n')
    .map((block) => {
      let event = '';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      return event && data ? { event, data: JSON.parse(data) } : null;
    })
    .filter(Boolean);
  return { status: 200, events };
}

async function turnsOf(url, missionId) {
  return (await (await fetch(`${url}/api/missions/${missionId}`)).json()).turns;
}

/** The "Your task" part of a worker prompt: what that agent was told to do itself. */
function ownTask(prompt) {
  const start = prompt.lastIndexOf('## Your task');
  assert.notEqual(start, -1, 'the prompt has a "Your task" section');
  const rest = prompt.slice(start + 3);
  const end = rest.indexOf('\n## ');
  return end === -1 ? rest : rest.slice(0, end);
}

test('a typed split gives each agent its own task, and they work at the same time', async () => {
  await withRelay(async (url) => {
    await connect(url, AGENTS);
    const mission = await newMission(url, 'Typed split');
    let claimedWhenFirstAnswered = 0;
    const agents = playAgents(url, async (agent) => {
      // Hold every answer until both workers have been handed their prompt.
      for (let i = 0; i < 300 && agents.seen.length < 2; i += 1) await sleep(10);
      if (!claimedWhenFirstAnswered) claimedWhenFirstAnswered = agents.seen.length;
      return `${agent} report`;
    });
    const res = await chat(url, mission.id, {
      agents: ['claude'],
      prompt: 'We are adding login.\n@claude build the API\n@codex write the tests',
    });
    await agents.stop();

    assert.equal(res.status, 200);
    assert.equal(claimedWhenFirstAnswered, 2, 'both agents were already working before either one finished');
    assert.deepEqual(agents.seen.map((s) => s.agent).sort(), ['claude', 'codex']);

    const claudePrompt = agents.seen.find((s) => s.agent === 'claude').prompt;
    const codexPrompt = agents.seen.find((s) => s.agent === 'codex').prompt;
    assert.match(ownTask(claudePrompt), /build the API/);
    assert.doesNotMatch(ownTask(claudePrompt), /write the tests/);
    assert.match(ownTask(codexPrompt), /write the tests/);
    assert.doesNotMatch(ownTask(codexPrompt), /build the API/);
    assert.match(claudePrompt, /We are adding login\./, 'the shared goal reaches each agent');
    assert.match(claudePrompt, /Codex[^\n]*write the tests/, 'each agent is told what the others are doing');

    const turns = await turnsOf(url, mission.id);
    const userTurn = turns.find((t) => t.role === 'user');
    assert.equal(userTurn.mode, 'split');
    assert.deepEqual(userTurn.metadata.targetAgents, ['claude', 'codex']);
    assert.deepEqual(userTurn.metadata.split.tasks, [
      { agent: 'claude', task: 'build the API' },
      { agent: 'codex', task: 'write the tests' },
    ]);

    const replies = turns.filter((t) => t.role === 'assistant');
    assert.deepEqual(replies.map((t) => t.agent).sort(), ['claude', 'codex'], 'Gemini had no task, so it stays out');
    for (const reply of replies) {
      assert.equal(reply.content, `${reply.agent} report`);
      assert.equal(reply.metadata.splitRole, 'worker');
      assert.equal(reply.metadata.splitGroupId, userTurn.metadata.split.groupId);
    }
    assert.equal(replies.find((t) => t.agent === 'codex').metadata.splitTask, 'write the tests');

    const starts = res.events.filter((e) => e.event === 'agent_start').map((e) => e.data);
    assert.deepEqual(
      starts.map((s) => [s.agent, s.splitRole, s.splitTask, s.splitIndex, s.splitTotal]).sort(),
      [
        ['claude', 'worker', 'build the API', 0, 2],
        ['codex', 'worker', 'write the tests', 1, 2],
      ]
    );
    assert.ok(res.events.some((e) => e.event === 'done'));
  });
});

test('the Split panel sends tasks without any typed text, and "one after another" lets each agent build on the last', async () => {
  await withRelay(async (url) => {
    await connect(url, AGENTS);
    const mission = await newMission(url, 'Panel split');
    const agents = playAgents(url, (agent) => `${agent.toUpperCase()}-REPORT`);
    const res = await chat(url, mission.id, {
      agents: ['claude'],
      prompt: '',
      split: {
        order: 'sequence',
        tasks: [
          { agent: 'gemini', task: 'draft the schema' },
          { agent: 'claude', task: 'build on the schema' },
        ],
      },
    });
    await agents.stop();

    assert.equal(res.status, 200);
    assert.deepEqual(agents.seen.map((s) => s.agent), ['gemini', 'claude']);
    assert.match(agents.seen[1].prompt, /GEMINI-REPORT/, 'the second agent starts after the first one has reported');
    assert.match(ownTask(agents.seen[1].prompt), /build on the schema/);

    const turns = await turnsOf(url, mission.id);
    const userTurn = turns.find((t) => t.role === 'user');
    assert.equal(userTurn.content, '@gemini draft the schema\n@claude build on the schema');
    assert.equal(userTurn.metadata.split.order, 'sequence');
    const replies = turns.filter((t) => t.role === 'assistant');
    assert.deepEqual(replies.map((t) => [t.agent, t.metadata.splitOrder]), [
      ['gemini', 'sequence'],
      ['claude', 'sequence'],
    ]);
  });
});

test('"finish with one summary" has the lead combine the reports once the workers are done', async () => {
  await withRelay(async (url) => {
    await connect(url, AGENTS);
    const mission = await newMission(url, 'Split with summary');
    const agents = playAgents(url, (agent) => (agent === 'gemini' ? 'COMBINED RESULT' : `${agent} did its part`));
    const res = await chat(url, mission.id, {
      agents: ['codex'],
      prompt: 'Ship billing.',
      split: {
        summarize: true,
        lead: 'gemini',
        tasks: [
          { agent: 'claude', task: 'backend' },
          { agent: 'codex', task: 'frontend' },
        ],
      },
    });
    await agents.stop();

    assert.equal(res.status, 200);
    assert.equal(agents.seen.length, 3);
    const summaryJob = agents.seen[2];
    assert.equal(summaryJob.agent, 'gemini');
    assert.match(summaryJob.prompt, /claude did its part/);
    assert.match(summaryJob.prompt, /codex did its part/);
    assert.match(summaryJob.prompt, /Ship billing\./);

    const replies = (await turnsOf(url, mission.id)).filter((t) => t.role === 'assistant');
    const last = replies[replies.length - 1];
    assert.equal(last.agent, 'gemini');
    assert.equal(last.metadata.splitRole, 'summary');
    assert.equal(last.content, 'COMBINED RESULT');
  });
});

test('@others reaches the connected agents that have no task of their own, and nobody else', async () => {
  await withRelay(async (url) => {
    await connect(url, ['claude', 'codex']);
    const mission = await newMission(url, 'Others split');
    const agents = playAgents(url, (agent) => `${agent} ok`);
    const res = await chat(url, mission.id, { agents: ['claude'], prompt: '@claude build it\n@others review the build' });
    await agents.stop();

    assert.equal(res.status, 200);
    assert.deepEqual(agents.seen.map((s) => s.agent).sort(), ['claude', 'codex']);
    assert.match(ownTask(agents.seen.find((s) => s.agent === 'codex').prompt), /review the build/);
    const replies = (await turnsOf(url, mission.id)).filter((t) => t.role === 'assistant');
    assert.deepEqual(replies.map((t) => t.agent).sort(), ['claude', 'codex'], 'Gemini is not connected, so it gets nothing');
  });
});

test('/split with no assignments has the lead divide the job, then runs that plan and sums it up', async () => {
  await withRelay(async (url) => {
    await connect(url, AGENTS);
    const mission = await newMission(url, 'Auto split');
    const agents = playAgents(url, (agent, prompt, nth) => {
      if (agent !== 'claude') return `${agent} finished`;
      if (nth === 1) return 'Plan:\n- **@claude**: build the API\n- @codex: write the tests\n- @gemini — update the docs';
      return nth === 2 ? 'claude finished' : 'EVERYTHING IS DONE';
    });
    const res = await chat(url, mission.id, { agents: ['claude'], prompt: '/split Ship the billing page' });
    await agents.stop();

    assert.equal(res.status, 200);
    const planJob = agents.seen[0];
    assert.equal(planJob.agent, 'claude', 'the selected agent leads');
    assert.match(planJob.prompt, /Ship the billing page/);
    assert.match(planJob.prompt, /@codex/);
    assert.match(planJob.prompt, /@gemini/);

    const workerJobs = agents.seen.slice(1, 4);
    assert.deepEqual(workerJobs.map((s) => s.agent).sort(), ['claude', 'codex', 'gemini']);
    assert.match(ownTask(workerJobs.find((s) => s.agent === 'codex').prompt), /write the tests/);
    assert.match(ownTask(workerJobs.find((s) => s.agent === 'gemini').prompt), /update the docs/);
    assert.match(ownTask(workerJobs.find((s) => s.agent === 'claude').prompt), /build the API/);

    const turns = await turnsOf(url, mission.id);
    assert.equal(turns.find((t) => t.role === 'user').metadata.split.auto, true);
    const replies = turns.filter((t) => t.role === 'assistant');
    assert.deepEqual(
      replies.map((t) => t.metadata.splitRole),
      ['plan', 'worker', 'worker', 'worker', 'summary']
    );
    assert.equal(replies[4].agent, 'claude');
    assert.equal(replies[4].content, 'EVERYTHING IS DONE');
  });
});

test('when the lead returns no usable plan, nothing is handed out and the chat says so', async () => {
  await withRelay(async (url) => {
    await connect(url, ['claude', 'codex']);
    const mission = await newMission(url, 'Auto split without a plan');
    const agents = playAgents(url, () => 'I am not sure how to divide this.');
    const res = await chat(url, mission.id, { agents: ['claude'], prompt: '/split Ship it' });
    await agents.stop();

    assert.equal(res.status, 200);
    assert.equal(agents.seen.length, 1, 'only the planning request went out');
    const replies = (await turnsOf(url, mission.id)).filter((t) => t.role === 'assistant');
    assert.deepEqual(replies.map((t) => t.metadata.splitRole), ['plan', 'note']);
    assert.match(replies[1].content, /nothing was handed out/i);
    assert.ok(res.events.some((e) => e.event === 'done'));
  });
});

test('one agent failing does not stop the others, and its failure stays with the split', async () => {
  await withRelay(async (url) => {
    await connect(url, ['claude', 'codex']);
    const mission = await newMission(url, 'Split with a failure');
    const agents = playAgents(url, (agent) => (agent === 'claude' ? { error: 'the tab crashed' } : 'codex ok'));
    const res = await chat(url, mission.id, { agents: ['claude'], prompt: '@claude build it\n@codex test it' });
    await agents.stop();

    assert.equal(res.status, 200);
    const replies = (await turnsOf(url, mission.id)).filter((t) => t.role === 'assistant');
    const failed = replies.find((t) => t.agent === 'claude');
    const worked = replies.find((t) => t.agent === 'codex');
    assert.equal(failed.metadata.error, true);
    assert.equal(failed.metadata.splitRole, 'worker');
    assert.equal(failed.metadata.splitTask, 'build it');
    assert.equal(failed.metadata.splitGroupId, worked.metadata.splitGroupId);
    assert.equal(worked.content, 'codex ok');
  });
});

test('a split that cannot run is refused before anything is saved or sent', async () => {
  await withRelay(async (url) => {
    await connect(url, AGENTS);
    const mission = await newMission(url, 'Refused splits');
    const agents = playAgents(url, () => 'should never be asked');
    const sevenTasks = Array.from({ length: 7 }, (_, i) => ({ agent: 'claude', task: `task ${i + 1}` }));
    const refused = [
      { prompt: '/split' },
      { prompt: '', split: { tasks: [] } },
      { prompt: 'x', split: { tasks: [{ agent: 'bard', task: 'do it' }] } },
      { prompt: 'x', split: { tasks: [{ agent: 'claude', task: '   ' }] } },
      { prompt: 'x', split: { tasks: sevenTasks } },
      { prompt: '', split: { auto: true } },
    ];
    for (const body of refused) {
      const res = await chat(url, mission.id, { agents: ['claude'], ...body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.ok(res.error && res.error.length > 10, 'the refusal explains itself');
    }
    await agents.stop();
    assert.equal(agents.seen.length, 0);
    assert.deepEqual(await turnsOf(url, mission.id), []);
  });
});

test('the slash-command list offers /split, so the feature can be found by typing "/"', async () => {
  await withRelay(async (url) => {
    const status = await (await fetch(`${url}/api/status`)).json();
    const entry = status.playbooks.find((p) => p.command === '/split');
    assert.ok(entry, '/split is listed');
    assert.match(entry.description, /@claude/, 'the entry shows how to write an assignment');
  });
});

test('a follow-up that Relay sends on its own ("split": false) is never re-read as a split', async () => {
  await withRelay(async (url) => {
    await connect(url, AGENTS);
    const mission = await newMission(url, 'Not a split');
    const agents = playAgents(url, (agent) => `${agent} combined it`);
    const res = await chat(url, mission.id, {
      agents: ['codex'],
      split: false,
      prompt: 'Combine these reports:\n@claude finished the API\n@codex finished the tests',
    });
    await agents.stop();

    assert.equal(res.status, 200);
    assert.deepEqual(agents.seen.map((s) => s.agent), ['codex'], 'only the agent it was sent to answers');
    const turns = await turnsOf(url, mission.id);
    assert.equal(turns.find((t) => t.role === 'user').mode, 'single');
  });
});

test('when the lead fails while dividing the job, its error offers the whole split again, not the internal planning prompt', async () => {
  await withRelay(async (url) => {
    await connect(url, AGENTS);
    const mission = await newMission(url, 'Planner failure');
    const agents = playAgents(url, () => ({ error: 'the tab crashed' }));
    const res = await chat(url, mission.id, { agents: ['claude'], prompt: 'Ship the billing page', split: { auto: true } });
    await agents.stop();

    assert.equal(res.status, 200);
    assert.equal(agents.seen.length, 1, 'no task goes out without a plan');
    const turns = await turnsOf(url, mission.id);
    assert.equal(turns.find((t) => t.role === 'user').content, '/split Ship the billing page');
    const failed = turns.find((t) => t.role === 'assistant');
    assert.equal(failed.metadata.splitRole, 'plan');
    assert.equal(failed.metadata.failedPrompt, '/split Ship the billing page');
  });
});
