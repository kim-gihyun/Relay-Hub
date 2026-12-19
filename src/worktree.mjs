import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function git(cwd, args, input = undefined) {
  return execFileSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 8000,
  });
}

export function canUseWorktrees(workspacePath) {
  if (!workspacePath || !fs.existsSync(workspacePath)) return false;
  try {
    git(workspacePath, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

export function createAgentWorktree(workspacePath, agentId) {
  if (!canUseWorktrees(workspacePath)) return null;
  const baseDir = path.join(workspacePath, '.relay', 'worktrees');
  fs.mkdirSync(baseDir, { recursive: true });
  const wtDir = path.join(baseDir, `${agentId}-${Date.now()}`);
  try {
    git(workspacePath, ['worktree', 'add', '--detach', wtDir, 'HEAD']);
    return wtDir;
  } catch {
    return null;
  }
}

export function captureWorktreeChanges(worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return { hasChanges: false, stat: '', patch: '' };
  }
  try {
    const status = git(worktreePath, ['status', '--short']).trim();
    const diff = git(worktreePath, ['diff']).trim();
    const stat = git(worktreePath, ['diff', '--stat']).trim();
    return {
      hasChanges: Boolean(status || diff),
      status,
      stat,
      patch: diff.slice(0, 60000),
    };
  } catch {
    return { hasChanges: false, stat: '', patch: '' };
  }
}

export function removeAgentWorktree(workspacePath, worktreePath) {
  if (!workspacePath || !worktreePath) return;
  try {
    git(workspacePath, ['worktree', 'remove', '--force', worktreePath]);
  } catch {
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function applyPatchToWorkspace(workspacePath, patchText) {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    throw new Error('Workspace path does not exist.');
  }
  if (!patchText || !patchText.trim()) {
    throw new Error('Patch is empty.');
  }
  git(workspacePath, ['apply', '--whitespace=nowarn', '-'], `${patchText.trimEnd()}\n`);
  return { applied: true };
}
