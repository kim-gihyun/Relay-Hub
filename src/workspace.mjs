import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SAFE_DIFF, git, gitSync } from './git.mjs';
import { isMac } from './platform.mjs';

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

/**
 * Resolve `relPath` inside `workspacePath` and refuse anything that escapes it - by "..",
 * by an absolute path, by a sibling folder sharing the same prefix (C:\\app vs C:\\app-secrets),
 * or through a symlink that points outside the workspace.
 */
export function resolveInsideWorkspace(workspacePath, relPath) {
  const resolvedRoot = path.resolve(String(workspacePath || ''));
  const resolvedTarget = path.resolve(resolvedRoot, String(relPath || ''));
  const inside = (root, target) => {
    const rel = path.relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  if (!inside(resolvedRoot, resolvedTarget)) {
    throw new Error('Path traversal outside workspace is not allowed.');
  }
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realTarget = fs.realpathSync(resolvedTarget);
    if (!inside(realRoot, realTarget)) {
      throw new Error('Path traversal outside workspace is not allowed.');
    }
  } catch (err) {
    if (/traversal/.test(err.message)) throw err;
    // Target does not exist yet: the lexical check above is all that applies.
  }
  return { resolvedRoot, resolvedTarget };
}

function runGit(workspacePath, args) {
  try {
    return gitSync(workspacePath, args).trim();
  } catch {
    return null;
  }
}

export function insideGitRepo(dir) {
  let current = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

const GIT_STATUS = ['-c', 'core.quotepath=false', 'status', '--short', '--branch'];
const GIT_DIFF = ['diff', '--stat', ...SAFE_DIFF];

function readGitStatus(out) {
  const [head = '', ...changes] = out.split(/\r?\n/);
  const name = head.replace(/^## (?:No commits yet on |Initial commit on )?/, '').split('...')[0].trim();
  return {
    branch: /^HEAD \(no branch\)/.test(name) ? 'HEAD' : name || null,
    modifiedFiles: changes
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 40)
      .map((line) => {
        const match = line.match(/^([A-Z?!]{1,2})\s+(.+)$/);
        return match ? { status: match[1], path: match[2] } : { status: 'M', path: line };
      }),
  };
}

const isFolder = (dir) => Boolean(dir) && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;

function describe(workspacePath, exists, statusOut, diffOut, withFiles) {
  return {
    exists,
    workspacePath: workspacePath || '',
    isGitRepo: statusOut !== null,
    ...(statusOut === null ? { branch: null, modifiedFiles: [] } : readGitStatus(statusOut)),
    diffSummary: diffOut || '',
    recentFiles: exists && withFiles ? listWorkspaceFiles(workspacePath, 80) : [],
  };
}

/** Blocks while git runs. The server uses inspectWorkspaceAsync, so replies keep streaming. */
export function inspectWorkspace(workspacePath, { withFiles = true } = {}) {
  if (!isFolder(workspacePath)) return describe(workspacePath, false, null, null, withFiles);
  const repo = insideGitRepo(workspacePath);
  const statusOut = repo ? runGit(workspacePath, GIT_STATUS) : null;
  const diffOut = statusOut === null ? null : runGit(workspacePath, GIT_DIFF);
  return describe(workspacePath, true, statusOut, diffOut, withFiles);
}

export async function inspectWorkspaceAsync(workspacePath, { withFiles = true } = {}) {
  if (!isFolder(workspacePath)) return describe(workspacePath, false, null, null, withFiles);
  const ask = (args) => git(workspacePath, args, { timeout: 3000 }).then((out) => out.trim(), () => null);
  const repo = insideGitRepo(workspacePath);
  const [statusOut, diffOut] = repo ? await Promise.all([ask(GIT_STATUS), ask(GIT_DIFF)]) : [null, null];
  return describe(workspacePath, true, statusOut, diffOut, withFiles);
}

/** Finder's own files, app bundles, and for the home folder what macOS asks permission for. */
function skipOnMac(name, dir) {
  if (name === '.DS_Store' || name === '.localized' || name.startsWith('._')) return true;
  if (/\.(?:app|photoslibrary)$/i.test(name)) return true;
  const guarded = ['Library', 'Pictures', 'Music', 'Movies', 'Desktop', 'Documents', 'Downloads', '.Trash'];
  return path.resolve(dir) === os.homedir() && guarded.includes(name);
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
      if (IGNORED_DIRS.has(entry.name) || (isMac && skipOnMac(entry.name, dir))) continue;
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
  const { resolvedRoot, resolvedTarget } = resolveInsideWorkspace(workspacePath, relPath);
  if (!fs.existsSync(resolvedTarget)) {
    throw new Error(`File not found: ${relPath}`);
  }
  const st = fs.statSync(resolvedTarget);
  if (!st.isFile()) {
    throw new Error(`Not a file: ${relPath}`);
  }
  // Read only what is needed instead of loading a possibly huge file into memory.
  const truncated = st.size > maxBytes;
  const fd = fs.openSync(resolvedTarget, 'r');
  let content = '';
  try {
    const buf = Buffer.alloc(Math.min(st.size, maxBytes));
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    content = buf.subarray(0, read).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  return {
    path: path.relative(resolvedRoot, resolvedTarget).replace(/\\/g, '/'),
    size: st.size,
    truncated,
    content,
  };
}

export function getWorkspaceDiff(workspacePath, relPath = null) {
  if (!workspacePath || !fs.existsSync(workspacePath)) return '';
  if (relPath) resolveInsideWorkspace(workspacePath, relPath);
  const args = ['diff', ...SAFE_DIFF, ...(relPath ? ['--', relPath] : [])];
  const out = runGit(workspacePath, args);
  return (out || '').slice(0, 32000);
}

export function revertWorkspaceFile(workspacePath, relPath) {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    throw new Error('Workspace does not exist.');
  }
  if (!relPath) throw new Error('File path is required.');
  resolveInsideWorkspace(workspacePath, relPath);
  gitSync(workspacePath, ['checkout', '--', relPath], { timeout: 5000 });
  return { reverted: true, path: relPath };
}
