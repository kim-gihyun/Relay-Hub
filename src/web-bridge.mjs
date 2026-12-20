import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './config.mjs';
import { scrubSecrets } from './scrubber.mjs';
import { logEvent } from './logger.mjs';

const TAB_TTL_MS = 28000;
const liveTabs = new Map(); // key: `${platform}:${tabId}` -> { platform, agentId, tabId, title, url, lastSeen }
const pendingJobs = new Map(); // jobId -> { id, agentId, platform, prompt, status, createdAt, resolve, reject, timer }

export function webPlatformToAgent(platform) {
  const low = String(platform || '').toLowerCase();
  if (low.includes('claude')) return 'claude';
  if (low.includes('chatgpt') || low.includes('codex') || low.includes('openai')) return 'codex';
  if (low.includes('gemini')) return 'gemini';
  return null;
}

export function agentToWebPlatform(agentId) {
  if (agentId === 'claude') return 'claude';
  if (agentId === 'codex') return 'chatgpt';
  if (agentId === 'gemini') return 'gemini';
  return null;
}

function pruneStaleTabs() {
  const cutoff = Date.now() - TAB_TTL_MS;
  for (const [k, v] of liveTabs.entries()) {
    if (v.lastSeen < cutoff) liveTabs.delete(k);
  }
}

export function recordWebTabHeartbeat({ platform, tabId = 'default', title = '', url = '' }) {
  const norm = String(platform || '').toLowerCase();
  const agentId = webPlatformToAgent(norm);
  if (!agentId) return { ok: false, error: 'Unsupported web platform' };
  pruneStaleTabs();
  const key = `${norm}:${tabId}`;
  liveTabs.set(key, {
    platform: norm,
    agentId,
    tabId: String(tabId),
    title: String(title || '').slice(0, 140),
    url: String(url || '').slice(0, 260),
    lastSeen: Date.now(),
  });
  return { ok: true, agentId, platform: norm, connectedTabs: getLiveWebTabs() };
}

export function getLiveWebTabs() {
  pruneStaleTabs();
  return [...liveTabs.values()];
}

export function isWebBridgeReadyForAgent(agentId) {
  pruneStaleTabs();
  for (const tab of liveTabs.values()) {
    if (tab.agentId === agentId) return true;
  }
  return false;
}

export function clearWebBridgeState() {
  liveTabs.clear();
  for (const job of pendingJobs.values()) {
    clearTimeout(job.timer);
  }
  pendingJobs.clear();
}

export function enqueueWebJob({ agentId, prompt, signal, onActivity, timeoutMs = 180000 }) {
  const platform = agentToWebPlatform(agentId);
  if (!platform) return Promise.reject(new Error(`No Web Bridge platform mapped for ${agentId}`));
  if (!isWebBridgeReadyForAgent(agentId)) {
    return Promise.reject(
      new Error(`No open ${platform} browser tab connected. Open ${platform} with the Relay Bridge extension active.`)
    );
  }

  return new Promise((resolve, reject) => {
    const id = `wjob_${crypto.randomBytes(6).toString('hex')}`;
    const timer = setTimeout(() => {
      pendingJobs.delete(id);
      reject(new Error(`Timed out waiting for ${platform} browser tab reply.`));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      clearTimeout(timer);
      pendingJobs.delete(id);
      reject(new Error('Request aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    pendingJobs.set(id, {
      id,
      agentId,
      platform,
      prompt: String(prompt || ''),
      status: 'queued',
      createdAt: Date.now(),
      onActivity,
      resolve: (val) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        pendingJobs.delete(id);
        resolve(val);
      },
      reject: (err) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        pendingJobs.delete(id);
        reject(err);
      },
      timer,
    });

    onActivity?.(`Sent to open ${platform} web tab...`);
    logEvent('info', 'web-bridge', 'Queued web tab job', { id, agentId, platform });
  });
}

export function claimNextWebJob(platform) {
  const norm = String(platform || '').toLowerCase();
  const targetAgent = webPlatformToAgent(norm);
  if (!targetAgent) return null;
  for (const job of pendingJobs.values()) {
    if (job.agentId === targetAgent && job.status === 'queued') {
      job.status = 'running';
      job.onActivity?.(`Generating in ${norm} web tab...`);
      return { id: job.id, agentId: job.agentId, platform: job.platform, prompt: job.prompt };
    }
  }
  return null;
}

export function completeWebJob(jobId, { text = '', error = null } = {}) {
  const job = pendingJobs.get(jobId);
  if (!job) return { ok: false, error: 'Job not found or already finished' };
  if (error) {
    job.reject(new Error(String(error)));
    return { ok: true, status: 'failed' };
  }
  job.resolve({ text: String(text || '').trim(), mode: 'web', model: `${job.platform}-web` });
  return { ok: true, status: 'completed' };
}

/**
 * Persists a passive-synced web conversation (ChatGPT / Claude / Gemini web) locally
 * and indexes it in SQLite external_sessions so CLI agents & Relay Hub can search and continue it.
 */
export function saveWebExternalSession(store, { sourcePlatform, title, url, turns = [] }) {
  ensureDataDir();
  const webDir = path.join(DATA_DIR, 'web-sessions');
  fs.mkdirSync(webDir, { recursive: true });

  const normPlatform = String(sourcePlatform || 'web').toLowerCase().endsWith('-web')
    ? String(sourcePlatform).toLowerCase()
    : `${String(sourcePlatform || 'web').toLowerCase()}-web`;

  const stableKey = url && !/\/$/i.test(url) ? url : `${normPlatform}:${title || 'chat'}`;
  const hash = crypto.createHash('sha1').update(stableKey).digest('hex').slice(0, 14);
  const rawPath = path.join(webDir, `${normPlatform}_${hash}.json`);

  const cleanTurns = (Array.isArray(turns) ? turns : [])
    .filter((t) => t?.content && String(t.content).trim())
    .slice(-30)
    .map((t) => ({
      role: t.role === 'user' ? 'user' : 'assistant',
      content: scrubSecrets(String(t.content).trim().slice(0, 4000)).text,
    }));

  if (!cleanTurns.length) return null;

  const payload = {
    sourcePlatform: normPlatform,
    title: String(title || `${normPlatform} chat`).replace(/\s+/g, ' ').trim().slice(0, 100),
    url: String(url || ''),
    updatedAt: new Date().toISOString(),
    messages: cleanTurns,
  };
  fs.writeFileSync(rawPath, JSON.stringify(payload, null, 2), 'utf8');

  const lastTurn = cleanTurns[cleanTurns.length - 1];
  return store.upsertExternalSession({
    sourcePlatform: normPlatform,
    externalId: hash,
    title: payload.title,
    workspacePath: payload.url,
    snippet: lastTurn.content.replace(/\s+/g, ' ').trim().slice(0, 260),
    rawPath,
    turnCount: cleanTurns.length,
    lastActivityAt: payload.updatedAt,
  });
}
