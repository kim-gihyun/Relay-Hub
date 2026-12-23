// How Relay runs git. A thread's folder can be a project somebody downloaded, so:
//   * git is started by its full path. Windows looks for a bare "git" in the project folder
//     first, and would run a git.exe lying there;
//   * the settings in the project's own .git/config that start other programs are switched off.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { detectCli } from './config.mjs';
import { isMac } from './platform.mjs';

const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
/** Add to every `git diff`: a project can name its own diff programs. */
export const SAFE_DIFF = ['--no-ext-diff', '--no-textconv'];
const MAX_OUTPUT = 64 * 1024 * 1024;

// Every Mac has /usr/bin/git, but without Apple's developer tools it is a stand-in that opens an
// "install developer tools" window. Relay asks for Git's state on its own, so never start that one.
let macGit = { at: 0, exe: null };
function realMacGit() {
  if (macGit.exe || Date.now() - macGit.at < 30000) return macGit.exe;
  macGit = { at: Date.now(), exe: null };
  try {
    const options = { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] };
    const tools = execFileSync('/usr/bin/xcode-select', ['-p'], options).trim();
    macGit.exe = [path.join(tools, 'usr', 'bin', 'git'), '/opt/homebrew/bin/git', '/usr/local/bin/git'].find((p) => fs.existsSync(p)) || null;
  } catch {
    macGit.exe = ['/opt/homebrew/bin/git', '/usr/local/bin/git'].find((p) => fs.existsSync(p)) || null;
  }
  return macGit.exe;
}

function gitExe() {
  let found = detectCli('git').path;
  if (isMac && found === '/usr/bin/git') {
    found = realMacGit();
    if (!found) throw new Error("Git is not installed on this Mac. Install Apple's Command Line Tools: run xcode-select --install in Terminal.");
  }
  if (!found || (process.platform === 'win32' && !/\.exe$/i.test(found))) {
    throw new Error('Git was not found on this computer.');
  }
  return found;
}

/** Blocks until git is done. Only for small, quick questions. */
export function gitSync(cwd, args, { timeout = 3000 } = {}) {
  return execFileSync(gitExe(), [...SAFE, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    windowsHide: true,
    maxBuffer: MAX_OUTPUT,
  });
}

/** Resolves to what git printed, rejects when it fails. Everything else keeps running meanwhile. */
export async function git(cwd, args, { input = '', timeout = 8000 } = {}) {
  const exe = gitExe();
  return new Promise((resolve, reject) => {
    const options = { cwd, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: MAX_OUTPUT };
    const child = execFile(exe, [...SAFE, ...args], options, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    child.stdin.on('error', () => {}); // git can be done before it has read everything
    child.stdin.end(input);
  });
}
