// Tests for scripts/register-mcp.mjs. Every run spawns the script in its own throwaway
// profile (USERPROFILE/HOME/APPDATA/LOCALAPPDATA/RELAY_DATA_DIR), with npm's global bin
// removed from PATH, so the real user's app configs are never read or written.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'register-mcp.mjs');
const sandboxes = [];

function makeSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-mcp-test-'));
  const home = path.join(dir, 'home');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  const dataDir = path.join(dir, 'data');
  const desktopRoot = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : appData;
  for (const d of [home, appData, localAppData, desktopRoot, dataDir]) fs.mkdirSync(d, { recursive: true });
  sandboxes.push(dir);
  const p = {
    home,
    appData,
    localAppData,
    dataDir,
    claudeJson: path.join(home, '.claude.json'),
    claudeDesktop: path.join(desktopRoot, 'Claude', 'claude_desktop_config.json'),
    codex: path.join(home, '.codex', 'config.toml'),
    cursor: path.join(home, '.cursor', 'mcp.json'),
    gemini: path.join(home, '.gemini', 'settings.json'),
    antigravity: path.join(home, '.gemini', 'config', 'mcp_config.json'),
  };
  p.run = (...args) => runScript(p, args);
  return p;
}

function runScript(sb, args) {
  const cleanPath = String(process.env.PATH || process.env.Path || '')
    .split(path.delimiter)
    .filter((e) => e && !/[\\/]npm[\\/]?$/i.test(e.trim()) && !/[\\/]\.local[\\/]bin[\\/]?$/i.test(e.trim()))
    .join(path.delimiter);
  const env = { ...process.env };
  delete env.Path;
  Object.assign(env, {
    PATH: cleanPath,
    USERPROFILE: sb.home,
    HOME: sb.home,
    APPDATA: sb.appData,
    LOCALAPPDATA: sb.localAppData,
    RELAY_DATA_DIR: sb.dataDir,
  });
  const res = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, `script exited ${res.status}: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout); // stdout must be exactly one JSON object
  return parsed;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function statusOf(out, id) {
  const r = out.results.find((x) => x.id === id);
  return r && r.status;
}

function countRelayTables(toml) {
  return (toml.match(/^\[mcp_servers\.relay-hub\]\s*$/gm) || []).length;
}

test.after(() => {
  for (const dir of sandboxes) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

test('registers into a detected app and creates nothing for undetected apps', () => {
  const sb = makeSandbox();
  fs.mkdirSync(path.join(sb.home, '.cursor'), { recursive: true });
  const out = sb.run();
  assert.equal(out.mode, 'register');
  assert.equal(statusOf(out, 'cursor'), 'registered');
  const cfg = JSON.parse(fs.readFileSync(sb.cursor, 'utf8'));
  assert.equal(cfg.mcpServers['relay-hub'].command, process.execPath);
  assert.equal(cfg.mcpServers['relay-hub'].env.RELAY_DATA_DIR, sb.dataDir);

  for (const id of ['claude-code', 'claude-desktop', 'codex', 'antigravity', 'gemini-cli']) {
    assert.equal(statusOf(out, id), 'not-detected', id);
  }
  assert.equal(fs.existsSync(sb.claudeJson), false);
  assert.equal(fs.existsSync(path.join(sb.home, '.claude')), false);
  assert.equal(fs.existsSync(path.dirname(sb.claudeDesktop)), false);
  assert.equal(fs.existsSync(path.join(sb.home, '.codex')), false);
  assert.equal(fs.existsSync(path.join(sb.home, '.gemini')), false);
});

test('register twice is idempotent (no change, no extra backup)', () => {
  const sb = makeSandbox();
  write(sb.claudeDesktop, JSON.stringify({ mcpServers: { other: { command: 'x' } } }, null, 2) + '\n');
  write(sb.codex, 'model = "o3"\n');
  const first = sb.run();
  assert.equal(statusOf(first, 'claude-desktop'), 'registered');
  assert.equal(statusOf(first, 'codex'), 'registered');
  const desktopAfter = fs.readFileSync(sb.claudeDesktop, 'utf8');
  const codexAfter = fs.readFileSync(sb.codex, 'utf8');
  const backupsAfterFirst = fs.readdirSync(path.dirname(sb.codex)).filter((n) => n.includes('.bak-relay-'));
  assert.equal(backupsAfterFirst.length, 1);

  const second = sb.run();
  assert.equal(statusOf(second, 'claude-desktop'), 'unchanged');
  assert.equal(statusOf(second, 'codex'), 'unchanged');
  assert.equal(fs.readFileSync(sb.claudeDesktop, 'utf8'), desktopAfter);
  assert.equal(fs.readFileSync(sb.codex, 'utf8'), codexAfter);
  assert.equal(countRelayTables(codexAfter), 1);
  const backupsAfterSecond = fs.readdirSync(path.dirname(sb.codex)).filter((n) => n.includes('.bak-relay-'));
  assert.equal(backupsAfterSecond.length, 1);
});

test('unregister removes only relay-hub and leaves other JSON entries intact', () => {
  const sb = makeSandbox();
  const original = { theme: 'dark', mcpServers: { other: { command: 'node', args: ['a.mjs'] }, zeta: { url: 'http://x' } } };
  write(sb.cursor, JSON.stringify(original, null, 2) + '\n');
  sb.run();
  assert.ok(JSON.parse(fs.readFileSync(sb.cursor, 'utf8')).mcpServers['relay-hub']);
  const out = sb.run('--unregister');
  assert.equal(out.mode, 'unregister');
  assert.equal(statusOf(out, 'cursor'), 'removed');
  assert.equal(fs.readFileSync(sb.cursor, 'utf8'), JSON.stringify(original, null, 2) + '\n');
  assert.equal(statusOf(out, 'claude-desktop'), 'not-registered');
  assert.equal(fs.existsSync(path.dirname(sb.claudeDesktop)), false);
});

test('unregister leaves other TOML tables byte-for-byte intact (relay-hub in the middle, CRLF)', () => {
  const sb = makeSandbox();
  const before = ['model = "o3"', '', '[mcp_servers.alpha]', 'command = "a"', '', ''].join('\r\n');
  const after = ['# my zeta server', '[mcp_servers.zeta]', 'command = "z"', 'args = ["Z", "ZZ"]', ''].join('\r\n');
  const relay = ['[mcp_servers.relay-hub]', 'command = "old"', '', '[mcp_servers.relay-hub.env]', 'RELAY_DATA_DIR = "Z:\\\\old"', '', ''].join('\r\n');
  write(sb.codex, before + relay + after);
  const out = sb.run('--unregister');
  assert.equal(statusOf(out, 'codex'), 'removed');
  assert.equal(fs.readFileSync(sb.codex, 'utf8'), before + after);
});

test('a hand-written relay-hub table that is the last table is replaced, not duplicated', () => {
  const sb = makeSandbox();
  const head = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "Zed"\n\n';
  write(sb.codex, head + '[mcp_servers.relay-hub]\ncommand = "old-node"\nargs = ["Z:/old.mjs"]\n\n[mcp_servers.relay-hub.env]\nRELAY_DATA_DIR = "Z:/old"\n');
  const out = sb.run();
  assert.equal(statusOf(out, 'codex'), 'updated');
  const toml = fs.readFileSync(sb.codex, 'utf8');
  assert.equal(countRelayTables(toml), 1);
  assert.equal((toml.match(/^\[mcp_servers\.relay-hub\.env\]/gm) || []).length, 1);
  assert.ok(!toml.includes('old-node'));
  assert.ok(toml.startsWith(head), 'content before the relay-hub table is unchanged');
  assert.ok(toml.includes(JSON.stringify(process.execPath)));

  const un = sb.run('--unregister');
  assert.equal(statusOf(un, 'codex'), 'removed');
  assert.equal(fs.readFileSync(sb.codex, 'utf8'), 'model = "o3"\n\n[mcp_servers.other]\ncommand = "Zed"\n');
});

test('a relay-hub table followed by another table does not eat the following table', () => {
  const sb = makeSandbox();
  const tail = '[profiles.work]\nmodel = "gpt-5"\n';
  write(sb.codex, '[mcp_servers.relay-hub]\ncommand = "old"\n\n' + tail);
  const out = sb.run();
  assert.equal(statusOf(out, 'codex'), 'updated');
  const toml = fs.readFileSync(sb.codex, 'utf8');
  assert.ok(toml.startsWith(tail));
  assert.equal(countRelayTables(toml), 1);
  sb.run('--unregister');
  assert.equal(fs.readFileSync(sb.codex, 'utf8'), tail);
});

test('unparseable JSON is left untouched and reported as skipped', () => {
  const sb = makeSandbox();
  const jsonc = '{\n  // my comment\n  "mcpServers": { "x": { "command": "y" }, },\n}\n';
  write(sb.gemini, jsonc);
  for (const args of [[], ['--refresh'], ['--unregister']]) {
    const out = sb.run(...args);
    if (args.length === 0) assert.equal(statusOf(out, 'gemini-cli'), 'skipped');
    assert.equal(fs.readFileSync(sb.gemini, 'utf8'), jsonc);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(sb.gemini)).filter((n) => n.includes('.bak-relay')), []);
});

test('--refresh only rewrites existing entries and adds nothing new', () => {
  const sb = makeSandbox();
  write(sb.cursor, JSON.stringify({ mcpServers: { 'relay-hub': { command: 'old-node', args: ['old.mjs'] } } }, null, 2) + '\n');
  const desktopRaw = JSON.stringify({ mcpServers: { other: { command: 'x' } } }, null, 2) + '\n';
  write(sb.claudeDesktop, desktopRaw);
  write(sb.codex, 'model = "o3"\n');
  fs.mkdirSync(path.join(sb.home, '.claude'), { recursive: true });

  const out = sb.run('--refresh');
  assert.equal(out.mode, 'refresh');
  assert.equal(statusOf(out, 'cursor'), 'updated');
  assert.equal(JSON.parse(fs.readFileSync(sb.cursor, 'utf8')).mcpServers['relay-hub'].command, process.execPath);
  assert.equal(statusOf(out, 'claude-desktop'), 'not-registered');
  assert.equal(fs.readFileSync(sb.claudeDesktop, 'utf8'), desktopRaw);
  assert.equal(statusOf(out, 'codex'), 'not-registered');
  assert.equal(fs.readFileSync(sb.codex, 'utf8'), 'model = "o3"\n');
  assert.equal(fs.existsSync(sb.claudeJson), false);
});

test('--apps filter limits the run and keeps at most 3 timestamped backups', () => {
  const sb = makeSandbox();
  fs.mkdirSync(path.join(sb.home, '.cursor'), { recursive: true });
  fs.mkdirSync(path.join(sb.home, '.codex'), { recursive: true });
  const out = sb.run('--apps=cursor,not-a-real-app');
  assert.deepEqual(out.results.map((r) => r.id), ['cursor']);
  assert.equal(fs.existsSync(sb.codex), false);

  const dir = path.dirname(sb.cursor);
  for (let i = 0; i < 5; i += 1) write(path.join(dir, `mcp.json.bak-relay-2020010100000${i}`), 'old');
  write(path.join(dir, 'mcp.json.bak-relay'), 'legacy');
  sb.run('--unregister', '--apps=cursor');
  const backups = fs.readdirSync(dir).filter((n) => /^mcp\.json\.bak-relay-\d{14}/.test(n));
  assert.equal(backups.length, 3);
  assert.ok(!backups.includes('mcp.json.bak-relay-20200101000000'));
  assert.ok(fs.existsSync(path.join(dir, 'mcp.json.bak-relay')), 'legacy backup is left alone');
});
