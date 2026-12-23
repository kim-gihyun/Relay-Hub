// Runs the test suite in sealed environments: every test file gets its own throwaway data
// folder and its own throwaway user profile, so tests never read or write real Relay data,
// real agent credentials, or the network (update checks are switched off) - and one file's
// settings can never leak into another file's assertions.
//
//   node scripts/run-tests.mjs                      run everything
//   node scripts/run-tests.mjs test/security.test.mjs
//   node scripts/run-tests.mjs --test-name-pattern="pairing"
//
// Files run side by side (they share nothing), at most four at a time so timing-sensitive
// tests still get a free core. RELAY_TEST_JOBS=1 runs them one after another.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDir = path.join(root, 'test');

const args = process.argv.slice(2);
const requested = args.filter((arg) => !arg.startsWith('-'));
const passThrough = args.filter((arg) => arg.startsWith('-'));

const files = requested.length
  ? requested.map((name) => path.relative(root, path.resolve(root, name)))
  : fs
      .readdirSync(testDir)
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => path.join('test', name));

// Keep git and node on PATH, but drop every folder that holds an agent CLI or winget. The suite
// then behaves the same with or without them installed, and can never start, install or update
// a real one: the "Update CLIs" tests would otherwise upgrade the CLIs on this computer.
const REAL_TOOLS = ['claude', 'codex', 'gemini', 'agy', 'winget'];
const holdsRealTool = (dir) =>
  REAL_TOOLS.some((name) =>
    ['', '.exe', '.cmd', '.ps1'].some((ext) => {
      try {
        // lstat: winget.exe is an app alias, which stat cannot follow
        return !fs.lstatSync(path.join(dir, name + ext)).isDirectory();
      } catch {
        return false;
      }
    })
  );
const sep = path.delimiter;
const cleanPath = String(process.env.PATH || process.env.Path || '')
  .split(sep)
  .map((entry) => entry.trim().replace(/^"|"$/g, ''))
  .filter((entry) => entry && !/[\\/]npm[\\/]?$/i.test(entry) && !holdsRealTool(entry))
  .join(sep);

/**
 * On a Mac one folder (Homebrew's) often holds an agent CLI as well as node or git, so leaving
 * it out would lose those. Each sandbox gets links to just these two.
 */
function safeBin(sandbox) {
  if (process.platform === 'win32') return [];
  const bin = path.join(sandbox, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const withGit = (dirs) => dirs.find((dir) => dir && fs.existsSync(path.join(dir, 'git')));
  const all = String(process.env.PATH || '').split(sep);
  if (!withGit(cleanPath.split(sep)) && withGit(all)) fs.symlinkSync(path.join(withGit(all), 'git'), path.join(bin, 'git'));
  return [bin];
}

function sealedEnv(sandbox) {
  const dataDir = path.join(sandbox, 'data');
  const home = path.join(sandbox, 'home');
  const roaming = path.join(home, 'AppData', 'Roaming');
  const local = path.join(home, 'AppData', 'Local');
  const win = process.platform === 'win32';
  const folders = win ? [roaming, local] : [path.join(home, 'Library', 'Application Support')];
  for (const dir of [dataDir, ...folders]) fs.mkdirSync(dir, { recursive: true });

  const env = { ...process.env };
  delete env.Path;
  Object.assign(env, {
    PATH: [...safeBin(sandbox), cleanPath].join(sep),
    RELAY_CLI_DIRS: '', // never look for CLIs outside PATH
    RELAY_DATA_DIR: dataDir,
    RELAY_DISABLE_UPDATE_CHECK: '1',
    USERPROFILE: home,
    HOME: home,
  });
  if (win) Object.assign(env, { APPDATA: roaming, LOCALAPPDATA: local });
  else for (const key of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) delete env[key];
  for (const key of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_CLOUD_PROJECT',
    'RELAY_AUTH_TOKEN',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
  ]) {
    delete env[key];
  }
  return env;
}

const failed = [];
const jobs = Math.max(
  1,
  Number.parseInt(process.env.RELAY_TEST_JOBS || '', 10) || Math.min(4, Math.floor(os.availableParallelism() / 2))
);

/** Runs one file in its own sandbox and prints its output in one piece when it is done. */
function runFile(file) {
  return new Promise((resolve) => {
    if (!fs.existsSync(path.join(root, file))) {
      console.error(`No such test file: ${file}`);
      failed.push(file);
      return resolve();
    }
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
    const output = [];
    const child = spawn(process.execPath, ['--test', '--test-timeout=300000', ...passThrough, file], {
      cwd: root,
      env: sealedEnv(sandbox),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => output.push(chunk));
    child.stderr.on('data', (chunk) => output.push(chunk));
    child.on('error', (err) => output.push(Buffer.from(`${err.message}\n`)));
    child.on('close', (code) => {
      process.stdout.write(`\n# ${file}\n`);
      process.stdout.write(Buffer.concat(output));
      if (code !== 0) failed.push(file);
      try {
        fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // a locked SQLite file on Windows is not worth failing the run over
      }
      resolve();
    });
  });
}

const queue = [...files];
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (queue.length) await runFile(queue.shift());
  })
);

if (failed.length) {
  console.error(`\nFAILED: ${failed.join(', ')}`);
  process.exit(1);
}
console.log(`\nAll ${files.length} test file${files.length === 1 ? '' : 's'} passed.`);
