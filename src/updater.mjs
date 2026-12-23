import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { ROOT_DIR } from './config.mjs';
import { logEvent } from './logger.mjs';
import { isMac, isWin } from './platform.mjs';

// The one place Relay will ever download an update from. It is a constant on purpose:
// nothing sent over the local API (and nothing in config.json) can redirect the updater.
export const UPDATE_REPO = 'kim-gihyun/Relay-Hub';
/** The download for each system. There is none for Linux. */
export const setupAssetFor = (platform) => ({ win32: 'RelayHub-Setup.exe', darwin: 'RelayHub-Mac.dmg' })[platform] || null;
export const SETUP_ASSET_NAME = setupAssetFor(process.platform);
export const CHECKSUM_ASSET_NAME = 'SHA256SUMS.txt';

const MAX_INSTALLER_BYTES = (isMac ? 300 : 120) * 1024 * 1024; // the Mac app contains Node.js
const MAX_CHECKSUM_BYTES = 64 * 1024;
const DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export function getAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '0.0.0')
      .replace(/^v/i, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

function updatesDisabled() {
  return process.env.RELAY_DISABLE_UPDATE_CHECK === '1';
}

function isReleaseAssetUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return (
      u.protocol === 'https:' &&
      u.hostname === 'github.com' &&
      u.pathname.toLowerCase().startsWith(`/${UPDATE_REPO.toLowerCase()}/releases/download/`)
    );
  } catch {
    return false;
  }
}

async function fetchLatestRelease() {
  const res = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': `RelayHub/${getAppVersion()}`,
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const err = new Error(res.status === 404 ? 'No GitHub release published yet.' : `GitHub HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const release = await res.json();
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const pick = (name) => {
    const hit = assets.find((a) => String(a?.name || '') === name);
    return hit && isReleaseAssetUrl(hit.browser_download_url) ? hit : null;
  };
  return {
    version: String(release.tag_name || '').replace(/^v/i, ''),
    htmlUrl:
      typeof release.html_url === 'string' && release.html_url.startsWith(`https://github.com/${UPDATE_REPO}/`)
        ? release.html_url
        : `https://github.com/${UPDATE_REPO}/releases`,
    notes: String(release.body || '').slice(0, 1200),
    setup: pick(SETUP_ASSET_NAME),
    checksums: pick(CHECKSUM_ASSET_NAME),
  };
}

export async function checkForUpdate() {
  const currentVersion = getAppVersion();
  if (updatesDisabled()) {
    return { configured: false, repo: UPDATE_REPO, currentVersion, updateAvailable: false };
  }
  try {
    const release = await fetchLatestRelease();
    // A release without a download for this system is not an update for it.
    const updateAvailable = Boolean(release.version && compareSemver(release.version, currentVersion) > 0 && (isWin || release.setup));
    return {
      configured: true,
      repo: UPDATE_REPO,
      currentVersion,
      latestVersion: release.version,
      updateAvailable,
      releaseUrl: release.htmlUrl,
      releaseNotes: release.notes,
      assetName: release.setup?.name || null,
      // In-app install is only offered when the release publishes checksums to verify against.
      canAutoInstall: Boolean(release.setup && release.checksums),
    };
  } catch (err) {
    logEvent('warn', 'updater', 'Update check failed', err.message);
    return {
      configured: true,
      repo: UPDATE_REPO,
      currentVersion,
      updateAvailable: false,
      message: err.message,
    };
  }
}

async function downloadCapped(url, maxBytes, timeoutMs) {
  const res = await fetch(url, {
    headers: { 'user-agent': `RelayHub/${getAppVersion()}`, accept: 'application/octet-stream' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
  const finalHost = new URL(res.url).hostname;
  if (new URL(res.url).protocol !== 'https:' || !DOWNLOAD_HOSTS.has(finalHost)) {
    throw new Error(`Download was redirected to an unexpected host (${finalHost}).`);
  }
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared && declared > maxBytes) throw new Error('Download is larger than expected.');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Download is larger than expected.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Reads "<64 hex>  <file name>" lines (sha256sum format, optional "*" binary marker). */
export function parseChecksumFile(text, fileName) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (m && path.basename(m[2].trim()) === fileName) return m[1].toLowerCase();
  }
  return null;
}

/**
 * Downloads the latest official installer, verifies its SHA-256 against the checksum
 * published in the same release, and only then runs it.
 *
 * Honest limits: the checksum catches a corrupted or swapped download, not a compromised
 * release (the installer is not code-signed yet). See SECURITY.md.
 */
export async function downloadAndRunUpdate() {
  if (!SETUP_ASSET_NAME) {
    return { ok: false, reason: 'unsupported', message: 'In-app update is only available on Windows and macOS.' };
  }
  if (updatesDisabled()) {
    return { ok: false, reason: 'disabled', message: 'Updates are disabled for this run.' };
  }

  let release;
  try {
    release = await fetchLatestRelease();
  } catch (err) {
    return { ok: false, reason: 'lookup-failed', message: err.message };
  }
  const currentVersion = getAppVersion();
  if (!release.version || compareSemver(release.version, currentVersion) <= 0) {
    return { ok: false, reason: 'up-to-date', message: `You already have the latest version (v${currentVersion}).` };
  }
  if (!release.setup || !release.checksums) {
    return {
      ok: false,
      reason: 'no-checksum',
      releaseUrl: release.htmlUrl,
      message:
        'This release does not publish a checksum Relay can verify, so it will not be installed automatically. Download it from the release page instead.',
    };
  }

  try {
    logEvent('info', 'updater', 'Downloading update', { version: release.version });
    const sumsText = (await downloadCapped(release.checksums.browser_download_url, MAX_CHECKSUM_BYTES, 20000)).toString('utf8');
    const expected = parseChecksumFile(sumsText, SETUP_ASSET_NAME);
    if (!expected) throw new Error(`${CHECKSUM_ASSET_NAME} has no entry for ${SETUP_ASSET_NAME}.`);

    const installer = await downloadCapped(release.setup.browser_download_url, MAX_INSTALLER_BYTES, isMac ? 900000 : 180000);
    const actual = crypto.createHash('sha256').update(installer).digest('hex');
    if (actual !== expected) {
      logEvent('error', 'updater', 'Installer checksum mismatch - update refused', { expected, actual });
      return {
        ok: false,
        reason: 'checksum-mismatch',
        releaseUrl: release.htmlUrl,
        message: 'The downloaded installer did not match its published checksum, so it was not run.',
      };
    }

    // Fresh private folder so another process cannot pre-plant or swap the file by name.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-update-'));
    const outPath = path.join(dir, SETUP_ASSET_NAME);
    fs.writeFileSync(outPath, installer, { flag: 'wx' });

    if (isMac) {
      // Swapping a running app is the person's step on a Mac: Finder shows the new one next to
      // the Applications folder.
      await new Promise((resolve, reject) => execFile('/usr/bin/open', [outPath], (err) => (err ? reject(err) : resolve())));
      logEvent('info', 'updater', 'Opened the verified update', { version: release.version, sha256: actual });
      return { ok: true, launched: true, manual: true, version: release.version, sha256: actual };
    }

    logEvent('info', 'updater', 'Launching verified update installer', { version: release.version, sha256: actual });
    spawn(outPath, ['--silent'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return { ok: true, launched: true, version: release.version, sha256: actual };
  } catch (err) {
    logEvent('warn', 'updater', 'Update install failed', err.message);
    return { ok: false, reason: 'download-failed', releaseUrl: release.htmlUrl, message: err.message };
  }
}
