// Starting programs so that they can be stopped together with everything they start.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWin } from './platform.mjs';

const leaders = new WeakSet(); // children that lead their own process group (macOS, Linux)
const live = new Set(); // groups to end if Relay itself ends

/**
 * Like spawn(). Outside Windows the program becomes the leader of its own process group: a
 * signal reaches only one process there, so without a group the shells, servers and test runs
 * an agent started would carry on after Stop.
 */
export function spawnGroup(command, args, { outlive = false, ...options } = {}) {
  // Windows ends a program with the one that started it, unless it is detached or behind cmd.exe.
  const detached = !isWin || (outlive && !/cmd\.exe$/i.test(command));
  const child = spawn(command, args, { ...options, detached });
  if (!isWin && child.pid > 1) {
    leaders.add(child);
    if (!outlive) live.add(child);
    child.once('exit', () => {
      if (!child.relayStopping) live.delete(child);
    });
  }
  return child;
}

function signal(child, name) {
  try {
    if (leaders.has(child)) process.kill(-child.pid, name);
    else child.kill(name);
  } catch {
    // already gone
  }
}

/** Stops a program and everything it started. */
export function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (isWin) {
    // The CLIs run as cmd.exe -> node -> workers, and child.kill() only ends the first process.
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => signal(child));
      killer.unref?.();
    } catch {
      signal(child);
    }
    return;
  }
  child.relayStopping = true;
  signal(child, 'SIGTERM');
  // Also when the program itself has gone by then: what it started may have ignored the request.
  const hardKill = setTimeout(() => {
    signal(child, 'SIGKILL');
    live.delete(child);
  }, 2500);
  hardKill.unref?.();
}

if (!isWin) {
  process.on('exit', () => {
    for (const child of live) signal(child, 'SIGKILL');
  });
}

/**
 * Runs an install or update to its end, also when Relay is quit meanwhile: halfway, the old
 * program is already gone and the new one not there yet. Its output goes to files, because a
 * pipe would break, and the installer with it, once Relay has ended.
 * Resolves to { code, out, err }; rejects when it cannot start or takes too long.
 */
export function runToEnd(command, args, { timeoutMs, tooLong, ...options }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-install-'));
  const files = ['out', 'err'].map((name) => path.join(dir, name));
  const handles = files.map((file) => fs.openSync(file, 'w'));
  const tidy = () => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, () => {});
  return new Promise((resolve, reject) => {
    const child = spawnGroup(command, args, { ...options, outlive: true, windowsHide: true, stdio: ['ignore', ...handles] });
    const timer = setTimeout(() => {
      killProcessTree(child);
      reject(new Error(tooLong));
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
      tidy();
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const [out, err] = files.map((file) => fs.readFileSync(file, 'utf8').slice(-4000));
      resolve({ code, out, err });
      tidy();
    });
  }).finally(() => handles.forEach((handle) => fs.closeSync(handle)));
}
