// Opens the finished Mac app from its disk image, as a person would, and checks that it works:
// it starts, signs its own window in, copies, installs a CLI with its own npm, and leaves
// nothing running. Runs on a Mac:  node scripts/smoke-mac.mjs [folder for the results]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '..');
const results = path.resolve(process.argv[2] || path.join(root, 'dist', 'smoke'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'relay smoke ')); // a space, as in "Application Support"
const data = path.join(work, 'data');
const mount = path.join(work, 'mount');
const app = path.join(work, 'Relay Hub.app');
const report = path.join(results, 'app.json');
fs.mkdirSync(results, { recursive: true });
for (const old of [report, `${report}.second`]) fs.rmSync(old, { force: true });
fs.mkdirSync(mount);

execFileSync('/usr/bin/hdiutil', ['attach', path.join(root, 'dist', 'RelayHub-Mac.dmg'), '-nobrowse', '-readonly', '-mountpoint', mount]);
execFileSync('/usr/bin/ditto', [path.join(mount, 'Relay Hub.app'), app]);
execFileSync('/usr/bin/hdiutil', ['detach', mount, '-force']);

// What an app gets when it is opened from Finder: hardly any PATH, and no Node.js.
const env = {
  HOME: os.homedir(),
  USER: os.userInfo().username,
  TMPDIR: os.tmpdir(),
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  RELAY_DATA_DIR: data,
  RELAY_DISABLE_UPDATE_CHECK: '1',
};

async function openApp(extra, seconds) {
  const child = spawn(path.join(app, 'Contents', 'MacOS', 'RelayHub'), { env: { ...env, ...extra }, stdio: 'inherit' });
  const ended = new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal || code)));
  return { child, ended: () => Promise.race([ended, sleep(seconds * 1000, 'still running', { ref: false })]) };
}
const serverRuns = () => spawnSync('/usr/bin/pgrep', ['-f', path.join(app, 'Contents', 'Helpers', 'node')]).status === 0;
async function serverIsGone() {
  for (let i = 0; i < 80 && serverRuns(); i += 1) await sleep(100);
  return !serverRuns();
}

// Every step runs, also after one failed: each round on GitHub's Macs takes minutes.
const failed = [];
async function step(name, check) {
  console.log(`\n${name}`);
  try {
    await check();
    console.log('OK');
  } catch (err) {
    failed.push(name);
    console.error(err);
  }
}

try {
  await step('1. Opens, signs in, copies and quits', async () => {
    const first = await openApp({ RELAY_SMOKE_TEST: report }, 90);
    const ended = await first.ended();
    first.child.kill('SIGKILL'); // if it hangs, it must not get in the way of the next step
    assert.equal(ended, 0, 'the app quits by itself after the check');
    assert.ok(fs.existsSync(report), 'no report: quit the Relay Hub that is already open first');
    const found = JSON.parse(fs.readFileSync(report, 'utf8'));
    console.log(JSON.stringify(found, null, 2));
    assert.equal(found.error, undefined);
    assert.deepEqual(found.page.errors, [], 'the page has no script errors');
    assert.equal(found.page.signedIn, true, 'the page shows the message box');
    assert.equal(found.page.works, true, 'the page lists the agents');
    assert.equal(found.page.status, 200, 'the page may ask the server');
    assert.ok(!/token/.test(found.page.address), 'the access key is gone from the address');
    assert.equal(found.copied, true, 'copying reaches the Mac clipboard');
    assert.ok(await serverIsGone(), 'quitting ends the server');
    assert.equal(fs.statSync(data).mode & 0o077, 0, 'the data folder is private');
  });

  await step('2. The server ends when the app is killed', async () => {
    const second = await openApp({ RELAY_SMOKE_TEST: `${report}.second`, RELAY_SMOKE_STAY: '1' }, 90);
    for (let i = 0; i < 600 && !fs.existsSync(`${report}.second`); i += 1) await sleep(100);
    assert.ok(serverRuns(), 'the server runs');
    second.child.kill('SIGKILL');
    assert.ok(await serverIsGone(), 'the server noticed');
  });

  await step('3. Installs a CLI with the npm inside the app', async () => {
    const node = path.join(app, 'Contents', 'Helpers', 'node');
    const cli = path.join(app, 'Contents', 'Resources', 'app', 'src');
    const install = `
      const { installAgentCli } = await import(${JSON.stringify(path.join(cli, 'onboarding.mjs'))});
      const { detectCli } = await import(${JSON.stringify(path.join(cli, 'config.mjs'))});
      const { resolveDirectCliSpawn } = await import(${JSON.stringify(path.join(cli, 'cli-resolve.mjs'))});
      const { execFileSync } = await import('node:child_process');
      // First, so that a copy from Homebrew on this Mac is not taken for the new one.
      const { CLI_PREFIX } = await import(${JSON.stringify(path.join(cli, 'platform.mjs'))});
      process.env.PATH = CLI_PREFIX + '/bin:' + process.env.PATH;
      for (const id of ['claude', 'codex']) {
        await installAgentCli(id);
        const run = resolveDirectCliSpawn(id, ['--version']);
        console.log(id, detectCli(id).path, execFileSync(run.exe, run.args, { encoding: 'utf8' }).trim());
      }`;
    const home = path.join(work, 'home');
    fs.mkdirSync(home);
    const out = execFileSync(node, ['--input-type=module', '-e', install], { env: { ...env, HOME: home, SHELL: '/bin/zsh' }, encoding: 'utf8', timeout: 600000 });
    console.log(out);
    assert.match(out, /^claude .*Application Support\/RelayHub\/cli\/bin\/claude \d+\./m);
    assert.match(out, /^codex .*Application Support\/RelayHub\/cli\/bin\/codex .*\d+\./m);
  });

  await step('4. Nothing changed the app', () => {
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  });
} finally {
  const log = path.join(data, 'logs', 'daemon.log');
  if (fs.existsSync(log)) fs.copyFileSync(log, path.join(results, 'daemon.log'));
  fs.rmSync(work, { recursive: true, force: true });
}

if (failed.length) {
  console.error(`\nFAILED: ${failed.join(', ')}`);
  process.exit(1);
}
console.log('\nThe Mac app works.');
