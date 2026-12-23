// Sign-in, project safety, backups and staying alive when something odd happens.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { createRelayServer } from '../src/server.mjs';
import { getAuthToken } from '../src/security.mjs';
import { DATA_DIR, clearCliCache } from '../src/config.mjs';
import { withCliMaintenance } from '../src/cli-gate.mjs';
import { setBrowserHookForTests } from '../src/onboarding.mjs';
import { spawnAgentCli } from '../src/cli-resolve.mjs';
import { runClaudeCli, runCodexCli } from '../src/adapters/cli-adapters.mjs';
import { getWorkspaceDiff, inspectWorkspaceAsync, revertWorkspaceFile } from '../src/workspace.mjs';
import {
  applyPatchToWorkspace,
  captureWorktreeChanges,
  createAgentWorktree,
  removeAgentWorktree,
  verifyWorktree,
} from '../src/worktree.mjs';

const isWin = process.platform === 'win32';
setBrowserHookForTests(() => {}); // nothing here may open or raise a real window
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const headers = () => ({ 'x-relay-token': getAuthToken(), 'content-type': 'application/json' });

async function startRelay() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-backend-'));
  const store = openDb(path.join(dir, 'test.db'));
  const relay = createRelayServer({ port: 0, store, enableWatcher: false });
  const { url, port } = await relay.start();
  const call = async (method, route, body) => {
    const res = await fetch(url + route, { method, headers: headers(), ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // a stream or a file
    }
    return { status: res.status, body: json, text };
  };
  return {
    dir,
    store,
    url,
    port,
    get: (route) => call('GET', route),
    post: (route, body = {}) => call('POST', route, body),
    put: (route, body) => call('PUT', route, body),
    async stop() {
      await relay.stop();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/** Puts a stand-in agent program first on PATH. Every start is noted in calls.log. */
function installFake(name, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-fake-'));
  const script = `import fs from 'node:fs'; import path from 'node:path'; import { spawn } from 'node:child_process';
const here = path.dirname(process.argv[1]); const args = process.argv.slice(2); const file = (n) => path.join(here, n);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
fs.appendFileSync(file('calls.log'), args.join(' ') + '\\n');
${body}`;
  fs.writeFileSync(path.join(dir, `fake-${name}.mjs`), script);
  if (isWin) fs.writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0fake-${name}.mjs" %*\r\n`);
  else fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, `fake-${name}.mjs`)}" "$@"\n`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = dir + path.delimiter + savedPath;
  clearCliCache();
  return {
    dir,
    file: (n) => path.join(dir, n),
    calls: (pattern) =>
      (fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8') : '')
        .split('\n')
        .filter((line) => pattern.test(line)).length,
    restore() {
      process.env.PATH = savedPath;
      clearCliCache();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

// A claude whose old sign-in still counts as signed in until a new one is finished.
const CLAUDE = `
if (args[0] === 'auth' && args[1] === 'login') {
  if (fs.existsSync(file('refuse'))) { if (fs.existsSync(file('account'))) process.exit(0); }
  process.stdout.write('visit:\\nhttps://claude.ai/oauth/authorize?stand-in-0123456789\\nPaste code > ');
  let typed = '';
  process.stdin.on('data', (c) => {
    typed += c;
    if (!typed.includes('\\n')) return;
    if (typed.trim() === 'GOOD') { fs.writeFileSync(file('account'), 'new@example.com'); process.exit(0); }
    process.stderr.write('not accepted', () => process.exit(1));
  });
} else if (args[1] === 'logout') {
  setTimeout(() => fs.rmSync(file('account'), { force: true }), 700);
} else if (args[1] === 'status') {
  const email = fs.existsSync(file('account')) ? fs.readFileSync(file('account'), 'utf8') : null;
  const wait = fs.existsSync(file('slow')) ? 1500 : 0;
  setTimeout(() => out(email ? { loggedIn: true, email } : { loggedIn: false }), wait);
} else {
  process.stdin.resume();
  process.stdin.on('end', () => { out({ type: 'result', subtype: 'success', is_error: false, result: 'RELAY_OK' }); });
}`;

async function withClaude(fn) {
  const fake = installFake('claude', CLAUDE);
  const savedBrowser = process.env.BROWSER;
  delete process.env.BROWSER;
  const relay = await startRelay();
  const status = async (fresh = '') => (await relay.get(`/api/onboarding/status${fresh}`)).body.agents.find((a) => a.id === 'claude');
  try {
    await fn({ fake, relay, status });
  } finally {
    await relay.stop();
    if (savedBrowser !== undefined) process.env.BROWSER = savedBrowser;
    fake.restore();
  }
}

test('switching accounts keeps the old sign-in until the new one is finished', async () => {
  await withClaude(async ({ fake, relay, status }) => {
    fs.writeFileSync(fake.file('account'), 'old@example.com');
    const start = () => relay.post('/api/onboarding/login-cli', { agentId: 'claude', switchAccount: true });

    assert.equal((await start()).body.launched, true);
    let now = await status('?fresh=1');
    assert.equal(now.signInActive, true, 'the old account does not count as the new sign-in');
    await relay.post('/api/onboarding/cancel-login', { agentId: 'claude' });
    now = await status('?fresh=1');
    assert.deepEqual([now.cliSignedIn, now.account, now.signInActive], [true, 'old@example.com', false], 'cancelled: nothing lost');
    assert.equal(fake.calls(/logout/), 0);

    assert.equal((await start()).body.launched, true);
    const refused = await relay.post('/api/onboarding/submit-code', { agentId: 'claude', code: 'BAD' });
    assert.deepEqual([refused.body.signedIn, refused.body.rejected], [false, true], 'a refused code is not hidden by the old account');
    assert.equal((await status()).signInFailed, true);

    assert.equal((await start()).body.launched, true);
    const good = await relay.post('/api/onboarding/submit-code', { agentId: 'claude', code: 'GOOD' });
    assert.deepEqual([good.body.signedIn, good.body.account], [true, 'new@example.com']);
    assert.equal((await status()).signInFailed, false);
  });
});

test('a CLI that offers no second account while signed in is signed out first, then asked again', async () => {
  await withClaude(async ({ fake, relay }) => {
    fs.writeFileSync(fake.file('account'), 'old@example.com');
    fs.writeFileSync(fake.file('refuse'), '1');
    const res = await relay.post('/api/onboarding/login-cli', { agentId: 'claude', switchAccount: true });
    assert.equal(res.body.launched, true, JSON.stringify(res.body));
    assert.equal(fake.calls(/logout/), 1);

    // Cancel while it is still signing out: no sign-in page may appear afterwards.
    await relay.post('/api/onboarding/cancel-login', { agentId: 'claude' });
    fs.writeFileSync(fake.file('account'), 'old@example.com');
    const late = relay.post('/api/onboarding/login-cli', { agentId: 'claude', switchAccount: true });
    for (let i = 0; i < 300 && fake.calls(/logout/) < 2; i += 1) await sleep(30);
    assert.equal(fake.calls(/logout/), 2, 'the sign-out started');
    await relay.post('/api/onboarding/cancel-login', { agentId: 'claude' });
    assert.deepEqual((await late).body, { launched: false, cancelled: true });
    assert.equal(fake.calls(/auth login/), 3);
  });
});

test('a finished sign-in is known at once and the CLI is not asked over and over', async () => {
  await withClaude(async ({ fake, relay, status }) => {
    assert.equal((await status('?fresh=1')).cliSignedIn, false);
    fs.writeFileSync(fake.file('slow'), '1');
    await relay.post('/api/onboarding/login-cli', { agentId: 'claude' });
    // A check that started before the sign-in finished must not have the last word.
    const earlier = fake.calls(/auth status/);
    const early = status('?fresh=1');
    for (let i = 0; i < 200 && fake.calls(/auth status/) === earlier; i += 1) await sleep(20);
    const asked = fake.calls(/auth status/);
    assert.equal(asked, earlier + 1);
    const done = await relay.post('/api/onboarding/submit-code', { agentId: 'claude', code: 'GOOD' });
    assert.equal(done.body.signedIn, true, JSON.stringify(done.body));
    await early;
    assert.equal((await status()).cliSignedIn, true);
    assert.equal(fake.calls(/auth status/), asked + 1, 'one question after the sign-in, not one per screen');

    const checked = await relay.post('/api/onboarding/verify', { agentId: 'claude' });
    assert.equal(checked.body.ok, true, JSON.stringify(checked.body));
    const before = Date.now();
    assert.equal((await status()).cliSignedIn, true);
    assert.ok(Date.now() - before < 500, 'an answered test message proves the sign-in');
  });
});

test('only this install can answer the launcher\'s question, and the port is part of the answer', async () => {
  const relay = await startRelay();
  try {
    const challenge = crypto.randomBytes(24).toString('hex');
    const { body } = await relay.get(`/api/health?challenge=${challenge}`);
    const expected = crypto.createHmac('sha256', getAuthToken()).update(`relay-health-v1:${relay.port}:${challenge}`).digest('hex');
    assert.equal(body.proof, expected);
    for (const bad of ['', '?challenge=', '?challenge=zz', `?challenge=${'a'.repeat(200)}`]) {
      assert.equal((await relay.get(`/api/health${bad}`)).body.proof, undefined, bad);
    }
  } finally {
    await relay.stop();
  }
});

test('a backup holds the newest chats', async () => {
  const relay = await startRelay();
  try {
    const mission = relay.store.createMission({ title: 'Backed up' });
    for (let i = 0; i < 30; i += 1) relay.store.addTurn({ missionId: mission.id, role: 'user', agent: 'user', content: `message ${i}` });
    const res = await fetch(`${relay.url}/api/backup/db`, { headers: headers() });
    const copy = path.join(relay.dir, 'copy.db');
    fs.writeFileSync(copy, Buffer.from(await res.arrayBuffer()));
    const db = new DatabaseSync(copy);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turns').get().n, 30);
    db.close();
    await sleep(200);
    assert.deepEqual(fs.readdirSync(DATA_DIR).filter((n) => /^backup-.*\.tmp$/.test(n)), []);
  } finally {
    await relay.stop();
  }
});

test('an odd file request or an upload that is too large gets a plain answer and Relay stays up', async () => {
  const relay = await startRelay();
  try {
    assert.equal((await relay.get('/api/uploads/x%2F..')).status, 404);
    const answer = await new Promise((resolve, reject) => {
      const req = http.request(`${relay.url}/api/uploads`, { method: 'POST', headers: headers() }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c)).on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ name: 'big.bin', dataBase64: 'A'.repeat(24 * 1024 * 1024) }));
    });
    assert.equal(answer.status, 413);
    assert.match(answer.text, /15 MB/);
    assert.equal((await relay.get('/api/health')).body.ok, true);
  } finally {
    await relay.stop();
  }
});

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n\n\nthree\n\n\n');
  git('add', '-A');
  git('commit', '-qm', 'start');
  return { dir, git, drop: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

test('looking at a downloaded project never starts a program that came with it', async () => {
  const repo = makeRepo();
  const marker = path.join(repo.dir, 'ran.txt');
  const saved = process.env.NoDefaultCurrentDirectoryInExePath;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  try {
    const hook = `#!/bin/sh\necho ran >> "${marker.replace(/\\/g, '/')}"\n`;
    for (const name of ['fsmonitor.sh', 'extdiff.sh']) fs.writeFileSync(path.join(repo.dir, '.git', name), hook, { mode: 0o755 });
    fs.writeFileSync(path.join(repo.dir, '.git', 'hooks', 'post-checkout'), hook, { mode: 0o755 });
    repo.git('config', 'core.fsmonitor', '.git/fsmonitor.sh');
    repo.git('config', 'diff.external', '.git/extdiff.sh');
    fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'changed\n');
    if (isWin) {
      // As "git.exe", node itself would run the file named after the git command.
      fs.copyFileSync(process.execPath, path.join(repo.dir, 'git.exe'));
      for (const name of ['diff', 'status', '-c']) {
        fs.writeFileSync(path.join(repo.dir, name), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'git.exe')`);
      }
    }
    const info = await inspectWorkspaceAsync(repo.dir);
    assert.equal(info.isGitRepo, true);
    assert.ok(info.branch);
    assert.match(getWorkspaceDiff(repo.dir, 'a.txt'), /changed/);
    revertWorkspaceFile(repo.dir, 'a.txt');
    assert.match(fs.readFileSync(path.join(repo.dir, 'a.txt'), 'utf8'), /^one/);
    const copy = await createAgentWorktree(repo.dir, 'claude');
    assert.ok(copy);
    await removeAgentWorktree(repo.dir, copy);
    assert.equal(fs.existsSync(marker), false, fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');
  } finally {
    if (saved !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = saved;
    repo.drop();
  }
});

test('Compare keeps everything an agent did: edits, new files, staged, committed and large work', async () => {
  const repo = makeRepo();
  try {
    let turned = false;
    const both = Promise.all([createAgentWorktree(repo.dir, 'claude'), createAgentWorktree(repo.dir, 'claude')]);
    setImmediate(() => (turned = true));
    const [one, two] = await both;
    assert.ok(one && two && one !== two, 'the same agent can have two copies');
    assert.ok(turned, 'Relay keeps answering meanwhile');
    assert.deepEqual(await captureWorktreeChanges(two), { hasChanges: false, stat: '', patch: '' });

    const inOne = (...args) => execFileSync('git', args, { cwd: one, stdio: 'ignore' });
    const big = Array.from({ length: 6000 }, (_, i) => `line ${i} of a long file`).join('\n');
    fs.writeFileSync(path.join(one, 'committed.txt'), 'in a commit\n');
    inOne('add', '-A');
    inOne('commit', '-qm', 'agent commit');
    fs.writeFileSync(path.join(one, 'staged.txt'), 'staged\n');
    inOne('add', 'staged.txt');
    fs.writeFileSync(path.join(one, 'a.txt'), 'one\nTWO\n\n\nthree\n\n\n');
    fs.writeFileSync(path.join(one, 'big.txt'), big);
    fs.writeFileSync(path.join(one, 'pic.bin'), Buffer.from([0, 1, 2, 255, 0, 7]));
    const saved = await captureWorktreeChanges(one);
    assert.equal(saved.failed, undefined);
    assert.ok(saved.patch.length > 60000);
    await removeAgentWorktree(repo.dir, one);
    await removeAgentWorktree(repo.dir, two);
    assert.equal(fs.existsSync(one), false);

    await applyPatchToWorkspace(repo.dir, saved.patch);
    const read = (name) => fs.readFileSync(path.join(repo.dir, name), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(read('a.txt'), 'one\nTWO\n\n\nthree\n\n\n');
    assert.equal(read('committed.txt'), 'in a commit\n');
    assert.equal(read('staged.txt'), 'staged\n');
    assert.equal(read('big.txt'), big);
    assert.deepEqual([...fs.readFileSync(path.join(repo.dir, 'pic.bin'))], [0, 1, 2, 255, 0, 7]);

    // Cannot be saved: say so, so that the folder is kept.
    const broken = await createAgentWorktree(repo.dir, 'codex');
    fs.rmSync(path.join(broken, '.git'), { force: true });
    fs.writeFileSync(path.join(broken, '.git'), 'gitdir: nowhere\n');
    assert.equal((await captureWorktreeChanges(broken)).failed, true);
  } finally {
    repo.drop();
  }
});

test('the Compare check command never freezes Relay, and Stop ends it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-verify-'));
  const node = (code) => `"${process.execPath}" -e "${code}"`;
  try {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 20);
    const good = await verifyWorktree(dir, node("setTimeout(()=>console.log('all good'),500)"));
    clearInterval(timer);
    assert.ok(ticks > 10);
    assert.deepEqual([good.ok, good.exitCode, good.summary], [true, 0, 'all good']);
    const bad = await verifyWorktree(dir, node("console.error('broke');process.exit(3)"));
    assert.deepEqual([bad.ok, bad.exitCode, bad.summary], [false, 3, 'broke']);
    const slow = await verifyWorktree(dir, node('setTimeout(()=>{},20000)'), { timeoutMs: 300 });
    assert.equal(slow.ok, false);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    const began = Date.now();
    assert.equal((await verifyWorktree(dir, node('setTimeout(()=>{},20000)'), { signal: stop.signal })).ok, false);
    assert.ok(Date.now() - began < 5000);
    fs.rmSync(dir, { recursive: true });
    assert.equal(fs.existsSync(dir), false, 'nothing is still running in the folder');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Agent programs
// ---------------------------------------------------------------------------

const CODEX = `
if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
let input = ''; process.stdin.on('data', (c) => (input += c)); process.stdin.on('end', () => {
  fs.writeFileSync(file('stdin.txt'), input);
  console.log('null'); console.log('"text"');
  // Something that stays alive and holds the output open, like a dev server.
  if (fs.existsSync(file('leave-one'))) spawn(process.execPath, ['-e', 'setTimeout(()=>{},9000)'], { cwd: path.parse(here).root, detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();
  out({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
  out({ type: 'turn.completed', usage: {} });
  setTimeout(() => process.exit(0), 100);
});`;

test('a line Relay cannot read, or a program the agent leaves running, does not stop the chat', async () => {
  const fake = installFake('codex', CODEX);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cwd-'));
  try {
    fs.writeFileSync(fake.file('leave-one'), '1');
    let began = Date.now();
    const res = await runCodexCli({ prompt: 'hi', workspacePath: cwd, waitForExit: true });
    assert.equal(res.text, 'done');
    assert.ok(Date.now() - began < 5000, `took ${Date.now() - began} ms`);
    began = Date.now();
    await runCodexCli({ prompt: 'hi', workspacePath: cwd });
    await withCliMaintenance('codex', 'update', async () => {});
    assert.ok(Date.now() - began < 5000, 'an update is not held up either');
  } finally {
    await sleep(100);
    fake.restore();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 100, retryDelay: 100 });
  }
});

test('attached files reach the agent by their real path, and only files attached in Relay', async () => {
  const codex = installFake('codex', CODEX);
  const relay = await startRelay();
  try {
    await relay.put('/api/config', { agents: { codex: { mode: 'cli' } } });
    const { body } = await relay.post('/api/uploads', {
      name: 'shot.png',
      mimeType: 'image/png',
      dataBase64: Buffer.from('not really a picture').toString('base64'),
    });
    const secret = path.join(relay.dir, 'secret.txt');
    fs.writeFileSync(secret, 'TOP-SECRET');
    const mission = relay.store.createMission({ title: 'Files', workspacePath: relay.dir });
    await relay.post(`/api/missions/${mission.id}/chat`, {
      prompt: 'look',
      agents: ['codex'],
      attachments: [body.attachment, { name: 'x', mimeType: 'text/plain', path: secret }],
    });
    const seen = fs.readFileSync(codex.file('stdin.txt'), 'utf8');
    assert.ok(seen.includes(body.attachment.path), seen.slice(0, 400));
    assert.doesNotMatch(seen, /undefined|TOP-SECRET|secret\.txt/);
    assert.equal(codex.calls(/--image/), 1);
  } finally {
    await relay.stop();
    codex.restore();
  }
  const claude = installFake('claude', `fs.writeFileSync(file('args.json'), JSON.stringify(args)); ${CLAUDE}`);
  try {
    await runClaudeCli({ prompt: 'x', workspacePath: os.tmpdir(), attachments: [{ name: 'a', mimeType: 'text/plain', filePath: 'C:/a' }] });
    const args = JSON.parse(fs.readFileSync(claude.file('args.json'), 'utf8'));
    assert.equal(args[args.indexOf('--add-dir') + 1], path.join(DATA_DIR, 'uploads'));
  } finally {
    claude.restore();
  }
});

test('an agent started through its .cmd file never runs a look-alike from the project', { skip: isWin ? false : 'Windows only: .cmd files' }, async () => {
  const fake = installFake('claude', "console.log('REAL')");
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-planted-'));
  const saved = process.env.NoDefaultCurrentDirectoryInExePath;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  try {
    for (const name of ['claude.cmd', 'node.cmd']) fs.writeFileSync(path.join(project, name), '@echo PLANTED\r\n');
    const child = spawnAgentCli('claude', ['--version'], { cwd: project, windowsHide: true, env: { ...process.env } });
    let text = '';
    child.stdout.on('data', (c) => (text += c));
    await new Promise((r) => child.once('close', r));
    assert.equal(text.trim(), 'REAL');
  } finally {
    if (saved !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = saved;
    fake.restore();
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('Consensus is summed up by a connected agent, and not at all when every draft failed', async () => {
  const answer = `if (fs.existsSync(file('fail'))) { console.error('boom'); process.exit(1); }`;
  const claude = installFake('claude', `if (args[0] !== 'auth') { ${answer} } ${CLAUDE}`);
  const codex = installFake('codex', `if (args[0] !== 'login') { ${answer} } ${CODEX}`);
  const relay = await startRelay();
  try {
    const run = async () => {
      const mission = relay.store.createMission({ title: 'Consensus', workspacePath: relay.dir, activeAgent: 'gemini' });
      await relay.put('/api/config', { agents: { claude: { mode: 'cli' }, codex: { mode: 'cli' }, gemini: { mode: 'auto' } } });
      await relay.post(`/api/missions/${mission.id}/chat`, { prompt: 'which?', consensus: true });
      return relay.store.listTurns(mission.id).filter((t) => t.role === 'assistant');
    };
    const summary = (await run()).find((t) => t.metadata.consensusSynthesis);
    assert.ok(['claude', 'codex'].includes(summary?.agent), summary?.agent);
    for (const fake of [claude, codex]) fs.writeFileSync(fake.file('fail'), '1');
    assert.equal((await run()).some((t) => t.metadata.consensusSynthesis), false);
  } finally {
    await relay.stop();
    codex.restore();
    claude.restore();
  }
});

// ---------------------------------------------------------------------------
// Speed
// ---------------------------------------------------------------------------

test('opening the window does not wait for an AI provider', async () => {
  const relay = await startRelay();
  const realFetch = globalThis.fetch;
  let asked = 0;
  try {
    await relay.put('/api/config', { agents: { claude: { apiKey: 'sk-ant-test-0123456789' } } });
    globalThis.fetch = (url, options) => {
      if (!/anthropic\.com/.test(String(url))) return realFetch(url, options);
      asked += 1;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('timeout')));
      });
    };
    const began = Date.now();
    await Promise.all([relay.get('/api/status'), relay.get('/api/status')]);
    assert.ok(Date.now() - began < 1000, `took ${Date.now() - began} ms`);
    assert.ok(asked <= 1);
  } finally {
    globalThis.fetch = realFetch;
    await relay.put('/api/config', { agents: { claude: { clearApiKey: true } } });
    await relay.stop();
  }
});

test('chat lists and search stay quick as history grows', async () => {
  const relay = await startRelay();
  try {
    const plan = relay.store.raw
      .prepare('EXPLAIN QUERY PLAN SELECT m.id, (SELECT COUNT(*) FROM memories mem WHERE mem.mission_id = m.id) FROM missions m')
      .all()
      .map((r) => r.detail)
      .join('\n');
    assert.match(plan, /SEARCH mem USING .*idx_memories_mission/);
    const missions = ['A', 'B'].map((title) => relay.store.createMission({ title }));
    for (let i = 0; i < 40; i += 1) {
      relay.store.addTurn({
        missionId: missions[i % 2].id,
        role: 'user',
        agent: 'user',
        content: `needle ${'needle '.repeat(i % 7)} ${'hay '.repeat(i)}`,
        metadata: { packet: { n: i } },
      });
    }
    const all = relay.store.searchTurns('needle', { limit: 20 });
    assert.equal(all.length, 20);
    const inA = relay.store.searchTurns('needle', { missionId: missions[0].id, limit: 40 });
    assert.equal(inA.length, 20);
    assert.deepEqual(
      all.filter((t) => t.mission_id === missions[0].id).map((t) => t.id),
      inA.map((t) => t.id).filter((id) => all.some((t) => t.id === id)),
      'same order as the filtered search'
    );
    const { body } = await relay.get(`/api/missions/${missions[0].id}`);
    assert.equal(body.turns[0].metadata_json, undefined, 'nothing is sent twice');
    assert.ok(body.turns[0].metadata.packet);
  } finally {
    await relay.stop();
  }
});
