// What Relay does differently on a Mac. The first part runs everywhere; the tests that need
// real Unix programs run on a Mac (and Linux) only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { appPaths, askShellForPath, expandHome, extraCliDirs, isUnsafeWorkspace, mergePaths, replaceFile } from '../src/platform.mjs';
import { killProcessTree, runToEnd, spawnGroup } from '../src/process-tree.mjs';
import { clearCliCache, detectCli } from '../src/config.mjs';
import { spawnAgentCli } from '../src/cli-resolve.mjs';
import { runCodexCli } from '../src/adapters/cli-adapters.mjs';
import { classifyAgentFailure } from '../src/onboarding.mjs';
import { samePath } from '../src/security.mjs';
import { setupAssetFor } from '../src/updater.mjs';
import { infoPlist } from '../scripts/build-mac.mjs';
import { stageApp } from '../scripts/stage-app.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unix = { skip: process.platform === 'win32' ? 'macOS and Linux only' : false };
const macOnly = { skip: process.platform === 'darwin' ? false : 'macOS only' };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-mac-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) if (check()) return true;
  return Boolean(check());
}

test('folders on a Mac follow the Mac, whatever Windows variables say', () => {
  const p = appPaths({ platform: 'darwin', home: '/Users/alex', env: { APPDATA: 'C:\\x', LOCALAPPDATA: 'C:\\y' } });
  assert.deepEqual(p, {
    relayHome: '/Users/alex/Library/Application Support/RelayHub',
    claudeDesktop: '/Users/alex/Library/Application Support/Claude',
    ownWorkspace: '/Users/alex/Relay Hub',
  });
});

test("agents are never put in Relay's own folder, inside an app or at the top of the disk", () => {
  for (const bad of ['/', '/Users/a/Library/Application Support/RelayHub/data', '/Applications/Relay Hub.app/Contents/Resources/app', '/private/var/folders/x/AppTranslocation/1/d/Relay Hub.app']) {
    assert.equal(isUnsafeWorkspace(bad, 'darwin'), true, bad);
  }
  for (const good of ['/Users/a/Projects/app', '/Users/a/Relay Hub', '/Users/a/my.application']) assert.equal(isUnsafeWorkspace(good, 'darwin'), false, good);
  assert.equal(isUnsafeWorkspace('C:\\Users\\a\\AppData\\Local\\RelayHub\\app', 'win32'), true);
});

test('PATH keeps its order, without doubles or folders relative to a project', () => {
  assert.equal(mergePaths('/a:/b', '.:/b::bin:/c', ['/a', '/d']), '/a:/b:/c:/d');
  assert.deepEqual(extraCliDirs({ platform: 'darwin', env: { RELAY_CLI_DIRS: '' } }), [], 'the tests can switch the extra folders off');
  assert.ok(extraCliDirs({ platform: 'darwin', home: '/Users/a', env: {} }).includes('/opt/homebrew/bin'));
});

test('each system is offered its own download, and the release has it', () => {
  assert.equal(setupAssetFor('win32'), 'RelayHub-Setup.exe');
  assert.equal(setupAssetFor('linux'), null);
  const dmg = setupAssetFor('darwin');
  for (const file of ['scripts/build-mac.mjs', '.github/workflows/release.yml', 'README.md']) assert.ok(read(file).includes(dmg), file);
});

test('the Mac app and the server agree on the names they share', () => {
  const swift = read('launcher/mac/RelayHub.swift');
  const server = fs.readdirSync(path.join(root, 'src')).filter((n) => n.endsWith('.mjs')).map((n) => read(`src/${n}`)).join('\n');
  for (const name of ['server-port.json', 'auth-token', '/api/health', '/api/shutdown', '/api/diagnostics', 'relay-health-v1:', 'RELAY_EXIT_WITH_PARENT', 'RELAY_DATA_DIR', 'RELAY_PORT', 'Relay Hub could not start: ']) {
    assert.ok(swift.includes(name), `the app knows ${name}`);
    assert.ok(server.includes(name), `the server knows ${name}`);
  }
});

test('the app bundle has a valid description and the files the server needs', (t) => {
  const plist = infoPlist('1.2.3', 'abc');
  assert.match(plist, /<key>CFBundleShortVersionString<\/key>\s*<string>1\.2\.3</);
  assert.equal(plist.match(/<dict>/g).length, plist.match(/<\/dict>/g).length);

  const stage = path.join(tempDir(t), 'app');
  stageApp(stage);
  const files = fs.readdirSync(stage, { recursive: true }).map((f) => f.split(path.sep).join('/'));
  for (const file of ['src/server.mjs', 'src/platform.mjs', 'public/platform.js', 'scripts/register-mcp.mjs', 'extension/manifest.json', 'LICENSE']) assert.ok(files.includes(file), file);
  assert.ok(!files.some((f) => /\.(db|log|key)$|auth-token|(^|\/)\./.test(f)), 'no private files');
});

test('replacing a file keeps its readers and follows a link', unix, (t) => {
  const dir = tempDir(t);
  const real = path.join(dir, 'real.json');
  const link = path.join(dir, 'link.json');
  fs.writeFileSync(real, 'old', { mode: 0o640 });
  fs.chmodSync(real, 0o640);
  fs.symlinkSync(real, link);
  replaceFile(link, 'new');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(real, 'utf8'), 'new');
  assert.equal(fs.statSync(real).mode & 0o777, 0o640);
  replaceFile(path.join(dir, 'secret'), 'x');
  assert.equal(fs.statSync(path.join(dir, 'secret')).mode & 0o777, 0o600);
  assert.ok(samePath(real, link), 'one file, two names');
});

test('Stop ends everything the agent started, also what ignores the request', async (t) => {
  const file = path.join(tempDir(t), 'pid');
  const child = `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
  const agent = spawnGroup(process.execPath, ['-e', parent], { stdio: 'ignore', windowsHide: true });
  assert.ok(await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8')), 'the helper runs');
  const helper = Number(fs.readFileSync(file, 'utf8'));
  killProcessTree(agent);
  assert.ok(await until(() => !alive(helper) && !alive(agent.pid)), 'both are gone');
});

test('an agent whose project folder is gone says so, and never works in the folder of Relay instead', async (t) => {
  const missing = path.join(tempDir(t), 'unplugged');
  await assert.rejects(runCodexCli({ prompt: 'x', workspacePath: missing, agentConfig: {} }), /project folder was not found.*unplugged/s);
  assert.equal(expandHome(' ~/Projects/app '), `${os.homedir()}/Projects/app`);
  assert.equal(expandHome('/a/~/b'), '/a/~/b');
});

test('a file error from an agent does not hide the real cause, and only a Mac is told about macOS', () => {
  assert.equal(classifyAgentFailure('claude', 'EPERM: operation not permitted. API Error: 401 please sign in').reason, 'needs-sign-in');
  const plain = classifyAgentFailure('claude', "EPERM: operation not permitted, open 'x'").message;
  assert.equal(/macOS/.test(plain), process.platform === 'darwin');
});

test('an install keeps its output, reports its result, and is stopped when it takes too long', async () => {
  const run = (code, timeoutMs = 20000) => runToEnd(process.execPath, ['-e', code], { timeoutMs, tooLong: 'too long' });
  assert.deepEqual(await run("console.log('1.2.3'); console.error('notice 9.9.9'); process.exitCode = 3"), { code: 3, out: '1.2.3\n', err: 'notice 9.9.9\n' });
  await assert.rejects(run('setInterval(() => {}, 1000)', 400), /too long/);
  await assert.rejects(runToEnd(path.join(root, 'no-such-program'), [], { timeoutMs: 1000, tooLong: '' }), { code: 'ENOENT' });
});

test('quitting Relay ends its agents but lets an install finish', async (t) => {
  const dir = tempDir(t);
  const code = (name) => `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(dir)} + '/${name}', ''), 1200)`;
  const relay = `import { runToEnd, spawnGroup } from ${JSON.stringify(pathToFileURL(path.join(root, 'src/process-tree.mjs')).href)};
    runToEnd(process.execPath, ['-e', ${JSON.stringify(code('install'))}], { timeoutMs: 9000, tooLong: '' });
    spawnGroup(process.execPath, ['-e', ${JSON.stringify(code('agent'))}], { stdio: 'ignore', windowsHide: true });
    setTimeout(() => process.exit(0), 300);`;
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', relay]).status, 0);
  assert.ok(await until(() => fs.existsSync(path.join(dir, 'install'))), 'the install finished');
  assert.equal(fs.existsSync(path.join(dir, 'agent')), false, 'the agent was stopped');
});

test('a CLI written for Node.js starts on a Mac without Node.js', unix, async (t) => {
  const dir = tempDir(t);
  const pkg = path.join(dir, 'lib', 'node_modules', '@openai', 'codex', 'bin');
  fs.mkdirSync(pkg, { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(pkg, 'codex.js'), "#!/usr/bin/env node\nconsole.log('OK', process.argv[2]);\n", { mode: 0o755 });
  fs.symlinkSync(path.join(pkg, 'codex.js'), path.join(dir, 'bin', 'codex'));
  // A project may contain a program with the same name. It must never be the one that runs.
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'codex'), '#!/bin/sh\necho PLANTED\n', { mode: 0o755 });
  const saved = [process.env.PATH, process.env.RELAY_CLI_DIRS];
  t.after(() => {
    [process.env.PATH, process.env.RELAY_CLI_DIRS] = saved;
    clearCliCache();
  });
  process.env.PATH = `:.:${project}/../empty`;
  process.env.RELAY_CLI_DIRS = path.join(dir, 'bin');
  clearCliCache();
  assert.equal(detectCli('codex').available, true);
  const run = spawnAgentCli('codex', ['--version'], { cwd: project, env: { ...process.env } });
  let text = '';
  run.stdout.on('data', (c) => (text += c));
  const code = await new Promise((r) => run.once('close', r));
  assert.deepEqual([text.trim(), code], ['OK --version', 0]);
});

test('a half-written CLI is explained instead of "spawn ENOEXEC"', macOnly, (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'claude'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0]), { mode: 0o755 });
  const saved = process.env.PATH;
  t.after(() => {
    process.env.PATH = saved;
    clearCliCache();
  });
  process.env.PATH = `${dir}:${saved}`;
  clearCliCache();
  assert.throws(() => spawnAgentCli('claude', ['--version'], {}), { code: 'CLI_BROKEN' });
});

test("the shell's PATH is found behind whatever its start-up files print or leave running", unix, async (t) => {
  const dir = tempDir(t);
  const shell = path.join(dir, 'zsh');
  fs.writeFileSync(shell, '#!/bin/sh\necho "Welcome!"\nsleep 30 &\nPATH=/from/shell:$PATH\nexport PATH\neval "$2"\n', { mode: 0o755 });
  const before = Date.now();
  assert.match(await askShellForPath({ shell }), /^\/from\/shell:/);
  fs.writeFileSync(shell, '#!/bin/sh\nsleep 30\n');
  assert.equal(await askShellForPath({ shell, timeoutMs: 300 }), '', 'a shell that hangs is left alone');
  assert.ok(Date.now() - before < 8000);
});

for (const [how, stop] of [
  ['the app is gone', (server) => server.stdin.end()],
  ['it is told to', (server) => server.kill('SIGTERM')],
]) {
  test(`the server ends when ${how}`, unix, async (t) => {
    const data = path.join(tempDir(t), 'data');
    const env = { ...process.env, RELAY_DATA_DIR: data, RELAY_PORT: '0', RELAY_EXIT_WITH_PARENT: '1' };
    const server = spawn(process.execPath, [path.join(root, 'src', 'server.mjs')], { env, stdio: ['pipe', 'ignore', 'inherit'] });
    t.after(() => server.kill('SIGKILL'));
    const ended = new Promise((r) => server.once('exit', (code) => r(code)));
    assert.ok(await until(() => fs.existsSync(path.join(data, 'server-port.json')), 20000), 'it started');
    if (process.platform === 'darwin') assert.equal(fs.statSync(data).mode & 0o077, 0);
    stop(server);
    assert.equal(await Promise.race([ended, sleep(8000).then(() => 'still running')]), 0);
  });
}

test('the Swift code compiles', macOnly, () => {
  const res = spawnSync('/usr/bin/xcrun', ['swiftc', '-typecheck', '-swift-version', '5', '-parse-as-library', '-target', 'arm64-apple-macos13.5', path.join(root, 'launcher/mac/RelayHub.swift')], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /nearly matches/);
});
