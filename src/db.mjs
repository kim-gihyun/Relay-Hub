import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, ensureDataDir } from './config.mjs';

let sharedDb = null;

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function nowIso() {
  return new Date().toISOString();
}

function sanitizeFtsQuery(raw) {
  const tokens = String(raw || '')
    .replace(/["'`*?^(){}[\]:;\\/-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 12);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
}

export function openDb(customPath = DB_PATH) {
  if (!customPath || customPath === DB_PATH) {
    ensureDataDir();
    if (sharedDb) return sharedDb;
  }
  const db = new DatabaseSync(customPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS missions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      objective TEXT DEFAULT '',
      workspace_path TEXT DEFAULT '',
      active_agent TEXT DEFAULT 'claude',
      status TEXT DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      agent TEXT NOT NULL,
      mode TEXT DEFAULT 'api',
      model TEXT DEFAULT '',
      content TEXT NOT NULL,
      metadata_json TEXT DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_turns_mission ON turns(mission_id, created_at);

    CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
      turn_id UNINDEXED,
      mission_id UNINDEXED,
      agent,
      content
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'mission',
      mission_id TEXT REFERENCES missions(id) ON DELETE CASCADE,
      category TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      source_agent TEXT DEFAULT 'user',
      pinned INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, mission_id, pinned);

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      memory_id UNINDEXED,
      category,
      content
    );

    CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      summary TEXT NOT NULL,
      packet_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_handoffs_mission ON handoffs(mission_id, created_at);

    CREATE TABLE IF NOT EXISTS external_sessions (
      id TEXT PRIMARY KEY,
      source_platform TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      workspace_path TEXT DEFAULT '',
      snippet TEXT DEFAULT '',
      raw_path TEXT DEFAULT '',
      turn_count INTEGER DEFAULT 0,
      last_activity_at TEXT NOT NULL,
      imported_mission_id TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(source_platform, external_id)
    );
  `);

  const store = createStoreApi(db);
  if (!customPath || customPath === DB_PATH) {
    sharedDb = store;
  }
  return store;
}

function createStoreApi(db) {
  return {
    raw: db,
    close() {
      if (sharedDb && sharedDb.raw === db) sharedDb = null;
      db.close();
    },

    // --- Missions ---
    createMission({ title, objective = '', workspacePath = '', activeAgent = 'claude' }) {
      const id = makeId('msn');
      const ts = nowIso();
      db.prepare(
        `INSERT INTO missions (id, title, objective, workspace_path, active_agent, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
      ).run(id, title || 'Untitled Mission', objective, workspacePath, activeAgent, ts, ts);
      return this.getMission(id);
    },

    listMissions() {
      return db
        .prepare(
          `SELECT m.*,
            (SELECT COUNT(*) FROM turns t WHERE t.mission_id = m.id) AS turn_count,
            (SELECT COUNT(*) FROM memories mem WHERE mem.mission_id = m.id) AS memory_count
           FROM missions m
           ORDER BY m.updated_at DESC`
        )
        .all();
    },

    getMission(id) {
      return db.prepare(`SELECT * FROM missions WHERE id = ?`).get(id) || null;
    },

    updateMission(id, patch) {
      const existing = this.getMission(id);
      if (!existing) return null;
      const next = {
        title: patch.title ?? existing.title,
        objective: patch.objective ?? existing.objective,
        workspace_path: patch.workspacePath ?? patch.workspace_path ?? existing.workspace_path,
        active_agent: patch.activeAgent ?? patch.active_agent ?? existing.active_agent,
        status: patch.status ?? existing.status,
        updated_at: nowIso(),
      };
      db.prepare(
        `UPDATE missions SET title = ?, objective = ?, workspace_path = ?, active_agent = ?, status = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        next.title,
        next.objective,
        next.workspace_path,
        next.active_agent,
        next.status,
        next.updated_at,
        id
      );
      return this.getMission(id);
    },

    deleteMission(id) {
      db.prepare(`DELETE FROM turns_fts WHERE mission_id = ?`).run(id);
      const memIds = db.prepare(`SELECT id FROM memories WHERE mission_id = ?`).all(id);
      for (const m of memIds) {
        db.prepare(`DELETE FROM memories_fts WHERE memory_id = ?`).run(m.id);
      }
      const res = db.prepare(`DELETE FROM missions WHERE id = ?`).run(id);
      return res.changes > 0;
    },

    forkMission(sourceMissionId, upToTurnId = null) {
      const src = this.getMission(sourceMissionId);
      if (!src) return null;
      const forked = this.createMission({
        title: `${src.title} (Branch)`,
        objective: src.objective,
        workspacePath: src.workspace_path,
        activeAgent: src.active_agent,
      });

      const mems = this.listMemories({ missionId: sourceMissionId, includeGlobal: false });
      for (const m of mems) {
        this.addMemory({
          scope: 'mission',
          missionId: forked.id,
          category: m.category,
          content: m.content,
          sourceAgent: m.source_agent,
          pinned: Boolean(m.pinned),
        });
      }

      const turns = this.listTurns(sourceMissionId, 500);
      for (const t of turns) {
        this.addTurn({
          missionId: forked.id,
          role: t.role,
          agent: t.agent,
          mode: t.mode,
          model: t.model,
          content: t.content,
          metadata: t.metadata || {},
        });
        if (upToTurnId && t.id === upToTurnId) break;
      }

      return this.getMission(forked.id);
    },

    // --- Turns ---
    addTurn({ missionId, role, agent, mode = 'api', model = '', content, metadata = {} }) {
      const id = makeId('trn');
      const ts = nowIso();
      const metaJson = JSON.stringify(metadata || {});
      db.prepare(
        `INSERT INTO turns (id, mission_id, role, agent, mode, model, content, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, missionId, role, agent, mode, model, content, metaJson, ts);

      db.prepare(
        `INSERT INTO turns_fts (turn_id, mission_id, agent, content) VALUES (?, ?, ?, ?)`
      ).run(id, missionId, agent, content);

      db.prepare(`UPDATE missions SET updated_at = ?, active_agent = CASE WHEN ? IN ('claude','codex','gemini') THEN ? ELSE active_agent END WHERE id = ?`).run(
        ts,
        agent,
        agent,
        missionId
      );

      return this.getTurn(id);
    },

    getTurn(id) {
      const row = db.prepare(`SELECT * FROM turns WHERE id = ?`).get(id);
      if (!row) return null;
      return { ...row, metadata: safeJsonParse(row.metadata_json, {}) };
    },

    listTurns(missionId, limit = 200) {
      const rows = db
        .prepare(`SELECT * FROM turns WHERE mission_id = ? ORDER BY created_at ASC LIMIT ?`)
        .all(missionId, limit);
      return rows.map((r) => ({ ...r, metadata: safeJsonParse(r.metadata_json, {}) }));
    },

    getRecentTurns(missionId, limit = 12) {
      const rows = db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM turns WHERE mission_id = ? ORDER BY created_at DESC LIMIT ?
           ) ORDER BY created_at ASC`
        )
        .all(missionId, limit);
      return rows.map((r) => ({ ...r, metadata: safeJsonParse(r.metadata_json, {}) }));
    },

    searchTurns(query, { missionId = null, agent = null, limit = 15 } = {}) {
      const fts = sanitizeFtsQuery(query);
      if (!fts) return [];
      let sql = `
        SELECT t.id, t.mission_id, m.title AS mission_title, t.role, t.agent, t.model, t.created_at,
               snippet(turns_fts, 3, '[', ']', '...', 24) AS snippet,
               t.content
        FROM turns_fts
        JOIN turns t ON t.id = turns_fts.turn_id
        JOIN missions m ON m.id = t.mission_id
        WHERE turns_fts MATCH ?`;
      const params = [fts];
      if (missionId) {
        sql += ` AND t.mission_id = ?`;
        params.push(missionId);
      }
      if (agent) {
        sql += ` AND t.agent = ?`;
        params.push(agent);
      }
      sql += ` ORDER BY bm25(turns_fts) LIMIT ?`;
      params.push(limit);
      return db.prepare(sql).all(...params);
    },

    // --- Memories ---
    addMemory({
      scope = 'mission',
      missionId = null,
      category = 'fact',
      content,
      sourceAgent = 'user',
      pinned = false,
    }) {
      const id = makeId('mem');
      const ts = nowIso();
      const resolvedScope = missionId ? scope : 'global';
      const resolvedMissionId = resolvedScope === 'global' ? null : missionId;
      db.prepare(
        `INSERT INTO memories (id, scope, mission_id, category, content, source_agent, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        resolvedScope,
        resolvedMissionId,
        category,
        content,
        sourceAgent,
        pinned ? 1 : 0,
        ts,
        ts
      );

      db.prepare(
        `INSERT INTO memories_fts (memory_id, category, content) VALUES (?, ?, ?)`
      ).run(id, category, content);

      return db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id);
    },

    listMemories({ missionId = null, includeGlobal = true, category = null } = {}) {
      const clauses = [];
      const params = [];
      if (missionId && includeGlobal) {
        clauses.push(`(scope = 'global' OR mission_id = ?)`);
        params.push(missionId);
      } else if (missionId) {
        clauses.push(`mission_id = ?`);
        params.push(missionId);
      } else {
        clauses.push(`scope = 'global'`);
      }
      if (category) {
        clauses.push(`category = ?`);
        params.push(category);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      return db
        .prepare(`SELECT * FROM memories ${where} ORDER BY pinned DESC, updated_at DESC`)
        .all(...params);
    },

    updateMemory(id, patch) {
      const existing = db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id);
      if (!existing) return null;
      const content = patch.content ?? existing.content;
      const category = patch.category ?? existing.category;
      const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned;
      const ts = nowIso();
      db.prepare(
        `UPDATE memories SET content = ?, category = ?, pinned = ?, updated_at = ? WHERE id = ?`
      ).run(content, category, pinned, ts, id);
      db.prepare(`DELETE FROM memories_fts WHERE memory_id = ?`).run(id);
      db.prepare(`INSERT INTO memories_fts (memory_id, category, content) VALUES (?, ?, ?)`).run(
        id,
        category,
        content
      );
      return db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id);
    },

    deleteMemory(id) {
      db.prepare(`DELETE FROM memories_fts WHERE memory_id = ?`).run(id);
      const res = db.prepare(`DELETE FROM memories WHERE id = ?`).run(id);
      return res.changes > 0;
    },

    searchMemories(query, { missionId = null, limit = 15 } = {}) {
      const fts = sanitizeFtsQuery(query);
      if (!fts) return [];
      let sql = `
        SELECT mem.*
        FROM memories_fts
        JOIN memories mem ON mem.id = memories_fts.memory_id
        WHERE memories_fts MATCH ?`;
      const params = [fts];
      if (missionId) {
        sql += ` AND (mem.scope = 'global' OR mem.mission_id = ?)`;
        params.push(missionId);
      }
      sql += ` ORDER BY mem.pinned DESC, bm25(memories_fts) LIMIT ?`;
      params.push(limit);
      return db.prepare(sql).all(...params);
    },

    // --- Handoffs ---
    saveHandoff({ missionId, fromAgent, toAgent, summary, packet }) {
      const id = makeId('hnd');
      const ts = nowIso();
      db.prepare(
        `INSERT INTO handoffs (id, mission_id, from_agent, to_agent, summary, packet_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(id, missionId, fromAgent, toAgent, summary, JSON.stringify(packet), ts);
      return this.getHandoff(id);
    },

    getHandoff(id) {
      const row = db.prepare(`SELECT * FROM handoffs WHERE id = ?`).get(id);
      if (!row) return null;
      return { ...row, packet: safeJsonParse(row.packet_json, {}) };
    },

    getLatestHandoff(missionId) {
      const row = db
        .prepare(`SELECT * FROM handoffs WHERE mission_id = ? ORDER BY created_at DESC LIMIT 1`)
        .get(missionId);
      if (!row) return null;
      return { ...row, packet: safeJsonParse(row.packet_json, {}) };
    },

    listHandoffs(missionId, limit = 20) {
      const rows = db
        .prepare(`SELECT * FROM handoffs WHERE mission_id = ? ORDER BY created_at DESC LIMIT ?`)
        .all(missionId, limit);
      return rows.map((r) => ({ ...r, packet: safeJsonParse(r.packet_json, {}) }));
    },

    // --- External Sessions ---
    upsertExternalSession({
      sourcePlatform,
      externalId,
      title,
      workspacePath = '',
      snippet = '',
      rawPath = '',
      turnCount = 0,
      lastActivityAt = nowIso(),
    }) {
      const existing = db
        .prepare(`SELECT id FROM external_sessions WHERE source_platform = ? AND external_id = ?`)
        .get(sourcePlatform, externalId);
      const ts = nowIso();
      if (existing) {
        db.prepare(
          `UPDATE external_sessions
           SET title = ?, workspace_path = ?, snippet = ?, raw_path = ?, turn_count = ?, last_activity_at = ?, updated_at = ?
           WHERE id = ?`
        ).run(title, workspacePath, snippet, rawPath, turnCount, lastActivityAt, ts, existing.id);
        return this.getExternalSession(existing.id);
      }
      const id = makeId('ext');
      db.prepare(
        `INSERT INTO external_sessions
         (id, source_platform, external_id, title, workspace_path, snippet, raw_path, turn_count, last_activity_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        sourcePlatform,
        externalId,
        title,
        workspacePath,
        snippet,
        rawPath,
        turnCount,
        lastActivityAt,
        ts
      );
      return this.getExternalSession(id);
    },

    getExternalSession(id) {
      return db.prepare(`SELECT * FROM external_sessions WHERE id = ?`).get(id) || null;
    },

    listExternalSessions(limit = 40) {
      return db
        .prepare(`SELECT * FROM external_sessions ORDER BY last_activity_at DESC LIMIT ?`)
        .all(limit);
    },
  };
}

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}
