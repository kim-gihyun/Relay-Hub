import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './config.mjs';
import { scrubSecrets } from './scrubber.mjs';

const MAX_LOG_BYTES = 1024 * 1024; // 1 MB rotation

export function getLogPath() {
  ensureDataDir();
  const dir = path.join(DATA_DIR, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'relay.log');
}

export function logEvent(level, scope, message, extra = null) {
  try {
    const file = getLogPath();
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) {
      const prev = `${file}.prev`;
      try {
        if (fs.existsSync(prev)) fs.unlinkSync(prev);
        fs.renameSync(file, prev);
      } catch {
        // ignore rotation race
      }
    }
    const ts = new Date().toISOString();
    const rawMsg = extra ? `${message} | ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : String(message);
    const clean = scrubSecrets(rawMsg).text.replace(/\r?\n/g, ' ');
    fs.appendFileSync(file, `${ts} [${String(level).toUpperCase()}] (${scope}) ${clean}\n`, 'utf8');
  } catch {
    // never crash caller on logging failure
  }
}

export function readRecentLogs(maxLines = 100) {
  const results = [];
  const dir = path.join(DATA_DIR, 'logs');
  for (const name of ['relay.log', 'daemon.log']) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) continue;
    try {
      const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean);
      const tail = lines.slice(-maxLines).map((l) => scrubSecrets(l).text);
      results.push(`=== ${name} ===`, ...tail);
    } catch {
      // ignore
    }
  }
  return results.join('\n');
}
