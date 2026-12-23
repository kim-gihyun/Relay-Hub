import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { clearCliCache, detectCli, loadConfig } from '../src/config.mjs';
import {
  agyEmptyReplyMessage,
  buildAgyArgs,
  createAgyReader,
  parseAgyModels,
  resolveAgyModel,
} from '../src/adapters/antigravity.mjs';

// Every line below was captured from agy 1.6.2.
const step = (o) => JSON.stringify({ event: 'step_update', step_update: o });

test('the model list from the CLI becomes families with the efforts each one has', () => {
  const families = parseAgyModels(
    'Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\nclaude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\n'
  );
  assert.deepEqual(families, [
    { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'high'] },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', efforts: ['low'] },
  ]);
});

test('model and thinking depth combine into a name the CLI accepts', () => {
  assert.equal(resolveAgyModel('gemini-4-neon', 'high'), 'gemini-4-neon-high');
  assert.equal(resolveAgyModel('gemini-4-neon', 'max'), 'gemini-4-neon-xhigh', 'the deepest one it has');
  assert.equal(resolveAgyModel('gemini-4-carbon', 'xhigh'), 'gemini-4-carbon-high');
  assert.equal(resolveAgyModel('gemini-4-hydrogen', 'minimal'), 'gemini-4-hydrogen-low');
  assert.equal(resolveAgyModel('gemini-4-helium', 'low'), 'gemini-helium-low', 'a name saved before the switch');
  assert.equal(resolveAgyModel('orchestrator-neon', 'high'), 'gemini-pro-orchestrator-neon');
  assert.equal(resolveAgyModel('auto', 'high'), null);
});

test('a read-only run is really read-only', () => {
  const plan = buildAgyArgs({ model: 'gemini-4-neon', thinking: 'low', permission: 'plan' });
  assert.ok(plan.includes('plan'));
  assert.ok(!plan.includes('--disable-slash-commands'), 'agy ignores plan mode when this is set');
  assert.ok(!plan.includes('--dangerously-skip-permissions'));
  const edit = buildAgyArgs({ model: 'gemini-4-neon', thinking: 'low' });
  assert.ok(edit.includes('accept-edits') && !edit.includes('--dangerously-skip-permissions'));
  assert.ok(buildAgyArgs({ permission: 'auto' }).join(' ').includes('--mode auto'));
  assert.ok(buildAgyArgs({ permission: 'bypass' }).includes('--dangerously-skip-permissions'));
});

test('a reply streams as text, and tools show up as activity', () => {
  const chunks = [];
  const acts = [];
  const reader = createAgyReader({ onChunk: (c) => chunks.push(c), onActivity: (a) => acts.push(a) });
  reader.push(step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: "I'll write it." }));
  reader.push(step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_info: { name: 'write_file', parameters: { Path: 'C:\\work\\app\\hello.txt' } } }));
  reader.push(step({ step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Created ' }));
  reader.push(step({ step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'hello.txt.\n' }));
  reader.push(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Created hello.txt.\n' } }));
  const end = reader.finish();
  assert.equal(end.text, "I'll write it.\n\nCreated hello.txt.");
  assert.equal(chunks.join('').trim(), end.text, 'what was streamed is what is saved');
  assert.equal(acts.find((a) => a.kind === 'tool').label, 'write file: app/hello.txt');
});

test('"SUCCESS" with no text explains which permission was missing instead of showing an empty reply', () => {
  const reader = createAgyReader();
  reader.push(
    step({
      step_index: 4,
      state: 'ERROR',
      step_type: 'tool',
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: 'Get-ChildItem' },
        error: { type: 'TOOL_ERROR', message: 'permission check failed for unsandboxed "Get-ChildItem": user denied permission' },
      },
    })
  );
  reader.push(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } }));
  const end = reader.finish();
  assert.equal(end.text, '');
  assert.match(agyEmptyReplyMessage(end), /not allowed to run.*Get-ChildItem.*"Auto"/s);
});

test('an unknown model is reported in one line', () => {
  const reader = createAgyReader();
  reader.push(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '', error: 'invalid model selection (--model "x"): model x is not recognized as a known model\nAvailable models:\n  A\n  B' } }));
  const end = reader.finish();
  assert.equal(end.failed, true);
  assert.doesNotMatch(agyEmptyReplyMessage(end), /Available models/);
});

test('Relay uses the Antigravity CLI when it is there and the old Gemini CLI only without it', { skip: process.platform !== 'win32' }, () => {
  clearCliCache();
  assert.equal(loadConfig().agents.gemini.cliCommand, 'gemini');
  // Where winget puts it. The folder is on PATH only for programs started after the install.
  const dir = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages', 'Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agy.exe'), '');
  try {
    clearCliCache();
    assert.equal(detectCli('agy').path, path.join(dir, 'agy.exe'));
    assert.equal(loadConfig().agents.gemini.cliCommand, 'agy');
  } finally {
    fs.rmSync(path.join(process.env.LOCALAPPDATA, 'Microsoft'), { recursive: true, force: true });
    clearCliCache();
  }
});
