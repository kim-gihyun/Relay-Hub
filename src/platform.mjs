// What differs between Windows and macOS: where things live, how programs are found, and the
// words for them. This file imports nothing from Relay, so every other file can use it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const isWin = process.platform === 'win32';
export const isMac = process.platform === 'darwin';

/** Folders of the installed app and of Claude Desktop. Takes the platform so tests can ask for any. */
export function appPaths({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'darwin') {
    const support = path.posix.join(home, 'Library', 'Application Support');
    return {
      relayHome: `${support}/RelayHub`,
      claudeDesktop: `${support}/Claude`,
      ownWorkspace: path.posix.join(home, 'Relay Hub'),
    };
  }
  return {
    relayHome: path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'RelayHub'),
    claudeDesktop: path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude'),
    ownWorkspace: path.join(home, 'Documents'),
  };
}

/** "Open Relay Hub from ..." */
export const OPEN_FROM = isMac ? 'the Applications folder or the menu bar' : 'the Start Menu or the tray icon';
export const TRAY_NAME = isMac ? 'menu bar icon' : 'tray icon';

/**
 * Folders an agent must never be given as its project: Relay's own files, the inside of an app,
 * and on a Mac the top of the disk, which is where apps opened from Finder start.
 */
export function isUnsafeWorkspace(folder, platform = process.platform) {
  const p = String(folder || '');
  if (/[\\/]AppData[\\/]Local[\\/]RelayHub(?:[\\/]app)?$/i.test(p)) return true;
  if (platform !== 'darwin') return false;
  return p === '/' || /\/Library\/Application Support\/RelayHub(?:\/|$)/i.test(p) || /\.app(?:\/|$)/i.test(p);
}

/** "~/Projects" as people type it. No program but a shell understands the "~". */
export const expandHome = (folder) => String(folder || '').trim().replace(/^~(?=$|[\\/])/, () => os.homedir());

/** Was this file started directly? Compares real paths: Node resolves links in import.meta.url. */
export function isMainModule(metaUrl) {
  try {
    return Boolean(process.argv[1]) && pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href === metaUrl;
  } catch {
    return false;
  }
}

/**
 * Swaps in new contents in one step. Keeps who may read the file (these files can hold tokens),
 * and when the file is a link, changes the file it points to instead of replacing the link.
 */
export function replaceFile(filePath, contents, { newFileMode = 0o600, rename = fs.renameSync } = {}) {
  let target = filePath;
  let mode = newFileMode;
  try {
    target = fs.realpathSync(filePath);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    // a new file
  }
  const tmp = `${target}.relay-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, contents, { encoding: 'utf8', mode });
    if (!isWin) fs.chmodSync(tmp, mode);
    rename(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Finding programs on a Mac
// ---------------------------------------------------------------------------

/** True when this Node.js is the copy inside Relay Hub.app. */
export const inAppBundle = isMac && /\.app\/Contents\//.test(process.execPath);

/** Where the Mac app installs agent CLIs. Never inside the app: that would break its signature. */
export const CLI_PREFIX = path.join(appPaths().relayHome, 'cli');

/** Folders programs are installed to that an app opened from Finder is not told about. */
export function extraCliDirs({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  // The tests switch these off, so they can never start or update a real CLI.
  if (env.RELAY_CLI_DIRS !== undefined) return env.RELAY_CLI_DIRS.split(path.delimiter).filter(Boolean);
  if (platform !== 'darwin') return [];
  let nvm = [];
  try {
    const versions = path.join(home, '.nvm', 'versions', 'node');
    nvm = fs
      .readdirSync(versions)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((name) => path.join(versions, name, 'bin'));
  } catch {
    // nvm is not used here
  }
  return [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, 'Library', 'pnpm'),
    ...nvm,
    path.join(CLI_PREFIX, 'bin'),
  ];
}

/** Joins PATH values, first come first served, without doubles or relative folders. */
export function mergePaths(...parts) {
  const dirs = parts.flatMap((part) => (Array.isArray(part) ? part : String(part || '').split(':')));
  return [...new Set(dirs.map((d) => d.trim()).filter((d) => d.startsWith('/')))].join(':');
}

const startPath = process.env.PATH || '';

/** Everything Relay starts inherits this PATH. The Node.js in the app comes last: the user's own wins. */
function useMacPath(shellPath = '') {
  const own = process.env.RELAY_CLI_DIRS === undefined ? [path.dirname(process.execPath)] : [];
  process.env.PATH = mergePaths(shellPath, startPath, extraCliDirs(), own);
  process.env.LANG ||= 'en_US.UTF-8';
}
if (isMac) useMacPath();

/** Asks the user's own shell for its PATH, the way it is in Terminal. Empty when it does not say. */
export function askShellForPath({ shell = process.env.SHELL || os.userInfo().shell || '/bin/zsh', timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    if (isWin || !path.isAbsolute(shell) || !fs.existsSync(shell)) return resolve('');
    // The marks keep whatever a start-up file prints out of the answer. printenv, not $PATH:
    // fish keeps PATH as a list.
    const mark = `relay-${crypto.randomBytes(8).toString('hex')}`;
    const ask = `printf '%s' '${mark}'; /usr/bin/printenv PATH; printf '%s' '${mark}'`;
    const child = spawn(shell, [/csh$/.test(shell) ? '-ic' : '-ilc', ask], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, DISABLE_AUTO_UPDATE: 'true', ZSH_TMUX_AUTOSTART: 'false', ZSH_TMUX_AUTOSTARTED: 'true' },
    });
    let out = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout.destroy();
      try {
        process.kill(-child.pid, 'SIGKILL'); // a start-up file can leave something running
      } catch {
        // already gone
      }
      resolve(out.split(mark)[1]?.trim() || '');
    };
    const timer = setTimeout(finish, timeoutMs);
    child.on('error', finish);
    child.on('close', finish);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      out = (out + chunk).slice(-60000);
      if (out.split(mark).length > 2) finish();
    });
  });
}

/** Adds the shell's PATH to ours. Resolves to true when that changed something. */
export async function addShellPath() {
  if (!isMac || process.env.RELAY_CLI_DIRS !== undefined) return false;
  const before = process.env.PATH;
  useMacPath(await askShellForPath());
  return process.env.PATH !== before;
}
