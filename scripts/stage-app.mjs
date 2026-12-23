// Collects the files that make up the app itself. Shared by the Windows and the Mac build, so
// both ship exactly the same thing.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Never ship local state, secrets or editor junk. */
function isExcludedFromPayload(name) {
  const lower = name.toLowerCase();
  if (lower.startsWith('.')) return true; // dotfiles / dot-folders (.env, .relay-key, .git ...)
  if (/\.(db|db-wal|db-shm|sqlite|sqlite3|log|tmp|pem|key|pfx|p12)$/.test(lower)) return true;
  if (/\.bak/.test(lower)) return true; // *.bak, *.bak-relay*, foo.bak1 ...
  // Secret-looking names. Source/asset files (e.g. a module called token-count.mjs) are code,
  // not secrets, so the name rule only applies to data-like files.
  const isCodeOrAsset = /\.(m?js|cjs|css|html?|svg|png|ico|jpe?g|gif|webp|woff2?|ttf|md)$/.test(lower);
  if (!isCodeOrAsset && /(^|[._-])(env|secret|secrets|credentials?|token|tokens|auth-token|api-?keys?)([._-]|$)/.test(lower)) return true;
  if (lower === 'auth-token' || lower === 'setup.json' || lower === 'node_modules' || lower === 'data') return true;
  return false;
}

function copyRecursive(src, dest, skipped) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (isExcludedFromPayload(entry)) {
        skipped.push(path.relative(ROOT, path.join(src, entry)));
        continue;
      }
      copyRecursive(path.join(src, entry), path.join(dest, entry), skipped);
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function hashDirectory(dir) {
  const hash = crypto.createHash('sha256');
  function walk(cur) {
    for (const entry of fs.readdirSync(cur).sort()) {
      const full = path.join(cur, entry);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else {
        hash.update(path.relative(dir, full).split(path.sep).join('/'));
        hash.update(fs.readFileSync(full));
      }
    }
  }
  walk(dir);
  return hash.digest('hex').slice(0, 16);
}

/** Fills `stage` with a fresh copy of the app. Returns its build id and what was left out. */
export function stageApp(stage) {
  const skipped = [];
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.join(stage, 'scripts'), { recursive: true });
  for (const dir of ['src', 'public', 'extension']) copyRecursive(path.join(ROOT, dir), path.join(stage, dir), skipped);
  // The licence and privacy notice travel with every copy of the app.
  for (const file of ['scripts/register-mcp.mjs', 'package.json', 'README.md', 'LICENSE', 'PRIVACY.md']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(stage, file));
  }
  return { buildHash: hashDirectory(stage), skipped };
}
