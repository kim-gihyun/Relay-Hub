// Registers (or removes) the Relay Hub MCP server in the config files of other local AI apps.
//
//   node scripts/register-mcp.mjs                 register in every app that is installed (detected)
//   node scripts/register-mcp.mjs --refresh       only rewrite entries that already exist (after an update)
//   node scripts/register-mcp.mjs --unregister    remove the relay-hub entry everywhere it exists
//   optional: --apps=claude-code,cursor           limit to these app ids (unknown ids are ignored)
//
// Rules: never create config folders for apps that are not installed; never write over a file
// that does not parse; write atomically (temp file + rename) after re-reading the file; keep
// timestamped backups (3 newest) only when the content actually changes.
// stdout is exactly one JSON object (src/onboarding.mjs parses it).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appPaths, replaceFile } from '../src/platform.mjs';

const BACKUP_KEEP = 3;
const MARKER_START = '# >>> relay-hub MCP >>>';
const MARKER_END = '# <<< relay-hub MCP <<<';
const SERVER_NAME = 'relay-hub';

function parseArgs(argv) {
  let mode = 'register';
  let apps = null;
  for (const arg of argv) {
    if (arg === '--unregister') mode = 'unregister';
    else if (arg === '--refresh') mode = 'refresh';
    else if (arg.startsWith('--apps=')) {
      apps = new Set(
        arg
          .slice('--apps='.length)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      );
    }
  }
  return { mode, apps };
}

const home = os.homedir();
const { relayHome, claudeDesktop } = appPaths();
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

const nodePath = process.execPath;
const installedMcpScript = path.join(relayHome, 'app', 'src', 'mcp-server.mjs');
const repoMcpScript = path.resolve(scriptDir, '..', 'src', 'mcp-server.mjs');
const mcpScript = fs.existsSync(installedMcpScript) ? installedMcpScript : repoMcpScript;
const dataDir = process.env.RELAY_DATA_DIR
  ? path.resolve(process.env.RELAY_DATA_DIR)
  : path.join(relayHome, 'data');

const serverEntry = {
  command: nodePath,
  args: [mcpScript],
  env: {
    RELAY_DATA_DIR: dataDir,
  },
};

// Keep ids / paths / detection in sync with inspectMcpAppsStatus() in src/onboarding.mjs.
const TARGETS = [
  { id: 'claude-code', label: 'Claude Code', type: 'json', path: path.join(home, '.claude.json'), dirCheck: path.join(home, '.claude') },
  { id: 'claude-desktop', label: 'Claude Desktop', type: 'json', path: path.join(claudeDesktop, 'claude_desktop_config.json'), dirCheck: claudeDesktop },
  { id: 'codex', label: 'Codex', type: 'toml', path: path.join(home, '.codex', 'config.toml'), dirCheck: path.join(home, '.codex') },
  { id: 'antigravity', label: 'Antigravity', type: 'json', path: path.join(home, '.gemini', 'config', 'mcp_config.json'), dirCheck: path.join(home, '.gemini', 'antigravity') },
  { id: 'gemini-cli', label: 'Gemini CLI', type: 'json', path: path.join(home, '.gemini', 'settings.json'), dirCheck: path.join(home, '.gemini') },
  { id: 'cursor', label: 'Cursor', type: 'json', path: path.join(home, '.cursor', 'mcp.json'), dirCheck: path.join(home, '.cursor') },
];

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

function readIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function makeBackup(filePath, contents) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  let bak = path.join(dir, `${base}.bak-relay-${timestamp()}`);
  for (let i = 1; fs.existsSync(bak); i += 1) bak = path.join(dir, `${base}.bak-relay-${timestamp()}-${i}`);
  fs.writeFileSync(bak, contents, { encoding: 'utf8', mode: fs.statSync(filePath).mode & 0o777 });
  // Keep the newest BACKUP_KEEP timestamped backups. The legacy "<file>.bak-relay" is left alone.
  const pattern = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.bak-relay-\\d{14}(?:-\\d+)?$`);
  const backups = fs
    .readdirSync(dir)
    .filter((name) => pattern.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })); // newest first
  for (const old of backups.slice(BACKUP_KEEP)) {
    try {
      fs.unlinkSync(path.join(dir, old));
    } catch {
      // a backup we cannot prune is not worth failing over
    }
  }
  return bak;
}

function writeAtomic(filePath, contents) {
  const rename = (from, to) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return fs.renameSync(from, to);
      } catch (err) {
        if (attempt === 5) throw err;
        const until = Date.now() + 60 * attempt;
        while (Date.now() < until) {
          // brief spin: another app may hold the file open for a moment
        }
      }
    }
  };
  replaceFile(filePath, contents, { rename });
}

/**
 * Read the file, let `transform(raw)` decide the new content, and write it atomically.
 * The file is re-read right before writing; if it changed in between, the transform is redone.
 * transform returns { content: string|null, status, detail }. content === null means "do not write".
 */
function updateFile(filePath, transform) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const raw = readIfExists(filePath);
    const result = transform(raw);
    if (result.content === null || result.content === raw) {
      return { status: result.status, detail: result.detail };
    }
    const again = readIfExists(filePath);
    if (again !== raw) continue; // someone else wrote the file meanwhile; start over
    let backup = null;
    if (raw !== null) backup = makeBackup(filePath, raw);
    else fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeAtomic(filePath, result.content);
    return { status: result.status, detail: result.detail, backup };
  }
  return { status: 'skipped', detail: 'The file kept changing while Relay tried to update it; try again later.' };
}

function isDetected(target) {
  return fs.existsSync(target.path) || fs.existsSync(target.dirCheck);
}

// ---------------------------------------------------------------------------
// JSON configs ({ "mcpServers": { ... } })
// ---------------------------------------------------------------------------

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function detectIndent(raw) {
  const m = String(raw || '').match(/^[{\[][^\n]*\r?\n([ \t]+)\S/);
  return m ? m[1] : 2;
}

function jsonTransform(mode) {
  return (raw) => {
    let data = {};
    if (raw !== null && raw.trim()) {
      try {
        data = JSON.parse(raw.replace(/^\uFEFF/, ''));
      } catch (err) {
        return {
          content: null,
          status: 'skipped',
          detail: `Existing file is not plain JSON (comments or trailing commas?), left untouched: ${err.message}`,
        };
      }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { content: null, status: 'skipped', detail: 'Existing JSON root is not an object, left untouched.' };
    }
    const servers = data.mcpServers;
    const hasServers = servers && typeof servers === 'object' && !Array.isArray(servers);
    const existing = hasServers && Object.prototype.hasOwnProperty.call(servers, SERVER_NAME) ? servers[SERVER_NAME] : undefined;

    if (mode === 'unregister') {
      if (existing === undefined) return { content: null, status: 'not-registered', detail: '' };
      delete servers[SERVER_NAME];
    } else {
      if (mode === 'refresh' && existing === undefined) return { content: null, status: 'not-registered', detail: '' };
      if (existing !== undefined && deepEqual(existing, serverEntry)) {
        return { content: null, status: 'unchanged', detail: '' };
      }
      if (servers !== undefined && !hasServers) {
        return { content: null, status: 'skipped', detail: '"mcpServers" is not an object, left untouched.' };
      }
      if (!hasServers) data.mcpServers = {};
      data.mcpServers[SERVER_NAME] = serverEntry;
    }

    let out = `${JSON.stringify(data, null, detectIndent(raw))}\n`;
    if (raw && raw.includes('\r\n')) out = out.replace(/\n/g, '\r\n');
    if (raw && raw.startsWith('\uFEFF')) out = `\uFEFF${out}`;
    let status = 'removed';
    if (mode !== 'unregister') status = existing === undefined ? 'registered' : 'updated';
    return { content: out, status, detail: '' };
  };
}

// ---------------------------------------------------------------------------
// Codex config.toml
// ---------------------------------------------------------------------------

const HEADER_RE = /^\s*\[\[?\s*([A-Za-z0-9_\-."' ]+?)\s*\]\]?\s*(?:#.*)?$/;

function normalizeTableName(name) {
  return name
    .split('.')
    .map((part) => part.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1'))
    .join('.');
}

function isRelayTable(name) {
  const n = normalizeTableName(name);
  return n === `mcp_servers.${SERVER_NAME}` || n.startsWith(`mcp_servers.${SERVER_NAME}.`);
}

/** Split TOML into segments: a preamble and one segment per table header. Lines keep their EOL. */
function splitTomlSegments(content) {
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) || [];
  const segments = [{ name: null, lines: [] }];
  let inMultiline = null;
  for (const line of lines) {
    const bare = line.replace(/\r?\n$/, '');
    if (!inMultiline) {
      const header = bare.match(HEADER_RE);
      if (header) {
        segments.push({ name: header[1], lines: [line] });
        continue;
      }
    }
    segments[segments.length - 1].lines.push(line);
    for (const quote of ['"""', "'''"]) {
      const count = bare.split(quote).length - 1;
      if (count % 2 === 1) {
        if (inMultiline === quote) inMultiline = null;
        else if (!inMultiline) inMultiline = quote;
      }
    }
  }
  return segments;
}

function isMarkerLine(line) {
  const t = line.trim();
  return t === MARKER_START || t === MARKER_END;
}

/** Remove every relay-hub table (and its sub-tables) plus Relay's marker comments. */
function removeRelayTables(content) {
  const segments = splitTomlSegments(content);
  let removed = false;
  const out = [];
  for (const seg of segments) {
    if (seg.name !== null && isRelayTable(seg.name)) {
      removed = true;
      // Comments right above the next table belong to that table, not to relay-hub: keep them.
      let lastContent = 0;
      for (let i = 1; i < seg.lines.length; i += 1) {
        const t = seg.lines[i].trim();
        if (t && !t.startsWith('#')) lastContent = i;
      }
      let tail = seg.lines.slice(lastContent + 1).filter((l) => !isMarkerLine(l));
      while (tail.length && !tail[0].trim()) tail.shift();
      out.push(...tail);
      continue;
    }
    for (const line of seg.lines) {
      if (isMarkerLine(line)) {
        removed = true;
        continue;
      }
      out.push(line);
    }
  }
  return { content: out.join(''), removed };
}

function hasRelayTable(content) {
  return splitTomlSegments(content).some((seg) => seg.name !== null && isRelayTable(seg.name));
}

function tomlString(value) {
  // JSON string escaping is valid TOML basic-string escaping.
  return JSON.stringify(String(value));
}

function codexBlock(eol) {
  return [
    MARKER_START,
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlString(nodePath)}`,
    `args = [${tomlString(mcpScript)}]`,
    '',
    `[mcp_servers.${SERVER_NAME}.env]`,
    `RELAY_DATA_DIR = ${tomlString(dataDir)}`,
    MARKER_END,
  ].join(eol);
}

function tomlTransform(mode) {
  return (raw) => {
    const content = raw === null ? '' : raw;
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const present = hasRelayTable(content);
    if ((mode === 'unregister' || mode === 'refresh') && !present) {
      return { content: null, status: 'not-registered', detail: '' };
    }
    const stripped = removeRelayTables(content);
    let base = stripped.content;
    if (mode === 'unregister') {
      if (stripped.removed) base = base.replace(/(?:\r?\n)+$/, '') + (base.trim() ? eol : '');
      return { content: base, status: 'removed', detail: '' };
    }
    base = base.replace(/\s+$/, '');
    const next = base ? `${base}${eol}${eol}${codexBlock(eol)}${eol}` : `${codexBlock(eol)}${eol}`;
    if (next === content) return { content: null, status: 'unchanged', detail: '' };
    return { content: next, status: present ? 'updated' : 'registered', detail: '' };
  };
}

// ---------------------------------------------------------------------------

function processTarget(target, mode) {
  const base = { id: target.id, label: target.label, platform: target.label, path: target.path };
  try {
    if (mode === 'register' && !isDetected(target)) {
      return { ...base, status: 'not-detected', detail: 'App not found on this computer; nothing was created.' };
    }
    if (mode !== 'register' && !fs.existsSync(target.path)) {
      return { ...base, status: 'not-registered', detail: '' };
    }
    const transform = target.type === 'toml' ? tomlTransform(mode) : jsonTransform(mode);
    const result = updateFile(target.path, transform);
    const out = { ...base, status: result.status, detail: result.detail || '' };
    if (result.backup) out.backup = result.backup;
    return out;
  } catch (err) {
    return { ...base, status: 'failed', detail: err && err.message ? err.message : String(err) };
  }
}

const { mode, apps } = parseArgs(process.argv.slice(2));
const selected = apps ? TARGETS.filter((t) => apps.has(t.id)) : TARGETS;
const results = selected.map((target) => processTarget(target, mode));

process.stdout.write(
  `${JSON.stringify({ mode, nodePath, mcpScript, dataDir, results }, null, 2)}\n`
);
