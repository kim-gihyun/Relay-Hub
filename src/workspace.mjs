import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.venv',
  '__pycache__',
  '.cache',
  'coverage',
  'data',
]);

function runGit(workspacePath, args) {
  try {
    return execFileSync('git', args, {
      cwd: workspacePath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
  } catch {
    return null;
  }
}

export function inspectWorkspace(workspacePath) {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    return {
      exists: false,
      workspacePath: workspacePath || '',
      isGitRepo: false,
      branch: null,
      modifiedFiles: [],
      diffSummary: '',
      recentFiles: [],
    };
  }

  const stat = fs.statSync(workspacePath);
  if (!stat.isDirectory()) {
    return {
      exists: false,
      workspacePath,
      isGitRepo: false,
      branch: null,
      modifiedFiles: [],
      diffSummary: '',
      recentFiles: [],
    };
  }

  const branch = runGit(workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const isGitRepo = branch !== null;
  let modifiedFiles = [];
  let diffSummary = '';

  if (isGitRepo) {
    const statusOut = runGit(workspacePath, ['status', '--short']) || '';
    modifiedFiles = statusOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 40)
      .map((line) => {
        const match = line.match(/^([A-Z?!]{1,2})\s+(.+)$/);
        return match
          ? { status: match[1], path: match[2] }
          : { status: 'M', path: line };
      });
    diffSummary = runGit(workspacePath, ['diff', '--stat']) || '';
  }

  const recentFiles = listWorkspaceFiles(workspacePath, 80);

  return {
    exists: true,
    workspacePath,
    isGitRepo,
    branch,
    modifiedFiles,
    diffSummary,
    recentFiles,
  };
}

export function listWorkspaceFiles(workspacePath, maxFiles = 100) {
  const results = [];
  if (!workspacePath || !fs.existsSync(workspacePath)) return results;

  function walk(dir, depth) {
    if (depth > 3 || results.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(workspacePath, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          results.push({ path: rel, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore unreadable file
        }
      }
    }
  }

  walk(workspacePath, 0);
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles);
}

export function readWorkspaceFile(workspacePath, relPath, maxBytes = 24000) {
  if (!workspacePath || !relPath) return null;
  const resolvedRoot = path.resolve(workspacePath);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  if (!resolvedTarget.startsWith(resolvedRoot)) {
    throw new Error('Path traversal outside workspace is not allowed.');
  }
  if (!fs.existsSync(resolvedTarget)) {
    throw new Error(`File not found: ${relPath}`);
  }
  const st = fs.statSync(resolvedTarget);
  if (!st.isFile()) {
    throw new Error(`Not a file: ${relPath}`);
  }
  const buf = fs.readFileSync(resolvedTarget);
  const truncated = buf.byteLength > maxBytes;
  const content = buf.subarray(0, maxBytes).toString('utf8');
  return {
    path: path.relative(resolvedRoot, resolvedTarget).replace(/\\/g, '/'),
    size: st.size,
    truncated,
    content,
  };
}

export function getWorkspaceDiff(workspacePath, relPath = null) {
  if (!workspacePath || !fs.existsSync(workspacePath)) return '';
  const args = relPath ? ['diff', '--', relPath] : ['diff'];
  const out = runGit(workspacePath, args);
  return (out || '').slice(0, 32000);
}

export function revertWorkspaceFile(workspacePath, relPath) {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    throw new Error('Workspace does not exist.');
  }
  if (!relPath) throw new Error('File path is required.');
  const resolvedRoot = path.resolve(workspacePath);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  if (!resolvedTarget.startsWith(resolvedRoot)) {
    throw new Error('Path traversal outside workspace is not allowed.');
  }
  execFileSync('git', ['checkout', '--', relPath], {
    cwd: workspacePath,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
  });
  return { reverted: true, path: relPath };
}
