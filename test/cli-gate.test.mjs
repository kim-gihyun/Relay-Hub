import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearCliCache } from '../src/config.mjs';
import { spawnAgentCli } from '../src/cli-resolve.mjs';
import {
  cliGateStatus,
  withCliMaintenance,
  withCliUse,
} from '../src/cli-gate.mjs';
import { updateAllClis } from '../src/onboarding.mjs';

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const isWin = process.platform === 'win32';

test('a run or sign-in that starts during an update waits for it, then goes ahead', async () => {
  const order = [];
  let finishUpdate;
  const update = withCliMaintenance('claude', 'update', async () => {
    order.push('update starts');
    await new Promise((r) => (finishUpdate = r));
    order.push('update ends');
  });
  await tick();
  assert.equal(cliGateStatus('claude').maintenance, 'update');
  const waits = [];
  const use = withCliUse('claude', async () => order.push('sign-in starts'), { onWait: (kind) => waits.push(kind) });
  await tick();
  assert.deepEqual(order, ['update starts'], 'the CLI is not touched while its files are being replaced');
  finishUpdate();
  await Promise.all([update, use]);
  assert.deepEqual(order, ['update starts', 'update ends', 'sign-in starts']);
  assert.deepEqual(waits, ['update'], 'the person can be told why nothing happens yet');
});

test('an update never replaces a CLI that is working', async () => {
  let finish;
  const use = withCliUse('codex', () => new Promise((r) => (finish = r)));
  await tick();
  let touched = false;
  await assert.rejects(
    withCliMaintenance('codex', 'update', async () => {
      touched = true;
    }),
    (err) => err.code === 'CLI_BUSY'
  );
  assert.equal(touched, false);
  finish();
  await use;
  await withCliMaintenance('codex', 'update', async () => {
    touched = true;
  });
  assert.equal(touched, true, 'and it is free again afterwards');
});

test('one agent updating does not hold up another, and a failed update releases the CLI', async () => {
  await assert.rejects(
    withCliMaintenance('claude', 'update', async () => {
      await withCliUse('codex', async () => {});
      throw new Error('npm failed');
    }),
    /npm failed/
  );
  let ran = false;
  await withCliUse('claude', async () => {
    ran = true;
  });
  assert.equal(ran, true);
});

test('waiting for an update can be stopped', async () => {
  let finish;
  const update = withCliMaintenance('claude', 'update', () => new Promise((r) => (finish = r)));
  await tick();
  const controller = new AbortController();
  let ran = false;
  const use = withCliUse(
    'claude',
    async () => {
      ran = true;
    },
    { signal: controller.signal }
  );
  controller.abort();
  await assert.rejects(use, /Aborted/);
  finish();
  await update;
  assert.equal(ran, false);
});

test('a half-installed CLI is reported in plain words instead of "spawn UNKNOWN"', { skip: isWin ? false : 'Windows only' }, () => {
  // What Windows sees between "npm has written the package" and "its install script has run".
  const dir = path.join(process.env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'claude.exe'), 'echo "not the real program yet"\n');
  try {
    assert.throws(
      () => spawnAgentCli('claude', ['auth', 'login'], { windowsHide: true }),
      (err) => {
        assert.equal(err.code, 'CLI_BROKEN');
        assert.match(err.message, /not completely installed/i);
        assert.match(err.message, /Update/);
        assert.doesNotMatch(err.message, /UNKNOWN/);
        return true;
      }
    );
  } finally {
    fs.rmSync(path.join(process.env.APPDATA, 'npm'), { recursive: true, force: true });
  }
});

/** A stand-in npm: knows the latest versions, "installs" by rewriting a version file, and can fail. */
function installFakeNpm({ fail = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-fakenpm-'));
  const prefix = isWin ? path.join(process.env.APPDATA, 'npm') : path.join(dir, 'prefix');
  const modules = isWin ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
  for (const [pkg, version] of [
    ['@anthropic-ai/claude-code', '1.0.0'],
    ['@openai/codex', '2.0.0'],
  ]) {
    fs.mkdirSync(path.join(modules, pkg), { recursive: true });
    fs.writeFileSync(path.join(modules, pkg, 'package.json'), JSON.stringify({ name: pkg, version }));
  }
  fs.writeFileSync(
    path.join(dir, 'npm.mjs'),
    `import fs from 'node:fs'; import path from 'node:path';
const [cmd, ...rest] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls.log'))}, process.argv.slice(2).join(' ') + '\\n');
const latest = { '@anthropic-ai/claude-code': '1.1.0', '@openai/codex': '2.0.0' };
if (cmd === 'view') { console.log(latest[rest[0]]); process.exit(0); }
const spec = rest[rest.length - 1]; const pkg = spec.replace(/@latest$/, '');
if (${JSON.stringify(fail)}.includes(pkg)) { console.error('npm error code EBUSY'); process.exit(1); }
fs.writeFileSync(path.join(${JSON.stringify(modules)}, pkg, 'package.json'), JSON.stringify({ name: pkg, version: latest[pkg] }));
`
  );
  fs.writeFileSync(path.join(dir, 'npm.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0npm.mjs" %*\r\n`);
  const bin = isWin ? prefix : path.join(prefix, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  if (isWin) for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, `${name}.cmd`), '@echo off\r\n');
  else {
    fs.writeFileSync(path.join(dir, 'npm'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'npm.mjs')}" "$@"\n`, { mode: 0o755 });
    for (const [name, pkg] of [['claude', '@anthropic-ai/claude-code'], ['codex', '@openai/codex']]) {
      fs.writeFileSync(path.join(modules, pkg, 'cli.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.symlinkSync(path.join(modules, pkg, 'cli.sh'), path.join(bin, name));
    }
  }
  const savedPath = process.env.PATH;
  process.env.PATH = [dir, ...(isWin ? [] : [bin]), savedPath].join(path.delimiter);
  clearCliCache();
  return {
    calls: () => (fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8') : ''),
    restore() {
      process.env.PATH = savedPath;
      clearCliCache();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(prefix, { recursive: true, force: true });
    },
  };
}

test('"Update CLIs" reports each agent: what changed, what was current, and what is not installed', async () => {
  const npm = installFakeNpm();
  try {
    const { results } = await updateAllClis();
    const of = (id) => results.find((r) => r.agentId === id);
    assert.deepEqual([of('claude').status, of('claude').from, of('claude').to], ['updated', '1.0.0', '1.1.0']);
    assert.equal(of('codex').status, 'current');
    assert.equal(of('gemini').status, 'not-installed', 'updating never installs an agent you did not ask for');
    assert.doesNotMatch(npm.calls(), /install .*codex/, 'a CLI that is already current is not downloaded again');
  } finally {
    npm.restore();
  }
});

test('one CLI that cannot be updated does not stop the others, and says why', async () => {
  const npm = installFakeNpm({ fail: ['@anthropic-ai/claude-code'] });
  try {
    const { ok, results } = await updateAllClis();
    const claude = results.find((r) => r.agentId === 'claude');
    assert.equal(ok, false);
    assert.equal(claude.status, 'failed');
    assert.match(claude.message, /in use/i);
    assert.equal(results.find((r) => r.agentId === 'codex').status, 'current');
  } finally {
    npm.restore();
  }
});

test('an agent that is working right now is skipped by "Update CLIs", not broken by it', async () => {
  const npm = installFakeNpm();
  let finish;
  const run = withCliUse('claude', () => new Promise((r) => (finish = r)));
  await tick();
  try {
    const { results } = await updateAllClis();
    const claude = results.find((r) => r.agentId === 'claude');
    assert.equal(claude.status, 'busy');
    assert.doesNotMatch(npm.calls(), /install .*claude-code/);
  } finally {
    finish();
    await run;
    npm.restore();
  }
});
