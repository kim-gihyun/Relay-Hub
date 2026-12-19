import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR } from './config.mjs';
import { logEvent } from './logger.mjs';

export function getAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    return pkg.version || '0.4.0';
  } catch {
    return '0.4.0';
  }
}

export function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => Number(n) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

export async function checkForUpdate(githubRepo) {
  const currentVersion = getAppVersion();
  const repo = String(githubRepo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
  if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    return {
      configured: false,
      currentVersion,
      updateAvailable: false,
      message: 'Set your GitHub repo (owner/repo) in Settings to enable 1-click auto-updates.',
    };
  }

  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `RelayHub/${currentVersion}`,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return {
        configured: true,
        repo,
        currentVersion,
        updateAvailable: false,
        message: res.status === 404 ? 'No GitHub release published yet.' : `GitHub HTTP ${res.status}`,
      };
    }
    const release = await res.json();
    const latestVersion = String(release.tag_name || '').replace(/^v/i, '');
    const setupAsset = (release.assets || []).find((a) => /RelayHub-Setup\.exe$/i.test(a.name || ''));
    const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
    return {
      configured: true,
      repo,
      currentVersion,
      latestVersion,
      updateAvailable,
      releaseUrl: release.html_url || `https://github.com/${repo}/releases`,
      releaseNotes: String(release.body || '').slice(0, 1200),
      downloadUrl: setupAsset?.browser_download_url || null,
      assetName: setupAsset?.name || null,
    };
  } catch (err) {
    logEvent('warn', 'updater', 'Update check failed', err.message);
    return {
      configured: true,
      repo,
      currentVersion,
      updateAvailable: false,
      message: err.message,
    };
  }
}

export async function downloadAndRunUpdate(downloadUrl) {
  if (!downloadUrl || !/^https:\/\/github\.com\/|^https:\/\/objects\.githubusercontent\.com\//i.test(downloadUrl)) {
    throw new Error('Only official GitHub release download URLs are permitted.');
  }
  if (os.platform() !== 'win32') {
    throw new Error('In-place .exe auto-update is only supported on Windows.');
  }
  logEvent('info', 'updater', 'Downloading update installer', downloadUrl);
  const res = await fetch(downloadUrl, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  const outPath = path.join(os.tmpdir(), `RelayHub-Setup-update-${Date.now()}.exe`);
  fs.writeFileSync(outPath, buf);

  logEvent('info', 'updater', 'Launching silent update installer', outPath);
  spawn(outPath, ['--silent'], { detached: true, stdio: 'ignore' }).unref();
  return { ok: true, launched: true, installerPath: outPath };
}
