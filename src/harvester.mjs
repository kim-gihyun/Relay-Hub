import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { openDb } from './db.mjs';
import { scrubSecrets } from './scrubber.mjs';

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function readTailLines(filePath, maxBytes = 64000) {
  try {
    const st = fs.statSync(filePath);
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text' && part.text) return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function scanClaudeCodeSessions(store) {
  const base = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(base)) return 0;
  let count = 0;

  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return 0;
  }

  for (const dir of projectDirs.slice(0, 30)) {
    const dirPath = path.join(base, dir.name);
    let files = [];
    try {
      files = fs
        .readdirSync(dirPath)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => {
          const full = path.join(dirPath, f);
          const st = safeStat(full);
          return st ? { name: f, full, mtimeMs: st.mtimeMs } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 5);
    } catch {
      continue;
    }

    for (const file of files) {
      const lines = readTailLines(file.full, 48000);
      let firstUser = '';
      let lastText = '';
      let turns = 0;
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          const role = rec.type || rec.message?.role;
          const text = extractTextContent(rec.message?.content ?? rec.content);
          if (text && (role === 'user' || role === 'assistant')) {
            turns += 1;
            if (!firstUser && role === 'user') firstUser = text;
            lastText = text;
          }
        } catch {
          // ignore partial line
        }
      }
      if (!turns) continue;
      const title = (firstUser || `Claude session ${file.name.replace('.jsonl', '')}`)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
      const snippet = scrubSecrets(lastText.replace(/\s+/g, ' ').trim().slice(0, 220)).text;
      store.upsertExternalSession({
        sourcePlatform: 'claude-code',
        externalId: `${dir.name}/${file.name}`,
        title,
        workspacePath: dir.name,
        snippet,
        rawPath: file.full,
        turnCount: turns,
        lastActivityAt: new Date(file.mtimeMs).toISOString(),
      });
      count += 1;
    }
  }
  return count;
}

function scanCodexSessions(store) {
  const base = path.join(os.homedir(), '.codex', 'sessions');
  if (!fs.existsSync(base)) return 0;
  let count = 0;

  const found = [];
  function walk(dir, depth) {
    if (depth > 4 || found.length > 30) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.endsWith('.jsonl')) {
        const st = safeStat(full);
        if (st) found.push({ name: entry.name, full, mtimeMs: st.mtimeMs });
      }
    }
  }
  walk(base, 0);

  for (const file of found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 15)) {
    const lines = readTailLines(file.full, 48000);
    let title = '';
    let snippet = '';
    let turns = 0;
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        const text = extractTextContent(rec.payload?.content ?? rec.content ?? rec.text);
        if (text) {
          turns += 1;
          if (!title) title = text.replace(/\s+/g, ' ').trim().slice(0, 80);
          snippet = text;
        }
      } catch {
        // skip
      }
    }
    if (!turns) continue;
    store.upsertExternalSession({
      sourcePlatform: 'codex',
      externalId: file.name,
      title: title || `Codex ${file.name}`,
      snippet: scrubSecrets(snippet.replace(/\s+/g, ' ').trim().slice(0, 220)).text,
      rawPath: file.full,
      turnCount: turns,
      lastActivityAt: new Date(file.mtimeMs).toISOString(),
    });
    count += 1;
  }
  return count;
}

function scanAntigravitySessions(store) {
  const base = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(base)) return 0;
  let count = 0;

  let convDirs = [];
  try {
    convDirs = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const transcript = path.join(base, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        const st = safeStat(transcript);
        return st ? { id: d.name, full: transcript, mtimeMs: st.mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 15);
  } catch {
    return 0;
  }

  for (const conv of convDirs) {
    const lines = readTailLines(conv.full, 48000);
    let firstUser = '';
    let lastText = '';
    let turns = 0;
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        const raw =
          rec.user_request ||
          rec.text ||
          rec.content ||
          (typeof rec.message === 'string' ? rec.message : extractTextContent(rec.message?.content));
        if (raw && typeof raw === 'string') {
          turns += 1;
          if (!firstUser) firstUser = raw;
          lastText = raw;
        }
      } catch {
        // ignore
      }
    }
    store.upsertExternalSession({
      sourcePlatform: 'antigravity',
      externalId: conv.id,
      title: (firstUser || `Antigravity ${conv.id.slice(0, 8)}`).replace(/\s+/g, ' ').trim().slice(0, 80),
      snippet: scrubSecrets((lastText || 'Antigravity conversation transcript').replace(/\s+/g, ' ').trim().slice(0, 220)).text,
      rawPath: conv.full,
      turnCount: Math.max(turns, 1),
      lastActivityAt: new Date(conv.mtimeMs).toISOString(),
    });
    count += 1;
  }
  return count;
}

function scanGeminiCliSessions(store) {
  const base = path.join(os.homedir(), '.gemini', 'tmp');
  if (!fs.existsSync(base)) return 0;
  let count = 0;

  const found = [];
  function walk(dir, depth) {
    if (depth > 4 || found.length > 25) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.startsWith('session-') && entry.name.endsWith('.json')) {
        const st = safeStat(full);
        if (st) found.push({ name: entry.name, full, mtimeMs: st.mtimeMs });
      }
    }
  }
  walk(base, 0);

  for (const file of found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 12)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file.full, 'utf8'));
      const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
      if (!msgs.length) continue;
      const firstUser = msgs.find((m) => m.type === 'user' || m.role === 'user');
      const lastMsg = msgs[msgs.length - 1];
      const title = extractTextContent(firstUser?.content || firstUser?.text || file.name)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
      const snippet = scrubSecrets(
        extractTextContent(lastMsg?.content || lastMsg?.text || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 220)
      ).text;
      store.upsertExternalSession({
        sourcePlatform: 'gemini-cli',
        externalId: parsed.sessionId || file.name,
        title: title || `Gemini CLI ${file.name}`,
        snippet,
        rawPath: file.full,
        turnCount: msgs.length,
        lastActivityAt: new Date(file.mtimeMs).toISOString(),
      });
      count += 1;
    } catch {
      // skip unreadable session
    }
  }
  return count;
}

export function harvestExternalSessions(store) {
  const claudeCount = scanClaudeCodeSessions(store);
  const codexCount = scanCodexSessions(store);
  const antigravityCount = scanAntigravitySessions(store);
  const geminiCliCount = scanGeminiCliSessions(store);
  return {
    claudeCode: claudeCount,
    codex: codexCount,
    antigravity: antigravityCount,
    geminiCli: geminiCliCount,
    total: claudeCount + codexCount + antigravityCount + geminiCliCount,
    sessions: store.listExternalSessions(40),
  };
}

export function extractExternalSessionContext(session, maxTurns = 8) {
  if (!session?.raw_path || !fs.existsSync(session.raw_path)) {
    return `External ${session.source_platform} session "${session.title}": ${session.snippet}`;
  }
  const lines = readTailLines(session.raw_path, 48000);
  const extracted = [];
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      const role = rec.type || rec.role || rec.message?.role || 'entry';
      const text =
        extractTextContent(rec.message?.content ?? rec.payload?.content ?? rec.content) ||
        rec.user_request ||
        rec.text ||
        '';
      if (text && text.trim()) {
        extracted.push(`[${role}]: ${text.replace(/\s+/g, ' ').trim().slice(0, 500)}`);
      }
    } catch {
      // ignore
    }
  }
  const slice = extracted.slice(-maxTurns);
  const body = slice.length
    ? slice.join('\n')
    : session.snippet || '(No readable text entries found.)';
  return scrubSecrets(
    `Imported context from ${session.source_platform} ("${session.title}"):\n\n${body}`
  ).text;
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const store = openDb();
  const res = harvestExternalSessions(store);
  console.log(JSON.stringify({ claudeCode: res.claudeCode, codex: res.codex, antigravity: res.antigravity, total: res.total }, null, 2));
  store.close();
}
