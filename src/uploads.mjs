import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, ensureDataDir } from './config.mjs';

export function getUploadsDir() {
  ensureDataDir();
  const dir = path.join(DATA_DIR, 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function saveUploadedAttachment({ name, mimeType, dataBase64 }) {
  if (!dataBase64 || typeof dataBase64 !== 'string') {
    throw new Error('Attachment data is required');
  }
  const cleanB64 = dataBase64.replace(/^data:[^;]+;base64,/, '');
  const buf = Buffer.from(cleanB64, 'base64');
  if (buf.byteLength > 15 * 1024 * 1024) {
    throw new Error('Attachment exceeds 15 MB limit');
  }

  const safeName = String(name || 'attachment')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 80);
  const id = `att_${crypto.randomBytes(5).toString('hex')}`;
  const fileName = `${id}_${safeName}`;
  const fullPath = path.join(getUploadsDir(), fileName);
  fs.writeFileSync(fullPath, buf);

  const resolvedMime = mimeType || inferMime(safeName);
  const isImage = IMAGE_MIMES.has(resolvedMime);

  return {
    id,
    name: safeName,
    mimeType: resolvedMime,
    isImage,
    size: buf.byteLength,
    path: fullPath,
    url: `/api/uploads/${encodeURIComponent(fileName)}`,
  };
}

export function loadAttachmentPayload(att) {
  if (!att?.path || !fs.existsSync(att.path)) return null;
  const buf = fs.readFileSync(att.path);
  const isImage = Boolean(att.isImage || IMAGE_MIMES.has(att.mimeType));
  if (isImage) {
    return {
      ...att,
      isImage: true,
      base64: buf.toString('base64'),
    };
  }
  const text = buf.subarray(0, 24000).toString('utf8');
  return {
    ...att,
    isImage: false,
    text,
    truncated: buf.byteLength > 24000,
  };
}

export function resolveUploadFilePath(fileName) {
  const safe = path.basename(String(fileName || ''));
  const full = path.join(getUploadsDir(), safe);
  if (!fs.existsSync(full)) return null;
  return { full, mimeType: inferMime(safe) };
}

function inferMime(name) {
  const ext = path.extname(name).toLowerCase();
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.pdf': 'application/pdf',
    '.json': 'application/json',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.js': 'text/javascript',
    '.ts': 'text/typescript',
    '.py': 'text/x-python',
  };
  return map[ext] || 'application/octet-stream';
}
