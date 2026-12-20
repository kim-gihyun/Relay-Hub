import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './config.mjs';

const LIMITS_FILE = () => path.join(DATA_DIR, 'usage-limits.json');
let memoryLimits = null;

function loadLimitsFromDisk() {
  if (memoryLimits) return memoryLimits;
  try {
    const fp = LIMITS_FILE();
    if (fs.existsSync(fp)) {
      memoryLimits = JSON.parse(fs.readFileSync(fp, 'utf8')) || {};
      return memoryLimits;
    }
  } catch {
    // ignore
  }
  memoryLimits = {};
  return memoryLimits;
}

function saveLimitsToDisk(obj) {
  memoryLimits = obj;
  try {
    ensureDataDir();
    fs.writeFileSync(LIMITS_FILE(), JSON.stringify(obj, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

export function clearAllUsageLimitsCache() {
  memoryLimits = {};
}

function parseResetHint(text) {
  const raw = String(text || '');
  const mReset = raw.match(
    /(?:resets?|try\s+again|available\s+again|renew[s]?)\s*(?:at|in|on)?\s*([a-z0-9:,.\s/-]{2,36})/i
  );
  if (!mReset) return { resetText: '', resetAt: null };
  const resetText = mReset[0].replace(/\s+/g, ' ').trim().replace(/[.)]+$/, '').slice(0, 64);

  // Best-effort estimate for "in N hours/minutes"
  const inMatch = resetText.match(/in\s+(\d+)\s*(h|hr|hour|m|min|minute)/i);
  if (inMatch) {
    const n = Number(inMatch[1]);
    const ms = /^h/i.test(inMatch[2]) ? n * 3600000 : n * 60000;
    return { resetText, resetAt: new Date(Date.now() + ms).toISOString() };
  }

  // Best-effort estimate for "5pm" / "17:00"
  const hmMatch = resetText.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (hmMatch) {
    let h = Number(hmMatch[1]);
    const min = Number(hmMatch[2] || 0);
    const ap = (hmMatch[3] || '').toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      const target = new Date();
      target.setHours(h, min, 0, 0);
      if (target.getTime() <= Date.now()) target.setDate(target.getDate() + 1);
      return { resetText, resetAt: target.toISOString() };
    }
  }

  return { resetText, resetAt: null };
}

/**
 * Detects Claude, OpenAI/Codex, and Gemini usage / rate / quota limits from error text OR CLI result payloads.
 * When `strict` is true (used for exit-0 assistant responses), only matches genuine standalone/trailing cap
 * notices so normal prose mentioning "rate limit" or "usage limit" never triggers a false positive.
 */
export function detectUsageLimit(text, { strict = false } = {}) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  if (strict) {
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const tailLine = lines[lines.length - 1] || '';
    const strictPatterns = [
      /^you(?:'ve| have)\s+(?:hit|reached)\s+(?:your\s+)?(?:usage\s+|session\s+|weekly\s+|5-hour\s+)?limit\b/i,
      /^limit\s+reached\s*[·•-]\s*resets?/i,
      /^(?:usage|session|weekly|5-hour)\s+limit\s+(?:reached|exceeded)\b/i,
      /^(?:api\s+)?error:\s*(?:429|rate_limit_error|insufficient_quota|overloaded_error|resource\s+has\s+been\s+exhausted)/i,
      /^out\s+of\s+(?:extra\s+)?(?:usage|credits|quota)\b/i,
    ];
    const matchedLine = strictPatterns.some((re) => re.test(tailLine))
      ? tailLine
      : raw.length <= 300 && strictPatterns.some((re) => re.test(raw))
        ? raw
        : null;
    if (!matchedLine) return null;
    const { resetText, resetAt } = parseResetHint(matchedLine);
    return {
      limited: true,
      reason: matchedLine.replace(/\s+/g, ' ').trim().slice(0, 240),
      resetText: resetText || 'Limit reached',
      resetAt,
      detectedAt: new Date().toISOString(),
    };
  }

  const patterns = [
    /you(?:'ve| have)\s+(?:hit|reached)\s+(?:your\s+)?(?:usage\s+|session\s+|weekly\s+|5-hour\s+)?limit/i,
    /(?:usage|rate|session|weekly|daily|token|spend)\s+limit\s*(?:reached|exceeded|hit)/i,
    /rate[_\s-]?limit(?:_error|_exceeded|ed)/i,
    /(?:HTTP\s*429|Status:\s*429|\b429\b[\s\S]{0,60}(?:limit|quota|too many|exhausted))/i,
    /resource\s+has\s+been\s+exhausted/i,
    /quota\s+(?:exceeded|exhausted|limit)/i,
    /out\s+of\s+(?:extra\s+)?(?:usage|credits|quota)/i,
    /overloaded_error|capacity\s+exhausted|billing\s+hard\s+limit|insufficient_quota/i,
    /limit\s+reached\s*[·•-]\s*resets?/i,
  ];

  const matched = patterns.some((re) => re.test(raw));
  if (!matched) return null;

  const { resetText, resetAt } = parseResetHint(raw);
  const compactReason = raw.replace(/\s+/g, ' ').trim().slice(0, 240);

  return {
    limited: true,
    reason: compactReason,
    resetText: resetText || 'Limit reached',
    resetAt,
    detectedAt: new Date().toISOString(),
  };
}

export function recordUsageLimit(agentId, limitInfo) {
  if (!agentId || !limitInfo) return null;
  const all = { ...loadLimitsFromDisk() };
  const entry = {
    agentId,
    limited: true,
    reason: String(limitInfo.reason || 'Usage limit reached').slice(0, 260),
    resetText: limitInfo.resetText || 'Limit reached',
    resetAt: limitInfo.resetAt || null,
    detectedAt: limitInfo.detectedAt || new Date().toISOString(),
  };
  all[agentId] = entry;
  saveLimitsToDisk(all);
  return entry;
}

export function clearUsageLimit(agentId) {
  const all = { ...loadLimitsFromDisk() };
  if (all[agentId]) {
    delete all[agentId];
    saveLimitsToDisk(all);
    return true;
  }
  return false;
}

export function getUsageLimits() {
  const all = loadLimitsFromDisk();
  const now = Date.now();
  const active = {};
  let changed = false;
  for (const [id, info] of Object.entries(all)) {
    if (!info?.limited) continue;
    // Auto-clear if resetAt passed OR if no resetAt and older than 4 hours
    const expired = info.resetAt
      ? new Date(info.resetAt).getTime() <= now
      : now - new Date(info.detectedAt || 0).getTime() > 4 * 3600000;
    if (expired) {
      changed = true;
      continue;
    }
    active[id] = info;
  }
  if (changed) saveLimitsToDisk(active);
  return active;
}
