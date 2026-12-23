import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CONFIG_PATH, getAgentRuntimeStatus, loadConfig } from '../src/config.mjs';
import { detectCrossChatHandoffIntent } from '../src/harvester.mjs';
import { runAnthropicApi } from '../src/adapters/api-adapters.mjs';

// ---------------------------------------------------------------------------
// Model menu
// ---------------------------------------------------------------------------

test('the Claude model menu offers Opus 5.6 and Sonnet 5.6, listed ahead of the 5.5 models', () => {
  const ids = getAgentRuntimeStatus(loadConfig()).claude.availableModels.map((m) => m.id);
  assert.ok(ids.includes('claude-opus-5-6'), 'Opus 5.6 must be selectable');
  assert.ok(ids.includes('claude-sonnet-5-6'), 'Sonnet 5.6 must be selectable');
  assert.ok(ids.indexOf('claude-opus-5-6') < ids.indexOf('claude-opus-5-5'), 'newest Opus comes first');
  assert.ok(ids.indexOf('claude-sonnet-5-6') < ids.indexOf('claude-sonnet-5-5'), 'newest Sonnet comes first');
});

test('a fresh install starts on a Claude model that the menu actually lists', () => {
  const cfg = loadConfig();
  const labels = new Map(getAgentRuntimeStatus(cfg).claude.availableModels.map((m) => [m.id, m.label]));
  // A model missing from the catalog is shown by its raw id; a catalogued one has a real name.
  assert.equal(labels.get(cfg.agents.claude.model), 'Claude Opus 5.6');
});

test('an install still on the previous default (Opus 5.5) moves to Opus 5.6, and any other saved choice is kept', () => {
  const save = (cfg) => fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg), 'utf8');
  try {
    save({ modelCatalogVersion: 3, agents: { claude: { model: 'claude-opus-5-5' } } });
    assert.equal(loadConfig().agents.claude.model, 'claude-opus-5-6');

    save({ modelCatalogVersion: 3, agents: { claude: { model: 'claude-sonnet-5-5' } } });
    assert.equal(loadConfig().agents.claude.model, 'claude-sonnet-5-5');

    // Going back to Opus 5.5 after the upgrade is a real choice and must stick.
    save({ modelCatalogVersion: 4, agents: { claude: { model: 'claude-opus-5-5' } } });
    assert.equal(loadConfig().agents.claude.model, 'claude-opus-5-5');
  } finally {
    fs.rmSync(CONFIG_PATH, { force: true });
  }
});

test('"continue using claude opus / sonnet" picks the current Opus and Sonnet', () => {
  const opus = detectCrossChatHandoffIntent('from the antigravity relay chat, continue using claude opus');
  assert.equal(opus.targetAgent, 'claude');
  assert.equal(opus.targetModel, 'claude-opus-5-6');

  const sonnet = detectCrossChatHandoffIntent('from the antigravity relay chat, continue using claude sonnet');
  assert.equal(sonnet.targetAgent, 'claude');
  assert.equal(sonnet.targetModel, 'claude-sonnet-5-6');
});

// ---------------------------------------------------------------------------
// Anthropic API mode: what Relay sends for each model generation
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

function sseResponse(events, status = 200) {
  const body = new ReadableStream({
    start(controller) {
      for (const ev of events) controller.enqueue(encoder.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

const TEXT_REPLY = [
  { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'there.' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
];

/** Runs the adapter against a scripted Anthropic endpoint and returns every request body sent. */
async function callAnthropic({ model, thinking, responses = [() => sseResponse(TEXT_REPLY)] }) {
  const sent = [];
  const realFetch = globalThis.fetch;
  let call = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.anthropic.com/v1/messages');
    sent.push(JSON.parse(init.body));
    const make = responses[Math.min(call, responses.length - 1)];
    call += 1;
    return make();
  };
  try {
    const result = await runAnthropicApi({
      apiKey: 'sk-ant-test-key',
      model,
      thinking,
      systemPrompt: 'system',
      prompt: 'Say hello.',
    });
    return { sent, result, error: null };
  } catch (error) {
    return { sent, result: null, error };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('API mode asks Opus 5.6 for adaptive thinking at the chosen effort, never a thinking budget', async () => {
  const { sent, result } = await callAnthropic({ model: 'claude-opus-5-6', thinking: 'high' });
  assert.equal(sent.length, 1, 'one request, no failed first attempt');
  assert.equal(sent[0].model, 'claude-opus-5-6');
  assert.deepEqual(sent[0].thinking, { type: 'adaptive' });
  assert.deepEqual(sent[0].output_config, { effort: 'high' });
  assert.equal(result.text, 'Hello there.');
});

test('API mode maps Relay thinking levels onto the effort levels each model accepts', async () => {
  const cases = [
    { model: 'claude-sonnet-5-6', thinking: 'minimal', want: 'low' },
    { model: 'claude-sonnet-5-6', thinking: 'xhigh', want: 'xhigh' },
    { model: 'claude-fable-5-2', thinking: 'max', want: 'max' },
    { model: 'claude-haiku-5-5', thinking: 'medium', want: 'medium' },
    // Opus 4.6 / Sonnet 4.6 have no "xhigh": the nearest level they accept is "high".
    { model: 'claude-opus-4-6', thinking: 'xhigh', want: 'high' },
  ];
  for (const c of cases) {
    const { sent } = await callAnthropic({ model: c.model, thinking: c.thinking });
    assert.deepEqual(sent[0].output_config, { effort: c.want }, `${c.model} at ${c.thinking}`);
    assert.deepEqual(sent[0].thinking, { type: 'adaptive' }, `${c.model} thinking`);
  }
});

test('API mode resolves the CLI aliases to the current models', async () => {
  const cases = [
    { model: 'opus', want: 'claude-opus-5-6' },
    { model: 'default', want: 'claude-opus-5-6' },
    { model: 'sonnet', want: 'claude-sonnet-5-6' },
    { model: 'claude-opus-5-6[1m]', want: 'claude-opus-5-6' },
  ];
  for (const c of cases) {
    const { sent } = await callAnthropic({ model: c.model, thinking: 'medium' });
    assert.equal(sent[0].model, c.want, `alias ${c.model}`);
  }
});

test('API mode still sends a thinking budget to the models that need one (Opus 4.5), and none to Haiku 4.5', async () => {
  const opus45 = await callAnthropic({ model: 'claude-opus-4-5', thinking: 'high' });
  assert.deepEqual(opus45.sent[0].thinking, { type: 'enabled', budget_tokens: 16384 });
  assert.equal(opus45.sent[0].output_config, undefined);
  assert.ok(opus45.sent[0].max_tokens > 16384, 'max_tokens must leave room above the thinking budget');

  const haiku45 = await callAnthropic({ model: 'claude-haiku-4-5', thinking: 'high' });
  assert.equal(haiku45.sent[0].thinking, undefined);
  assert.equal(haiku45.sent[0].output_config, undefined);
});

test('API mode retries once with plain settings when the API rejects the thinking settings', async () => {
  const rejectThinking = () =>
    new Response(
      JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'thinking.type: adaptive is not supported for this model' } }),
      { status: 400 }
    );
  const { sent, result, error } = await callAnthropic({
    model: 'claude-some-future-model',
    thinking: 'high',
    responses: [rejectThinking, () => sseResponse(TEXT_REPLY)],
  });
  assert.equal(error, null);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].thinking, undefined, 'the retry carries no thinking settings');
  assert.equal(sent[1].output_config, undefined, 'the retry carries no effort setting');
  assert.equal(result.text, 'Hello there.');
});

test('API mode also retries with plain settings when the API rejects the effort level', async () => {
  const rejectEffort = () =>
    new Response(
      JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'output_config.effort: xhigh is not available for this model' } }),
      { status: 400 }
    );
  const { sent, result, error } = await callAnthropic({
    model: 'claude-sonnet-5-6',
    thinking: 'xhigh',
    responses: [rejectEffort, () => sseResponse(TEXT_REPLY)],
  });
  assert.equal(error, null);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].output_config, undefined, 'the retry carries no effort setting');
  assert.equal(result.text, 'Hello there.');
});

test('API mode reports a 400 that is not about thinking as-is instead of retrying', async () => {
  const badModel = () =>
    new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'model: claude-nope does not exist' } }), {
      status: 400,
    });
  const { sent, error } = await callAnthropic({ model: 'claude-nope', thinking: 'high', responses: [badModel] });
  assert.equal(sent.length, 1);
  assert.match(String(error?.message), /Anthropic API HTTP 400/);
  assert.match(String(error?.message), /claude-nope does not exist/);
});

test('API mode says so when Claude declines a request instead of returning an empty reply', async () => {
  const refusal = [
    { type: 'message_start', message: { id: 'msg_2', role: 'assistant', content: [] } },
    { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 0 } },
    { type: 'message_stop' },
  ];
  const { error, result } = await callAnthropic({
    model: 'claude-opus-5-6',
    thinking: 'medium',
    responses: [() => sseResponse(refusal)],
  });
  assert.equal(result, null);
  assert.match(String(error?.message), /declined/i);
});

test('API mode keeps a reply that Claude stops part-way through and says why it ends there', async () => {
  const cutOff = [
    { type: 'message_start', message: { id: 'msg_4', role: 'assistant', content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Step one is fine.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ];
  const { error, result } = await callAnthropic({
    model: 'claude-opus-5-6',
    thinking: 'medium',
    responses: [() => sseResponse(cutOff)],
  });
  assert.equal(error, null);
  assert.match(result.text, /^Step one is fine\./);
  assert.match(result.text, /declined/i);
});

test('API mode surfaces an error the API sends in the middle of a reply', async () => {
  const overloaded = [
    { type: 'message_start', message: { id: 'msg_3', role: 'assistant', content: [] } },
    { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
  ];
  const { error, result } = await callAnthropic({
    model: 'claude-opus-5-6',
    thinking: 'medium',
    responses: [() => sseResponse(overloaded)],
  });
  assert.equal(result, null);
  assert.match(String(error?.message), /Overloaded/);
});
