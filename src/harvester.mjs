import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.mjs';
import { scrubSecrets } from './scrubber.mjs';
import { DATA_DIR } from './config.mjs';
import { appPaths, isMainModule, isWin } from './platform.mjs';
import { fitToBudget } from './text-budget.mjs';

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

function openReadOnlySqlite(dbPath) {
  if (!fs.existsSync(dbPath)) return null;
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text' && part.text) return part.text;
        if (part?.type === 'input_text' && part.text) return part.text;
        if (part?.type === 'output_text' && part.text) return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function loadClaudeHistoryTitles() {
  const map = new Map();
  const histPath = path.join(os.homedir(), '.claude', 'history.jsonl');
  if (!fs.existsSync(histPath)) return map;
  for (const line of readTailLines(histPath, 256000)) {
    try {
      const rec = JSON.parse(line);
      if (rec.sessionId && rec.display && !map.has(rec.sessionId)) {
        map.set(rec.sessionId, String(rec.display).replace(/\s+/g, ' ').trim().slice(0, 100));
      }
    } catch {
      // ignore
    }
  }
  return map;
}

function scanClaudeCodeSessions(store) {
  const base = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(base)) return 0;
  let count = 0;
  const historyTitles = loadClaudeHistoryTitles();

  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return 0;
  }

  for (const dir of projectDirs.slice(0, 40)) {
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
        .slice(0, 10);
    } catch {
      continue;
    }

    for (const file of files) {
      if (store.unchanged(file)) {
        count += 1;
        continue;
      }
      const lines = readTailLines(file.full, 56000);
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
            const isNoisy = /^\s*(?:<task-notification>|<system-reminder>|\[Request interrupted|\[Image:)/i.test(text);
            if (!firstUser && role === 'user' && !isNoisy) firstUser = text;
            lastText = text;
          }
        } catch {
          // ignore partial line
        }
      }
      if (!turns) continue;
      const sessionId = file.name.replace(/\.jsonl$/i, '');
      const title = (historyTitles.get(sessionId) || firstUser || `Claude session ${sessionId.slice(0, 8)}`)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 96);
      const snippet = scrubSecrets(lastText.replace(/\s+/g, ' ').trim().slice(0, 260)).text;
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

function loadCodexMemorySummaries() {
  const summaries = new Map();
  const home = os.homedir();
  for (const name of ['memories_v2_1.sqlite', 'memories_1.sqlite']) {
    const db = openReadOnlySqlite(path.join(home, '.codex', name));
    if (!db) continue;
    try {
      const rows = db
        .prepare(`SELECT thread_id, rollout_summary, raw_memory, rollout_slug FROM stage1_outputs`)
        .all();
      for (const r of rows) {
        if (r.thread_id && !summaries.has(r.thread_id)) {
          summaries.set(r.thread_id, {
            summary: r.rollout_summary || '',
            rawMemory: r.raw_memory || '',
            slug: r.rollout_slug || '',
          });
        }
      }
    } catch {
      // ignore
    } finally {
      try {
        db.close();
      } catch {}
    }
  }
  return summaries;
}

function scanCodexSessions(store) {
  const home = os.homedir();
  const codexDir = path.join(home, '.codex');
  if (!fs.existsSync(codexDir)) return 0;

  let count = 0;
  const seen = new Set();
  const memorySummaries = loadCodexMemorySummaries();
  const indexNames = new Map();
  const idxPath = path.join(codexDir, 'session_index.jsonl');
  if (fs.existsSync(idxPath)) {
    for (const line of readTailLines(idxPath, 256000)) {
      try {
        const rec = JSON.parse(line);
        if (rec.id && (rec.thread_name || rec.title)) {
          indexNames.set(rec.id, String(rec.thread_name || rec.title).replace(/\s+/g, ' ').trim());
        }
      } catch {}
    }
  }

  // 1. Primary: Codex native SQLite state database (threads table)
  const stateDb = openReadOnlySqlite(path.join(codexDir, 'state_5.sqlite'));
  if (stateDb) {
    try {
      const rows = stateDb
        .prepare(
          `SELECT id, rollout_path, updated_at, cwd, title
           FROM threads
           ORDER BY updated_at DESC
           LIMIT 50`
        )
        .all();
      for (const row of rows) {
        if (!row.id) continue;
        seen.add(row.id);
        const mem = memorySummaries.get(row.id);
        const snippetSrc =
          mem?.summary || mem?.rawMemory || `Codex thread in ${row.cwd || 'workspace'}`;
        const updatedMs =
          row.updated_at > 1e12 ? row.updated_at : Number(row.updated_at || 0) * 1000;
        const cleanRowTitle = String(row.title || '')
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
        const bestTitle = indexNames.get(row.id) || cleanRowTitle || mem?.slug || `Codex ${row.id.slice(0, 8)}`;
        store.upsertExternalSession({
          sourcePlatform: 'codex',
          externalId: row.id,
          title: bestTitle.slice(0, 96),
          workspacePath: row.cwd || '',
          snippet: scrubSecrets(String(snippetSrc).replace(/\s+/g, ' ').trim().slice(0, 260)).text,
          rawPath: row.rollout_path || '',
          turnCount: 1,
          lastActivityAt: updatedMs ? new Date(updatedMs).toISOString() : new Date().toISOString(),
        });
        count += 1;
      }
    } catch {
      // ignore schema drift
    } finally {
      try {
        stateDb.close();
      } catch {}
    }
  }

  // 2. Fallback/supplement: session_index.jsonl
  if (fs.existsSync(idxPath)) {
    for (const line of readTailLines(idxPath, 128000).slice(-40)) {
      try {
        const rec = JSON.parse(line);
        if (!rec.id || seen.has(rec.id)) continue;
        seen.add(rec.id);
        const mem = memorySummaries.get(rec.id);
        store.upsertExternalSession({
          sourcePlatform: 'codex',
          externalId: rec.id,
          title: String(rec.thread_name || rec.title || `Codex ${rec.id.slice(0, 8)}`).slice(0, 96),
          snippet: scrubSecrets(
            String(mem?.summary || mem?.rawMemory || 'Codex session').replace(/\s+/g, ' ').trim().slice(0, 260)
          ).text,
          rawPath: '',
          turnCount: 1,
          lastActivityAt: rec.updated_at || new Date().toISOString(),
        });
        count += 1;
      } catch {
        // skip
      }
    }
  }

  // 3. Uncompressed .jsonl session files
  const sessionsDir = path.join(codexDir, 'sessions');
  if (fs.existsSync(sessionsDir)) {
    const found = [];
    function walk(dir, depth) {
      if (depth > 4 || found.length > 35) return;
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
    walk(sessionsDir, 0);

    for (const file of found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 15)) {
      const idMatch = file.name.match(/([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i);
      const extId = idMatch ? idMatch[1] : file.name;
      if (seen.has(extId)) continue;
      if (store.unchanged(file)) {
        count += 1;
        continue;
      }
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
            if (!title) title = text.replace(/\s+/g, ' ').trim().slice(0, 96);
            snippet = text;
          }
        } catch {
          // skip
        }
      }
      if (!turns) continue;
      store.upsertExternalSession({
        sourcePlatform: 'codex',
        externalId: extId,
        title: title || `Codex ${file.name}`,
        snippet: scrubSecrets(snippet.replace(/\s+/g, ' ').trim().slice(0, 260)).text,
        rawPath: file.full,
        turnCount: turns,
        lastActivityAt: new Date(file.mtimeMs).toISOString(),
      });
      count += 1;
    }
  }
  return count;
}

// The Antigravity app and its command line keep their chats in sibling folders.
const AGY_HOMES = ['antigravity', 'antigravity-cli'];

function agyBrainDir(conversationId) {
  const dirs = AGY_HOMES.map((home) => path.join(os.homedir(), '.gemini', home, 'brain', conversationId));
  return dirs.find((dir) => fs.existsSync(dir)) || dirs[0];
}

function scanAntigravitySessions(store) {
  return AGY_HOMES.reduce((n, home) => n + scanAntigravityHome(store, home), 0);
}

function scanAntigravityHome(store, home) {
  const agyBase = path.join(os.homedir(), '.gemini', home);
  const brainBase = path.join(agyBase, 'brain');
  if (!fs.existsSync(agyBase)) return 0;

  let count = 0;
  const seen = new Set();

  // 1. Primary: Antigravity native SQLite conversation_summaries.db (exact titles & previews!)
  const summaryDb = openReadOnlySqlite(path.join(agyBase, 'conversation_summaries.db'));
  if (summaryDb) {
    try {
      const rows = summaryDb
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time
           FROM conversation_summaries
           ORDER BY last_modified_time DESC
           LIMIT 50`
        )
        .all();
      for (const row of rows) {
        if (!row.conversation_id) continue;
        seen.add(row.conversation_id);
        const transcriptPath = path.join(
          brainBase,
          row.conversation_id,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        );
        const rawPath = fs.existsSync(transcriptPath)
          ? transcriptPath
          : path.join(brainBase, row.conversation_id);
        store.upsertExternalSession({
          sourcePlatform: 'antigravity',
          externalId: row.conversation_id,
          title: String(row.title || `Antigravity ${row.conversation_id.slice(0, 8)}`)
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 96),
          snippet: scrubSecrets(
            String(row.preview || 'Antigravity conversation').replace(/\s+/g, ' ').trim().slice(0, 260)
          ).text,
          rawPath,
          turnCount: Math.max(Number(row.step_count || 1), 1),
          lastActivityAt: row.last_modified_time
            ? new Date(row.last_modified_time).toISOString()
            : new Date().toISOString(),
        });
        count += 1;
      }
    } catch {
      // fallback to brain directory scan
    } finally {
      try {
        summaryDb.close();
      } catch {}
    }
  }

  // 2. Fallback / supplement: brain/<id>/.system_generated/logs/transcript.jsonl
  if (fs.existsSync(brainBase)) {
    let convDirs = [];
    try {
      convDirs = fs
        .readdirSync(brainBase, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !seen.has(d.name))
        .map((d) => {
          const transcript = path.join(brainBase, d.name, '.system_generated', 'logs', 'transcript.jsonl');
          const st = safeStat(transcript);
          return st ? { id: d.name, full: transcript, mtimeMs: st.mtimeMs } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 20);
    } catch {
      convDirs = [];
    }

    for (const conv of convDirs) {
      if (store.unchanged(conv)) {
        count += 1;
        continue;
      }
      const lines = readTailLines(conv.full, 48000);
      let firstUser = '';
      let lastText = '';
      let turns = 0;
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          const raw =
            rec.user_request ||
            (rec.type === 'USER_INPUT' || rec.type === 'PLANNER_RESPONSE' ? rec.content : '') ||
            rec.text ||
            (typeof rec.message === 'string' ? rec.message : extractTextContent(rec.message?.content));
          if (raw && typeof raw === 'string') {
            turns += 1;
            if (!firstUser && (rec.type === 'USER_INPUT' || rec.user_request)) firstUser = raw;
            lastText = raw;
          }
        } catch {
          // ignore
        }
      }
      store.upsertExternalSession({
        sourcePlatform: 'antigravity',
        externalId: conv.id,
        title: (firstUser || `Antigravity ${conv.id.slice(0, 8)}`).replace(/\s+/g, ' ').trim().slice(0, 96),
        snippet: scrubSecrets(
          (lastText || 'Antigravity conversation transcript').replace(/\s+/g, ' ').trim().slice(0, 260)
        ).text,
        rawPath: conv.full,
        turnCount: Math.max(turns, 1),
        lastActivityAt: new Date(conv.mtimeMs).toISOString(),
      });
      count += 1;
    }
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

  for (const file of found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 15)) {
    if (store.unchanged(file)) {
      count += 1;
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file.full, 'utf8'));
      const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
      if (!msgs.length) continue;
      const firstUser = msgs.find((m) => m.type === 'user' || m.role === 'user');
      const lastMsg = msgs[msgs.length - 1];
      const title = extractTextContent(firstUser?.content || firstUser?.text || file.name)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 96);
      const snippet = scrubSecrets(
        extractTextContent(lastMsg?.content || lastMsg?.text || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 260)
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

function scanClaudeCoworkSessions(store) {
  const base = path.join(appPaths().claudeDesktop, 'local-agent-mode-sessions');
  if (!fs.existsSync(base)) return 0;

  let count = 0;
  const metaFiles = [];
  function walk(dir, depth) {
    if (depth > 3 || metaFiles.length > 60) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('local_') && entry.name !== '.project-cache') {
        walk(full, depth + 1);
      } else if (entry.isFile() && /^local_.*\.json$/i.test(entry.name)) {
        const st = safeStat(full);
        if (st) metaFiles.push({ full, dir, name: entry.name, mtimeMs: st.mtimeMs });
      }
    }
  }
  walk(base, 0);

  for (const meta of metaFiles.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 35)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(meta.full, 'utf8'));
      const sessionId = parsed.sessionId || meta.name.replace(/\.json$/i, '');
      const sessionDir = path.join(meta.dir, sessionId);

      // Locate underlying Claude Cowork .jsonl transcript
      let rawPath = '';
      const projectsDir = path.join(sessionDir, '.claude', 'projects');
      if (fs.existsSync(projectsDir)) {
        try {
          for (const sub of fs.readdirSync(projectsDir)) {
            const subPath = path.join(projectsDir, sub);
            if (!safeStat(subPath)?.isDirectory()) continue;
            const jsonl = fs.readdirSync(subPath).find((f) => f.endsWith('.jsonl'));
            if (jsonl) {
              rawPath = path.join(subPath, jsonl);
              break;
            }
          }
        } catch {}
      }
      if (!rawPath && fs.existsSync(path.join(sessionDir, 'audit.jsonl'))) {
        rawPath = path.join(sessionDir, 'audit.jsonl');
      }

      const title = String(parsed.title || parsed.initialMessage || `Claude Cowork ${sessionId.slice(0, 12)}`)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 96);
      const snippet = scrubSecrets(
        String(parsed.initialMessage || parsed.title || 'Claude Cowork session')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 260)
      ).text;
      const lastAt = parsed.lastActivityAt
        ? new Date(parsed.lastActivityAt).toISOString()
        : new Date(meta.mtimeMs).toISOString();

      store.upsertExternalSession({
        sourcePlatform: 'claude-cowork',
        externalId: sessionId,
        title,
        workspacePath: parsed.cwd || '',
        snippet,
        rawPath,
        turnCount: 1,
        lastActivityAt: lastAt,
      });
      count += 1;
    } catch {
      // skip unreadable cowork metadata
    }
  }
  return count;
}

function scanWebBridgeSessions(store) {
  const webDir = path.join(DATA_DIR, 'web-sessions');
  if (!fs.existsSync(webDir)) return 0;
  let count = 0;
  try {
    const files = fs
      .readdirSync(webDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const full = path.join(webDir, f);
        const st = safeStat(full);
        return st ? { full, name: f, mtimeMs: st.mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 40);

    for (const file of files) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file.full, 'utf8'));
        const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
        if (!msgs.length) continue;
        const last = msgs[msgs.length - 1];
        store.upsertExternalSession({
          sourcePlatform: parsed.sourcePlatform || 'web',
          externalId: file.name.replace(/\.json$/i, ''),
          title: String(parsed.title || file.name).slice(0, 96),
          workspacePath: parsed.url || '',
          snippet: scrubSecrets(String(last.content || '').replace(/\s+/g, ' ').trim().slice(0, 260)).text,
          rawPath: file.full,
          turnCount: msgs.length,
          lastActivityAt: parsed.updatedAt || new Date(file.mtimeMs).toISOString(),
        });
        count += 1;
      } catch {}
    }
  } catch {}
  return count;
}

/**
 * Reads concise, secret-scrubbed digests of each agent's native persistent memory files
 * (Claude Code CLAUDE.md + project memories, Codex MEMORY.md + AGENTS.md, Gemini GEMINI.md).
 */
/**
 * Reads the agents' own memory / instruction files.
 *
 * With `workspacePath` given (even null) the result is scoped for a handoff: the global
 * instruction files plus memory that belongs to *that* project only - notes from unrelated
 * projects are never mixed into another project's context. Without it, everything is listed
 * (used by the explicit "agent memories" view).
 */
export function readNativeAgentMemories({ maxPerSource = 1400, workspacePath } = {}) {
  const home = os.homedir();
  const items = [];
  const scoped = workspacePath !== undefined;

  const addFile = (agent, label, filePath, scope = 'global') => {
    if (!fs.existsSync(filePath)) return;
    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw || raw.length < 8) return;
      const scrubbed = scrubSecrets(raw.slice(0, maxPerSource)).text;
      items.push({
        agent,
        label,
        scope,
        path: filePath,
        excerpt: scrubbed,
        truncated: raw.length > maxPerSource,
      });
    } catch {
      // ignore unreadable
    }
  };

  // Claude Code native memory & instructions
  addFile('claude', 'CLAUDE.md', path.join(home, '.claude', 'CLAUDE.md'));
  const claudeProjects = path.join(home, '.claude', 'projects');
  if (fs.existsSync(claudeProjects)) {
    try {
      // Claude Code names a project folder after its path with every non-alphanumeric as "-".
      const onDisk = (p) => (!isWin && fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(String(p)));
      const wantedSlug = workspacePath
        ? onDisk(workspacePath).replace(/[^a-zA-Z0-9]/g, '-').toLowerCase()
        : null;
      const projectDirs = fs
        .readdirSync(claudeProjects, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .filter((d) => (scoped ? Boolean(wantedSlug) && d.name.toLowerCase() === wantedSlug : true))
        .slice(0, scoped ? 1 : 12);
      for (const d of projectDirs) {
        const memDir = path.join(claudeProjects, d.name, 'memory');
        if (!fs.existsSync(memDir)) continue;
        for (const f of fs.readdirSync(memDir).filter((n) => n.endsWith('.md')).slice(0, 5)) {
          addFile('claude', `Claude memory (${f})`, path.join(memDir, f), 'project');
        }
      }
    } catch {
      // ignore
    }
  }

  // Codex native memory & AGENTS.md
  addFile('codex', 'Codex MEMORY.md', path.join(home, '.codex', 'memories', 'MEMORY.md'));
  addFile('codex', 'Codex memory_summary.md', path.join(home, '.codex', 'memories', 'memory_summary.md'));
  addFile('codex', 'Codex AGENTS.md', path.join(home, '.codex', 'AGENTS.md'));

  // Gemini / Antigravity native memory
  addFile('gemini', 'GEMINI.md', path.join(home, '.gemini', 'GEMINI.md'));

  // Claude Cowork project cache memories
  const coworkBase = path.join(appPaths().claudeDesktop, 'local-agent-mode-sessions');
  // Cowork memories are not tied to a folder Relay can match, so they stay out of scoped reads.
  if (!scoped && fs.existsSync(coworkBase)) {
    try {
      const foundMem = [];
      const walkMem = (dir, depth) => {
        if (depth > 4 || foundMem.length >= 4) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory() && !e.name.startsWith('local_')) walkMem(full, depth + 1);
          else if (e.isFile() && e.name === 'memory.md' && dir.includes('.project-cache')) {
            foundMem.push(full);
          }
        }
      };
      walkMem(coworkBase, 0);
      foundMem.forEach((p, idx) => addFile('claude', `Claude Cowork Memory #${idx + 1}`, p, 'project'));
    } catch {
      // ignore
    }
  }

  return items;
}

// What every prompt Relay sends to a CLI contains. The CLIs log those runs like any chat of
// yours; importing them back would offer Relay's own work as "another chat" to pull in.
const RELAY_RUN_MARK = /# Relay Cross-Agent Handoff Context|Connection check from Relay Hub|# Split work: /;
const RELAY_CHECK_DIR = /RelayHub[\\/-]data[\\/-]connection-check/i;
const headIsRelay = new Map(); // file -> verdict; the start of a log never changes

function startsAsRelayRun(file) {
  if (!file || !/\.jsonl?$/i.test(file)) return false;
  if (headIsRelay.has(file)) return headIsRelay.get(file);
  let verdict = false;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(400_000);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      verdict = RELAY_RUN_MARK.test(buf.toString('utf8', 0, n));
      if (!verdict && n < 20_000) return false; // just started: look again next time
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  headIsRelay.set(file, verdict);
  return verdict;
}

const importMemory = new WeakMap(); // store -> what is already imported, so a scan only does what changed

/** The store as the scanners see it: no Relay runs in, no pointless writes. */
function importFilter(store) {
  if (!importMemory.has(store)) importMemory.set(store, { saved: new Map(), files: new Map() });
  const { saved: lastSaved, files } = importMemory.get(store);
  return {
    /** True when this log has not changed since the last scan (reading it again is wasted). */
    unchanged(file) {
      const same = files.get(file.full) === file.mtimeMs;
      files.set(file.full, file.mtimeMs);
      return same;
    },
    upsertExternalSession(session) {
      const { sourcePlatform, externalId } = session;
      if (
        RELAY_CHECK_DIR.test(`${session.workspacePath} ${session.rawPath}`) ||
        RELAY_RUN_MARK.test(`${session.title} ${session.snippet}`) ||
        startsAsRelayRun(session.rawPath)
      ) {
        const key = `${sourcePlatform}:${externalId}`;
        if (lastSaved.get(key) !== 'relay') store.deleteExternalSession(sourcePlatform, externalId);
        lastSaved.set(key, 'relay');
        return null;
      }
      const key = `${sourcePlatform}:${externalId}`;
      const now = JSON.stringify(session);
      if (lastSaved.get(key) === now) return null;
      lastSaved.set(key, now);
      return store.upsertExternalSession(session);
    },
    listExternalSessions: (...args) => store.listExternalSessions(...args),
  };
}

export function harvestExternalSessions(realStore) {
  const store = importFilter(realStore);
  const claudeCount = scanClaudeCodeSessions(store);
  const claudeCoworkCount = scanClaudeCoworkSessions(store);
  const codexCount = scanCodexSessions(store);
  const antigravityCount = scanAntigravitySessions(store);
  const geminiCliCount = scanGeminiCliSessions(store);
  const webBridgeCount = scanWebBridgeSessions(store);
  return {
    claudeCode: claudeCount,
    claudeCowork: claudeCoworkCount,
    codex: codexCount,
    antigravity: antigravityCount,
    geminiCli: geminiCliCount,
    webBridge: webBridgeCount,
    total: claudeCount + claudeCoworkCount + codexCount + antigravityCount + geminiCliCount + webBridgeCount,
    sessions: store.listExternalSessions(80),
  };
}

/** The newest messages whole where they fit, line breaks and code intact. */
function formatTranscript(messages) {
  const { kept, dropped } = fitToBudget(messages, { total: 40000, newest: 20000, older: 5000 });
  const skipped = dropped ? `\n(${dropped} earlier messages left out)` : '';
  return `### Conversation (oldest first)${skipped}\n${kept.map((m) => `\n**${m.role}:**\n${m.text}`).join('\n')}`;
}

export function extractExternalSessionContext(session, maxTurns = 40) {
  if (!session) return '';
  const sections = [];

  // 1. If Codex thread, pull native rollout summary / raw memory from memories*.sqlite
  if (session.source_platform === 'codex' && session.external_id) {
    const memMap = loadCodexMemorySummaries();
    const mem = memMap.get(session.external_id);
    if (mem?.summary) {
      sections.push(`### Codex Rollout Summary\n${mem.summary.slice(0, 2600)}`);
    }
    if (mem?.rawMemory) {
      sections.push(`### Codex Thread Memory\n${mem.rawMemory.slice(0, 1600)}`);
    }
  }

  // 2. If Antigravity conversation, check for markdown artifacts in brain/<id>/
  if (session.source_platform === 'antigravity' && session.external_id) {
    const brainDir = agyBrainDir(session.external_id);
    if (fs.existsSync(brainDir)) {
      try {
        const mdFiles = fs
          .readdirSync(brainDir)
          .filter((f) => f.endsWith('.md'))
          .slice(0, 3);
        for (const f of mdFiles) {
          const content = fs.readFileSync(path.join(brainDir, f), 'utf8').trim();
          if (content) {
            sections.push(`### Antigravity Artifact (${f})\n${content.slice(0, 1800)}`);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  // 3. Parse JSONL / JSON transcript if readable
  if (session.raw_path && fs.existsSync(session.raw_path) && !session.raw_path.endsWith('.zst')) {
    const st = safeStat(session.raw_path);
    if (st?.isFile()) {
      if (session.raw_path.endsWith('.json')) {
        try {
          const parsed = JSON.parse(fs.readFileSync(session.raw_path, 'utf8'));
          const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
          const extracted = msgs
            .slice(-maxTurns)
            .map((m) => ({ role: m.type || m.role || 'entry', text: extractTextContent(m.content || m.text).trim() }))
            .filter((m) => m.text);
          if (extracted.length) sections.push(formatTranscript(extracted));
        } catch {
          // ignore
        }
      } else {
        const lines = readTailLines(session.raw_path, 3_000_000);
        const extracted = [];
        for (const line of lines) {
          try {
            const rec = JSON.parse(line);
            const rawType = rec.type || rec.role || rec.message?.role || 'entry';
            // Skip low-signal tool noise in Antigravity transcripts; keep USER_INPUT & PLANNER_RESPONSE
            if (
              session.source_platform === 'antigravity' &&
              rawType !== 'USER_INPUT' &&
              rawType !== 'PLANNER_RESPONSE' &&
              !rec.user_request
            ) {
              continue;
            }
            const roleLabel =
              rawType === 'USER_INPUT'
                ? 'user'
                : rawType === 'PLANNER_RESPONSE'
                  ? 'antigravity'
                  : rawType;
            const text =
              extractTextContent(rec.message?.content ?? rec.payload?.content ?? rec.content) ||
              rec.user_request ||
              rec.text ||
              '';
            if (text && text.trim()) {
              extracted.push({ role: roleLabel, text: text.trim() });
            }
          } catch {
            // ignore
          }
        }
        const slice = extracted.slice(-maxTurns);
        if (slice.length) sections.push(formatTranscript(slice));
      }
    }
  }

  const body = sections.length
    ? sections.join('\n\n')
    : session.snippet || '(No readable text entries found.)';

  return scrubSecrets(
    `Imported context from ${session.source_platform} ("${session.title}"):\n\n${body}`
  ).text;
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'in', 'on', 'of', 'to', 'for', 'and', 'or', 'my', 'our', 'from', 'with',
  'using', 'use', 'take', 'pull', 'load', 'read', 'grab', 'check', 'open', 'summarize', 'make',
  'continue', 'resume', 'pick', 'up', 'where', 'left', 'off', 'chat', 'session', 'chats',
  'conversation', 'thread', 'please', 'can', 'you', 'now', 'into', 'this', 'that', 'smth', 'like',
  'similar', 'other', 'apps', 'could', 'what', 'about', 'latest', 'recent', 'last', 'newest', 'previous',
  'antigravity', 'claude', 'code', 'codex', 'chatgpt', 'gemini', 'relayhub',
  'opus', 'sonnet', 'haiku', 'fable', 'astra', 'sol', 'terra', 'luna', 'neon', 'carbon', 'hydrogen',
]);

const MODEL_HINTS = [
  { re: /\bfable\b/i, agent: 'claude', model: 'claude-fable-5-2' },
  { re: /\bopus\b/i, agent: 'claude', model: 'claude-opus-5-6' },
  { re: /\bsonnet\b/i, agent: 'claude', model: 'claude-sonnet-5-6' },
  { re: /\bhaiku\b/i, agent: 'claude', model: 'claude-haiku-5-5' },
  { re: /\bastra\b/i, agent: 'codex', model: 'gpt-6.3-astra' },
  { re: /\bsol\b/i, agent: 'codex', model: 'gpt-6.2-sol' },
  { re: /\bterra\b/i, agent: 'codex', model: 'gpt-6.1-terra' },
  { re: /\bluna\b/i, agent: 'codex', model: 'gpt-6-luna' },
  { re: /\bneon\b/i, agent: 'gemini', model: 'gemini-4-neon' },
  { re: /\bcarbon\b/i, agent: 'gemini', model: 'gemini-4-carbon' },
  { re: /\bhydrogen\b/i, agent: 'gemini', model: 'gemini-4-hydrogen' },
  { re: /\bargon\b/i, agent: 'gemini', model: 'gemini-4-argon' },
];

function normalizeSourcePlatform(text) {
  const low = String(text || '').toLowerCase();
  if (/cowork|claude\s+work/.test(low)) return 'claude-cowork';
  if (/claude[\s.-]*web|claude\.ai/.test(low)) return 'claude-web';
  if (/chatgpt/.test(low)) return 'chatgpt-web';
  if (/gemini[\s.-]*web/.test(low)) return 'gemini-web';
  if (/antigravity/.test(low)) return 'antigravity';
  if (/claude/.test(low)) return 'claude-code';
  if (/codex/.test(low)) return 'codex';
  if (/gemini/.test(low)) return 'gemini-cli';
  return null;
}

/**
 * Detects natural-language cross-chat handoff prompts such as:
 *   "from the antigravity multiagent ai platform chat, continue using claude code fable"
 *   "from my claude cowork drone chat, compare with codex and antigravity"
 *   "/continue antigravity multiagent"
 */
export function detectCrossChatHandoffIntent(rawPrompt) {
  const prompt = String(rawPrompt || '').trim();
  if (!prompt) return null;

  const slashContinue = prompt.match(/^\/continue\s+([\s\S]+)$/i);
  const naturalMatch =
    !slashContinue &&
    /(?:^|\b)(?:(?:from|take|use|pull|load|read|grab|check|summarize)\s+(?:the\s+|my\s+)?[\w\s.-]{2,80}?(?:chat|session|conversation|thread)|(?:continue|resume|pick\s+up|compare)\s+(?:from|where)\b|\(\s*from\s+(?:the\s+)?(?:antigravity|claude|codex|chatgpt|gemini)\b)/i.test(
      prompt
    );

  if (!slashContinue && !naturalMatch) return null;

  // "the spec from this chat" and "continue where you left off" are about the open chat.
  const chatWord = /\b(chats?|sessions?|conversations?|threads?)\b/i;
  const aboutThisChat = /\b(?:this|current|our|the same|the)\s+(?:chat|session|conversation|thread)\b/i.test(prompt);
  const platformNamed = Boolean(normalizeSourcePlatform(prompt));
  if (!slashContinue && !platformNamed && (aboutThisChat || !chatWord.test(prompt))) return null;
  if (!slashContinue && /\b(?:from|in)\s+this\s+(?:chat|session|conversation|thread)\b/i.test(prompt)) return null;

  let sourceSegment = slashContinue ? slashContinue[1] : prompt;
  // If prompt has a numbered list or newline, keep the first line/clause as the primary source segment
  if (!slashContinue && sourceSegment.includes('\n')) {
    const firstLine = sourceSegment.split(/\r?\n/)[0];
    if (normalizeSourcePlatform(firstLine)) {
      sourceSegment = firstLine;
    }
  }
  let targetSegment = '';
  const continueSplit = sourceSegment.match(/\b(?:continue|resume|switch|hand\s*off|compare|run\s+both|fan\s*out)\b([\s\S]*)$/i);
  if (continueSplit && !slashContinue) {
    const idx = continueSplit.index;
    if (idx > 6) {
      sourceSegment = prompt.slice(0, idx);
      targetSegment = prompt.slice(idx);
    } else {
      // Prompt begins with "continue from <source>..." — only treat an explicit target clause after the source as targetSegment
      const explicitTargetAfter = prompt.match(/\b(?:using|with|to|via)\s+(?:claude|codex|chatgpt|gpt|gemini|antigravity|opus|sonnet|haiku|fable|astra|sol|terra|luna|neon|carbon|hydrogen)[\w\s.-]{0,36}/i);
      if (explicitTargetAfter) {
        sourceSegment = prompt.slice(0, explicitTargetAfter.index);
        targetSegment = prompt.slice(explicitTargetAfter.index);
      } else {
        // Strip trailing task clauses like "and draw me a summary figure" from source matching
        const andClause = prompt.match(/\s+(?:and|,)\s+(?:draw|make|write|create|build|explain|summarize|fix|help|give|show|tell|plan|review)\b/i);
        sourceSegment = andClause ? prompt.slice(0, andClause.index) : prompt;
        targetSegment = '';
      }
    }
  }

  const sourcePlatform = normalizeSourcePlatform(sourceSegment);

  // Detect fan-out / parallel compare intent across multiple targets
  const wantsCompare = /\b(compare|both|parallel|fan\s*out|side\s*by\s*side|same\s*time)\b/i.test(targetSegment || prompt);
  const mentionedTargets = [];
  const inspectTargets = targetSegment || '';
  if (/\bclaude\b|\bfable\b|\bopus\b|\bsonnet\b|\bhaiku\b/i.test(inspectTargets)) mentionedTargets.push('claude');
  if (/\bcodex\b|\bchatgpt\b|\bastra\b|\bsol\b|\bterra\b/i.test(inspectTargets)) mentionedTargets.push('codex');
  if (/\bgemini\b|\bantigravity\b|\bneon\b|\bcarbon\b|\bhydrogen\b/i.test(inspectTargets)) mentionedTargets.push('gemini');

  const fanOutAgents =
    wantsCompare || mentionedTargets.length >= 2 ? (mentionedTargets.length >= 2 ? mentionedTargets : null) : null;

  let targetAgent = null;
  let targetModel = null;
  // ONLY override targetAgent/targetModel when the user explicitly wrote a target clause (e.g. "using claude fable", "with codex", "to gemini")
  const targetClauseMatch = targetSegment
    ? targetSegment.match(/\b(?:using|with|in|to|via)\s+([a-z0-9._\s-]{2,48})/i)
    : null;
  const inspectForTarget = targetClauseMatch ? targetClauseMatch[1] : '';

  if (inspectForTarget && !fanOutAgents) {
    for (const hint of MODEL_HINTS) {
      if (hint.re.test(inspectForTarget)) {
        targetAgent = hint.agent;
        targetModel = hint.model;
        break;
      }
    }
    if (!targetAgent) {
      if (/\bclaude\b/i.test(inspectForTarget)) targetAgent = 'claude';
      else if (/\bcodex\b|\bchatgpt\b|\bgpt\b/i.test(inspectForTarget)) targetAgent = 'codex';
      else if (/\bgemini\b|\bantigravity\b/i.test(inspectForTarget)) targetAgent = 'gemini';
    }
  }

  const tokens = sourceSegment
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w) && w !== 'cowork' && w !== 'work' && w !== 'web');

  return {
    // False for "continue from Codex": that can also mean Codex's last reply in the open chat.
    namesAChat: Boolean(slashContinue) || chatWord.test(prompt) || /\(\s*from\b/i.test(prompt),
    sourcePlatform,
    queryTokens: tokens,
    rawQuery: tokens.join(' '),
    targetAgent,
    targetModel,
    wantsFanOutCompare: Boolean(wantsCompare || fanOutAgents),
    fanOutAgents,
    extraRefs: extractParentheticalRefs(prompt),
  };
}

function extractParentheticalRefs(prompt) {
  const refs = [];
  const re = /([a-zA-Z0-9][a-zA-Z0-9\s._-]{1,42}?)\s*\(\s*from\s+(?:the\s+)?(antigravity|claude(?:\s+cowork|\s+work|\s+code|\s+web)?|codex|chatgpt|gemini(?:\s+web)?)\s*\)/gi;
  for (const m of String(prompt || '').matchAll(re)) {
    const rawTopic = m[1].trim().split(/\b(?:and|to|the|like|similar|with|of|for)\b/i).pop().trim();
    const plat = normalizeSourcePlatform(m[2]);
    if (plat && rawTopic.length >= 2) {
      const tokens = rawTopic
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
      if (tokens.length) {
        refs.push({ sourcePlatform: plat, queryTokens: tokens, rawQuery: tokens.join(' ') });
      }
    }
  }
  return refs;
}

function deepScoreSessionContent(session, tokens) {
  if (!tokens.length) return 0;
  let haystack = '';
  if (session.source_platform === 'antigravity' && session.external_id) {
    const brainDir = agyBrainDir(session.external_id);
    if (fs.existsSync(brainDir)) {
      try {
        for (const f of fs.readdirSync(brainDir).filter((n) => n.endsWith('.md')).slice(0, 3)) {
          haystack += ' ' + fs.readFileSync(path.join(brainDir, f), 'utf8').slice(0, 4000);
        }
      } catch {}
    }
  }
  if (session.raw_path && fs.existsSync(session.raw_path) && !session.raw_path.endsWith('.zst')) {
    const st = safeStat(session.raw_path);
    if (st?.isFile()) {
      haystack += ' ' + readTailLines(session.raw_path, 32000).join(' ');
    }
  }
  if (!haystack) return 0;
  const low = haystack.toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    if (low.includes(tok)) score += 2;
  }
  return score;
}

export function searchExternalSessions(store, query = '', { platform = null, limit = 20, deep = false, harvest = true } = {}) {
  let sessions = store.listExternalSessions(80);
  if (!sessions.length && harvest) {
    harvestExternalSessions(store);
    sessions = store.listExternalSessions(80);
  }
  const tokens = String(query || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));

  const candidates = sessions.filter((s) => !platform || s.source_platform === platform);
  let scored = candidates
    .map((s) => {
      if (!tokens.length) return { session: s, score: 1 };
      const titleLow = String(s.title || '').toLowerCase();
      const snipLow = String(s.snippet || '').toLowerCase();
      const wsLow = String(s.workspace_path || '').toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (titleLow.includes(tok)) score += 4;
        else if (wsLow.includes(tok)) score += 2;
        else if (snipLow.includes(tok)) score += 1.5;
      }
      return { session: s, score };
    })
    .filter((x) => x.score > 0);

  // Deep fallback: search inside local transcript/artifact contents on that platform (e.g. "relay hub" inside Antigravity transcript)
  if (!scored.length && deep && tokens.length) {
    scored = candidates
      .slice(0, 15)
      .map((s) => ({ session: s, score: deepScoreSessionContent(s, tokens) }))
      .filter((x) => x.score > 0);
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      String(b.session.last_activity_at || '').localeCompare(String(a.session.last_activity_at || ''))
  );

  return scored.slice(0, limit).map((x) => ({ ...x.session, matchScore: x.score }));
}

export async function findMatchingExternalSession(store, intent, { harvest = () => harvestExternalSessions(store) } = {}) {
  if (!intent) return null;
  if (!store.listExternalSessions(1).length) await harvest();
  let hits = searchExternalSessions(store, intent.rawQuery, {
    platform: intent.sourcePlatform,
    limit: 5,
    deep: true,
    harvest: false,
  });
  if (!hits.length && intent.sourcePlatform) {
    await harvest();
    hits = searchExternalSessions(store, intent.rawQuery, {
      platform: intent.sourcePlatform,
      limit: 5,
      deep: true,
      harvest: false,
    });
  }
  if (!hits.length && intent.sourcePlatform && !intent.queryTokens.length) {
    hits = searchExternalSessions(store, '', { platform: intent.sourcePlatform, limit: 1, harvest: false });
  }
  if (!hits.length && intent.queryTokens.length) {
    hits = searchExternalSessions(store, intent.rawQuery, { platform: null, limit: 3, deep: true, harvest: false });
  }
  return hits[0] || null;
}

/** `harvest` looks for chats that are not imported yet; the server passes one that does not block. */
export async function findAllMatchingExternalSessions(store, intent, options) {
  if (!intent) return [];
  const results = [];
  const seenIds = new Set();
  const tryAdd = async (subIntent) => {
    const hit = await findMatchingExternalSession(store, subIntent, options);
    if (hit && !seenIds.has(hit.id)) {
      seenIds.add(hit.id);
      results.push(hit);
    }
  };
  await tryAdd(intent);
  for (const extra of intent.extraRefs || []) {
    if (results.length >= 3) break;
    await tryAdd(extra);
  }
  return results;
}

if (isMainModule(import.meta.url)) {
  const store = openDb();
  const res = harvestExternalSessions(store);
  console.log(
    JSON.stringify(
      {
        claudeCode: res.claudeCode,
        claudeCowork: res.claudeCowork,
        codex: res.codex,
        antigravity: res.antigravity,
        geminiCli: res.geminiCli,
        webBridge: res.webBridge,
        total: res.total,
      },
      null,
      2
    )
  );
  store.close();
}
