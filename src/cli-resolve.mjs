// Resolves how to launch an agent CLI (claude / codex / gemini) without going through a shell.
//
// On Windows the npm "claude.cmd" style shims can only be started through cmd.exe, and
// cmd.exe re-parses its command line (&, |, ^, %VAR%). So we look for the real entry point
// behind the shim and start that directly; cmd.exe is a last resort with strict argument checks.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectCli } from './config.mjs';
import { spawnGroup } from './process-tree.mjs';

export const CLI_PACKAGES = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  gemini: '@google/gemini-cli',
};

// Entry point of each package, relative to its node_modules folder.
const CLI_ENTRIES = {
  claude: { rel: ['@anthropic-ai', 'claude-code', 'bin', 'claude.exe'], viaNode: false },
  codex: { rel: ['@openai', 'codex', 'bin', 'codex.js'], viaNode: true },
  gemini: { rel: ['@google', 'gemini-cli', 'bundle', 'gemini.js'], viaNode: true },
};

// Full path, and no looking in the current folder: that folder is the user's project, and a
// downloaded project could contain its own "claude.cmd", "node.cmd" or "cmd.exe".
export const CMD_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
export const noCurrentDirLookup = (env = process.env) => ({ ...env, NoDefaultCurrentDirectoryInExePath: '1' });

const CMD_UNSAFE = /[&|<>^%!"\r\n`]/;

export function isKnownCli(command) {
  return command === 'agy' || Object.hasOwn(CLI_PACKAGES, String(command || ''));
}

function candidateModuleDirs(command) {
  const dirs = [];
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  dirs.push(path.join(appData, 'npm', 'node_modules'));
  // Custom npm prefixes (nvm-windows, volta, scoop...): the shim sits next to node_modules.
  try {
    const found = detectCli(command);
    if (found?.path) dirs.push(path.join(path.dirname(found.path), 'node_modules'));
  } catch {
    // ignore
  }
  return [...new Set(dirs)];
}

export function resolveDirectCliSpawn(command, args = []) {
  const isWin = os.platform() === 'win32';
  if (!isKnownCli(command)) throw new Error(`Unknown agent CLI: ${command}`);
  if (!isWin) {
    // What was found is what runs, also when it is outside PATH. Codex and Gemini are scripts for
    // Node.js: use the one running Relay, because a Mac may have no other.
    const found = detectCli(command).path;
    if (!found) return { exe: command, args };
    const real = fs.realpathSync(found);
    return /\.[cm]?js$/i.test(real) ? { exe: process.execPath, args: [real, ...args] } : { exe: found, args };
  }

  // Antigravity's CLI is one signed .exe from Google's own installer, not an npm package.
  const entry = CLI_ENTRIES[command];
  for (const modulesDir of entry ? candidateModuleDirs(command) : []) {
    const full = path.join(modulesDir, ...entry.rel);
    if (fs.existsSync(full)) {
      return entry.viaNode ? { exe: process.execPath, args: [full, ...args] } : { exe: full, args };
    }
  }

  // Native installs (e.g. Claude Code's own installer) put a real .exe on PATH.
  try {
    const found = detectCli(command);
    if (found?.path && /\.exe$/i.test(found.path) && fs.existsSync(found.path)) {
      return { exe: found.path, args };
    }
  } catch {
    // ignore
  }

  if (!entry) throw new Error('The Antigravity CLI was not found. Install it from Connect.');

  // Last resort: the .cmd shim through cmd.exe. Refuse anything cmd.exe would reinterpret.
  for (const arg of args) {
    if (CMD_UNSAFE.test(String(arg))) {
      throw new Error(
        `Refusing to pass an argument with shell characters to ${command}. Reinstall the ${command} CLI with npm so Relay can launch it directly.`
      );
    }
  }
  return { exe: CMD_EXE, args: ['/d', '/s', '/c', command, ...args], viaCmd: true };
}

const CLI_NAMES = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', agy: 'Antigravity' };

/**
 * Starts an agent CLI. Windows reports a program file that is missing, half written or still
 * being scanned as a synchronous "spawn UNKNOWN" / EBUSY / EACCES. That is what a CLI looks
 * like when its update was interrupted or is running in another window, so say that.
 */
export function spawnAgentCli(command, args, options) {
  const target = resolveDirectCliSpawn(command, args);
  let child;
  try {
    child = spawnGroup(target.exe, target.args, target.viaCmd ? { ...options, env: noCurrentDirLookup(options?.env) } : options);
  } catch (cause) {
    if (!['UNKNOWN', 'EBUSY', 'EACCES', 'EPERM', 'ENOENT', 'EFTYPE', 'ENOEXEC'].includes(cause?.code) && !/^Unknown system error/.test(cause?.code)) throw cause;
    const name = CLI_NAMES[command] || command;
    const err = new Error(
      `The ${name} CLI is not completely installed. An update may still be running: wait a minute and try again. If it stays like this, press Update in Connect to repair it.`,
      { cause }
    );
    err.code = 'CLI_BROKEN';
    err.detail = `${cause.message} (${target.exe})`;
    throw err;
  }
  // Something the agent started (a dev server, a watcher) can keep the CLI's output open for as
  // long as it runs. The CLI itself is done, so stop listening shortly after it exits.
  child.once('exit', () => {
    const timer = setTimeout(() => {
      // One more turn of the event loop, so output that already arrived is read first.
      setImmediate(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      });
    }, 1500);
    timer.unref?.();
    child.once('close', () => clearTimeout(timer));
  });
  return child;
}
