import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const home = os.homedir();
const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

const nodePath = process.execPath;
const installedMcpScript = path.join(localAppData, 'RelayHub', 'app', 'src', 'mcp-server.mjs');
const repoMcpScript = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'src', 'mcp-server.mjs');
const mcpScript = fs.existsSync(installedMcpScript) ? installedMcpScript : repoMcpScript;
const dataDir = path.join(localAppData, 'RelayHub', 'data');

fs.mkdirSync(dataDir, { recursive: true });

const serverEntry = {
  command: nodePath,
  args: [mcpScript],
  env: {
    RELAY_DATA_DIR: dataDir,
  },
};

function backupIfExists(filePath) {
  if (fs.existsSync(filePath)) {
    const bak = `${filePath}.bak-relay`;
    if (!fs.existsSync(bak)) {
      fs.copyFileSync(filePath, bak);
    }
  }
}

function mergeJsonMcpConfig(label, filePath) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let data = {};
    if (fs.existsSync(filePath)) {
      backupIfExists(filePath);
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (raw) {
        data = JSON.parse(raw);
      }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Existing JSON root is not an object');
    }
    if (!data.mcpServers || typeof data.mcpServers !== 'object') {
      data.mcpServers = {};
    }
    data.mcpServers['relay-hub'] = serverEntry;
    fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    return { platform: label, status: 'registered', path: filePath };
  } catch (err) {
    return { platform: label, status: 'failed', path: filePath, error: err.message };
  }
}

function mergeCodexToml(filePath) {
  const esc = (p) => p.replace(/\\/g, '\\\\');
  const block = [
    '# >>> relay-hub MCP >>>',
    '[mcp_servers.relay-hub]',
    `command = "${esc(nodePath)}"`,
    `args = ["${esc(mcpScript)}"]`,
    '',
    '[mcp_servers.relay-hub.env]',
    `RELAY_DATA_DIR = "${esc(dataDir)}"`,
    '# <<< relay-hub MCP <<<',
  ].join('\n');

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let content = '';
    if (fs.existsSync(filePath)) {
      backupIfExists(filePath);
      content = fs.readFileSync(filePath, 'utf8');
    }

    // Remove previously managed relay-hub block if present
    const markerRegex = /# >>> relay-hub MCP >>>[\s\S]*?# <<< relay-hub MCP <<</g;
    if (markerRegex.test(content)) {
      content = content.replace(markerRegex, block);
    } else if (/^\[mcp_servers\.relay-hub\]/m.test(content)) {
      // Remove any manual relay-hub sections safely
      content = content
        .replace(/^\[mcp_servers\.relay-hub\.env\][\s\S]*?(?=^\[|\Z)/gm, '')
        .replace(/^\[mcp_servers\.relay-hub\][\s\S]*?(?=^\[|\Z)/gm, '')
        .trimEnd();
      content = `${content}\n\n${block}\n`;
    } else {
      content = content.trimEnd() ? `${content.trimEnd()}\n\n${block}\n` : `${block}\n`;
    }

    fs.writeFileSync(filePath, content, 'utf8');
    return { platform: 'Codex (CLI & Desktop)', status: 'registered', path: filePath };
  } catch (err) {
    return { platform: 'Codex (CLI & Desktop)', status: 'failed', path: filePath, error: err.message };
  }
}

function registerClaudeCode() {
  const claudeJson = path.join(home, '.claude.json');
  try {
    // Try official Claude Code CLI user-scope registration first
    try {
      execFileSync('cmd.exe', ['/d', '/s', '/c', 'claude', 'mcp', 'remove', '-s', 'user', 'relay-hub'], {
        stdio: 'ignore',
        timeout: 8000,
      });
    } catch {
      // ignore if not previously registered
    }
    execFileSync(
      'cmd.exe',
      [
        '/d',
        '/s',
        '/c',
        'claude',
        'mcp',
        'add',
        '-s',
        'user',
        '-e',
        `RELAY_DATA_DIR=${dataDir}`,
        'relay-hub',
        '--',
        nodePath,
        mcpScript,
      ],
      { stdio: 'pipe', encoding: 'utf8', timeout: 12000 }
    );
    return { platform: 'Claude Code CLI', status: 'registered', path: claudeJson, method: 'claude mcp add -s user' };
  } catch {
    // Fallback: direct safe JSON merge into ~/.claude.json
    return mergeJsonMcpConfig('Claude Code CLI', claudeJson);
  }
}

const results = [
  registerClaudeCode(),
  mergeJsonMcpConfig('Claude Desktop', path.join(appData, 'Claude', 'claude_desktop_config.json')),
  mergeCodexToml(path.join(home, '.codex', 'config.toml')),
  mergeJsonMcpConfig('Antigravity', path.join(home, '.gemini', 'config', 'mcp_config.json')),
  mergeJsonMcpConfig('Gemini CLI', path.join(home, '.gemini', 'settings.json')),
  mergeJsonMcpConfig('Cursor', path.join(home, '.cursor', 'mcp.json')),
];

console.log(
  JSON.stringify(
    {
      nodePath,
      mcpScript,
      dataDir,
      results,
    },
    null,
    2
  )
);
