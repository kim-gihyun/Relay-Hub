// Compare gives every agent its own copy of the project (a git worktree), so their edits do not
// mix. What an agent changed is saved as a patch before its copy is deleted. If that cannot be
// done, the copy stays: it is the only place the work exists.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SAFE_DIFF, git } from './git.mjs';
import { killProcessTree, spawnGroup } from './process-tree.mjs';
import { insideGitRepo } from './workspace.mjs';

// The patch is stored with the reply and sent to the window, so it cannot be endless.
const MAX_PATCH_CHARS = 2_000_000;
const startCommits = new Map(); // worktree folder -> the commit it was created from

export async function canUseWorktrees(workspacePath) {
  if (!workspacePath || !fs.existsSync(workspacePath) || !insideGitRepo(workspacePath)) return false;
  try {
    await git(workspacePath, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

export async function createAgentWorktree(workspacePath, agentId) {
  if (!(await canUseWorktrees(workspacePath))) return null;
  // The same agent can fill two places, and both start in the same millisecond.
  const name = `${agentId}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  const wtDir = path.join(workspacePath, '.relay', 'worktrees', name);
  try {
    fs.mkdirSync(path.dirname(wtDir), { recursive: true });
    const commit = (await git(workspacePath, ['rev-parse', 'HEAD'])).trim();
    await git(workspacePath, ['worktree', 'add', '--detach', wtDir, commit], { timeout: 30000 });
    startCommits.set(wtDir, commit);
    return wtDir;
  } catch {
    return null;
  }
}

/**
 * Everything the agent changed since its copy was made: edits, new files, staged and committed
 * work. `failed` means there may be changes that could not be saved: keep the folder.
 */
export async function captureWorktreeChanges(worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return { hasChanges: false, stat: '', patch: '' };
  const base = startCommits.get(worktreePath) || 'HEAD';
  let stat = '';
  try {
    await git(worktreePath, ['add', '-A'], { timeout: 30000 });
    stat = (await git(worktreePath, ['diff', '--cached', '--stat', ...SAFE_DIFF, base], { timeout: 30000 })).trim();
    const patch = await git(worktreePath, ['diff', '--cached', '--binary', '--no-color', ...SAFE_DIFF, base], { timeout: 30000 });
    if (patch.length > MAX_PATCH_CHARS) return { hasChanges: true, failed: true, stat, patch: '' };
    return { hasChanges: Boolean(patch), stat, patch };
  } catch {
    return { hasChanges: true, failed: true, stat, patch: '' };
  }
}

export async function removeAgentWorktree(workspacePath, worktreePath) {
  if (!workspacePath || !worktreePath) return;
  startCommits.delete(worktreePath);
  try {
    await git(workspacePath, ['worktree', 'remove', '--force', worktreePath], { timeout: 30000 });
  } catch {
    await fs.promises.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  }
}

export async function applyPatchToWorkspace(workspacePath, patchText) {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    throw new Error('Workspace path does not exist.');
  }
  if (!patchText || !patchText.trim()) {
    throw new Error('Patch is empty.');
  }
  const input = patchText.endsWith('\n') ? patchText : `${patchText}\n`;
  await git(workspacePath, ['apply', '--whitespace=nowarn', '-'], { input, timeout: 30000 });
  return { applied: true };
}

const lastLines = (text, count) => text.trim().split(/\r?\n/).slice(-count).join('\n').slice(0, 320);

/** Runs the user's own check command (Settings) in an agent's copy. Never throws. */
export function verifyWorktree(worktreePath, command, { timeoutMs = 45000, signal = null } = {}) {
  const cmd = String(command || '').trim();
  if (!cmd || !worktreePath || !fs.existsSync(worktreePath)) return Promise.resolve(null);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawnGroup(cmd, [], { cwd: worktreePath, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let stopped = '';
    let settled = false;
    const finish = (code, failure = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      const ok = code === 0 && !stopped;
      resolve({
        ok,
        exitCode: ok ? 0 : code || 1,
        command: cmd,
        durationMs: Date.now() - startedAt,
        summary: ok ? lastLines(stdout, 4) : stopped || lastLines(`${stdout}\n${stderr}`, 5) || failure || 'Verification failed',
      });
    };
    // The folder is deleted right after this, which Windows refuses while the command still runs
    // in it: so stop it first, and answer once it is gone.
    const stop = (why) => {
      stopped = why;
      killProcessTree(child);
      setTimeout(() => finish(1), 3000).unref?.();
    };
    const onAbort = () => stop('Stopped.');
    const timer = setTimeout(() => stop(`Stopped after ${Math.round(timeoutMs / 1000)} s.`), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (s) => (stdout = (stdout + s).slice(-8000)));
    child.stderr.setEncoding('utf8').on('data', (s) => (stderr = (stderr + s).slice(-8000)));
    child.on('error', (err) => finish(1, err.message));
    child.on('exit', (code) => setTimeout(() => finish(code), 300));
    child.on('close', (code) => finish(code));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}
