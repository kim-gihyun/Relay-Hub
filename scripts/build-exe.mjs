import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateIcon } from './make-icon.mjs';
import { stageApp } from './stage-app.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, '_stage');
const CS_TMP = path.join(DIST, '_cs');
const PAYLOAD_ZIP = path.join(DIST, 'payload.zip');
const VERSION_TXT = path.join(DIST, 'version.txt');
const ICON_PATH = path.join(ROOT, 'launcher', 'relay-hub.ico');
const SPLASH_PNG_PATH = path.join(ROOT, 'launcher', 'relay-icon-256.png');
const CS_APP_PATH = path.join(ROOT, 'launcher', 'RelayHub.cs');
const CS_SETUP_PATH = path.join(ROOT, 'launcher', 'RelayHubSetup.cs');
const OUT_APP_EXE = path.join(DIST, 'RelayHub.exe');
const OUT_SETUP_EXE = path.join(DIST, 'RelayHub-Setup.exe');
const SUMS_PATH = path.join(DIST, 'SHA256SUMS.txt');
const VERSION_PLACEHOLDER = '/*__RELAY_VERSION__*/';

const CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const NET_REF_DIR = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319';

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---------------------------------------------------------------------------
// Optional Authenticode signing (RELAY_SIGN_CERT_SHA1 + signtool.exe)
// ---------------------------------------------------------------------------

function findSigntool() {
  if (process.env.SIGNTOOL_PATH && fs.existsSync(process.env.SIGNTOOL_PATH)) return process.env.SIGNTOOL_PATH;
  const kits = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Windows Kits', '10', 'bin'),
  ];
  for (const base of kits) {
    if (!fs.existsSync(base)) continue;
    const versions = fs
      .readdirSync(base)
      .filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    for (const v of versions) {
      for (const arch of ['x64', 'x86', 'arm64']) {
        const candidate = path.join(base, v, arch, 'signtool.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    for (const arch of ['x64', 'x86']) {
      const candidate = path.join(base, arch, 'signtool.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const signThumbprint = String(process.env.RELAY_SIGN_CERT_SHA1 || '').replace(/\s+/g, '');
const signtool = signThumbprint ? findSigntool() : null;
const signingEnabled = Boolean(signThumbprint && signtool);
const timestampUrl = process.env.RELAY_SIGN_TIMESTAMP_URL || 'http://timestamp.digicert.com';

function signFile(file) {
  if (!signingEnabled) return;
  console.log(`   Signing ${path.basename(file)} (SHA-256, RFC 3161 timestamp)...`);
  execFileSync(
    signtool,
    ['sign', '/sha1', signThumbprint, '/fd', 'SHA256', '/tr', timestampUrl, '/td', 'SHA256', file],
    { stdio: 'inherit' }
  );
}

// ---------------------------------------------------------------------------

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const appVersion = String(pkg.version || '');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(appVersion)) {
  throw new Error(`package.json version "${appVersion}" is not a plain semver version`);
}

console.log(`Building Relay Hub ${appVersion}`);
console.log('1. Generating multi-res Relay icons, favicons, and splash artwork...');
generateIcon(ICON_PATH, path.join(ROOT, 'public'));

console.log('2. Staging application bundle (src, public, extension, scripts)...');
fs.mkdirSync(DIST, { recursive: true });
const { buildHash, skipped } = stageApp(STAGE);
if (skipped.length) {
  console.log(`   Left out of the payload: ${skipped.join(', ')}`);
}

fs.writeFileSync(VERSION_TXT, buildHash, 'utf8');

console.log(`3. Compressing embedded payload (build ${buildHash})...`);
if (fs.existsSync(PAYLOAD_ZIP)) fs.unlinkSync(PAYLOAD_ZIP);
// Paths travel through the environment, so a checkout path containing a quote cannot break
// (or inject into) the PowerShell command.
execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:RELAY_BUILD_STAGE, $env:RELAY_BUILD_PAYLOAD)',
  ],
  { stdio: 'inherit', env: { ...process.env, RELAY_BUILD_STAGE: STAGE, RELAY_BUILD_PAYLOAD: PAYLOAD_ZIP } }
);

if (!fs.existsSync(CSC_PATH)) {
  throw new Error(`Windows C# compiler not found at ${CSC_PATH}`);
}

// Version injection happens in a temp copy; the checked-in sources are never modified.
fs.rmSync(CS_TMP, { recursive: true, force: true });
fs.mkdirSync(CS_TMP, { recursive: true });
const csAppBuild = path.join(CS_TMP, 'RelayHub.cs');
const csSetupBuild = path.join(CS_TMP, 'RelayHubSetup.cs');
fs.copyFileSync(CS_APP_PATH, csAppBuild);
const setupSource = fs.readFileSync(CS_SETUP_PATH, 'utf8');
if (!setupSource.includes(VERSION_PLACEHOLDER)) {
  throw new Error(`${VERSION_PLACEHOLDER} placeholder not found in launcher/RelayHubSetup.cs`);
}
fs.writeFileSync(csSetupBuild, setupSource.split(VERSION_PLACEHOLDER).join(appVersion), 'utf8');

const commonRefs = [
  `/reference:${path.join(NET_REF_DIR, 'System.Windows.Forms.dll')}`,
  `/reference:${path.join(NET_REF_DIR, 'System.Drawing.dll')}`,
  `/reference:${path.join(NET_REF_DIR, 'System.IO.Compression.dll')}`,
  `/reference:${path.join(NET_REF_DIR, 'System.IO.Compression.FileSystem.dll')}`,
];

console.log('4. Compiling standalone desktop app (RelayHub.exe)...');
execFileSync(
  CSC_PATH,
  [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    `/win32icon:${ICON_PATH}`,
    `/out:${OUT_APP_EXE}`,
    `/resource:${PAYLOAD_ZIP},payload.zip`,
    `/resource:${VERSION_TXT},version.txt`,
    `/resource:${SPLASH_PNG_PATH},relay-icon-256.png`,
    ...commonRefs,
    csAppBuild,
  ],
  { stdio: 'inherit' }
);
// Sign the app before it is embedded, so the installed copy carries the signature too.
signFile(OUT_APP_EXE);

console.log('5. Compiling Windows desktop installer (RelayHub-Setup.exe)...');
execFileSync(
  CSC_PATH,
  [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    `/win32icon:${ICON_PATH}`,
    `/out:${OUT_SETUP_EXE}`,
    `/resource:${OUT_APP_EXE},RelayHub.exe`,
    `/resource:${ICON_PATH},relay-hub.ico`,
    `/resource:${PAYLOAD_ZIP},payload.zip`,
    `/resource:${VERSION_TXT},version.txt`,
    `/resource:${SPLASH_PNG_PATH},relay-icon-256.png`,
    ...commonRefs,
    `/reference:${path.join(NET_REF_DIR, 'Microsoft.CSharp.dll')}`,
    csSetupBuild,
  ],
  { stdio: 'inherit' }
);
signFile(OUT_SETUP_EXE);
if (!signingEnabled) {
  console.log(
    signThumbprint
      ? 'Signing: RELAY_SIGN_CERT_SHA1 is set but signtool.exe was not found; this build is UNSIGNED.'
      : 'Signing: RELAY_SIGN_CERT_SHA1 not set; this build is UNSIGNED.'
  );
}

// Clean up intermediate artifacts
fs.rmSync(STAGE, { recursive: true, force: true });
fs.rmSync(CS_TMP, { recursive: true, force: true });
fs.rmSync(PAYLOAD_ZIP, { force: true });
fs.rmSync(VERSION_TXT, { force: true });

// 6. Checksums (sha256sum format, LF). Written after signing so they match the shipped files.
console.log('6. Writing SHA256SUMS.txt...');
const sums = [OUT_SETUP_EXE, OUT_APP_EXE].map((file) => ({ name: path.basename(file), hash: sha256File(file) }));
fs.writeFileSync(SUMS_PATH, sums.map((s) => `${s.hash}  ${s.name}\n`).join(''), 'utf8');

const appKb = (fs.statSync(OUT_APP_EXE).size / 1024).toFixed(1);
const setupKb = (fs.statSync(OUT_SETUP_EXE).size / 1024).toFixed(1);
console.log(`\nBuilt desktop app:      ${OUT_APP_EXE} (${appKb} KB)`);
console.log(`Built Windows setup:    ${OUT_SETUP_EXE} (${setupKb} KB)`);
console.log(`Checksums:              ${SUMS_PATH}`);
for (const s of sums) console.log(`  ${s.hash}  ${s.name}`);
