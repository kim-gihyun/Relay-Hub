import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateIcon } from './make-icon.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, '_stage');
const PAYLOAD_ZIP = path.join(DIST, 'payload.zip');
const VERSION_TXT = path.join(DIST, 'version.txt');
const ICON_PATH = path.join(ROOT, 'launcher', 'relay-hub.ico');
const SPLASH_PNG_PATH = path.join(ROOT, 'launcher', 'relay-icon-256.png');
const CS_APP_PATH = path.join(ROOT, 'launcher', 'RelayHub.cs');
const CS_SETUP_PATH = path.join(ROOT, 'launcher', 'RelayHubSetup.cs');
const OUT_APP_EXE = path.join(DIST, 'RelayHub.exe');
const OUT_SETUP_EXE = path.join(DIST, 'RelayHub-Setup.exe');

const CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const NET_REF_DIR = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319';

function copyRecursive(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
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
        hash.update(path.relative(dir, full));
        hash.update(fs.readFileSync(full));
      }
    }
  }
  walk(dir);
  return hash.digest('hex').slice(0, 16);
}

console.log('1. Generating multi-res Relay icons, favicons, and splash artwork...');
generateIcon(ICON_PATH, path.join(ROOT, 'public'));

console.log('2. Staging application bundle (src, public, extension, scripts)...');
fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
copyRecursive(path.join(ROOT, 'src'), path.join(STAGE, 'src'));
copyRecursive(path.join(ROOT, 'public'), path.join(STAGE, 'public'));
copyRecursive(path.join(ROOT, 'extension'), path.join(STAGE, 'extension'));
fs.mkdirSync(path.join(STAGE, 'scripts'), { recursive: true });
fs.copyFileSync(
  path.join(ROOT, 'scripts', 'register-mcp.mjs'),
  path.join(STAGE, 'scripts', 'register-mcp.mjs')
);
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(STAGE, 'package.json'));
fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(STAGE, 'README.md'));

const buildHash = hashDirectory(STAGE);
fs.writeFileSync(VERSION_TXT, buildHash, 'utf8');

console.log(`3. Compressing embedded payload (build ${buildHash})...`);
if (fs.existsSync(PAYLOAD_ZIP)) fs.unlinkSync(PAYLOAD_ZIP);
execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${STAGE}', '${PAYLOAD_ZIP}')`,
  ],
  { stdio: 'inherit' }
);

if (!fs.existsSync(CSC_PATH)) {
  throw new Error(`Windows C# compiler not found at ${CSC_PATH}`);
}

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
    `/reference:${path.join(NET_REF_DIR, 'System.Windows.Forms.dll')}`,
    `/reference:${path.join(NET_REF_DIR, 'System.Drawing.dll')}`,
    `/reference:${path.join(NET_REF_DIR, 'System.IO.Compression.dll')}`,
    `/reference:${path.join(NET_REF_DIR, 'System.IO.Compression.FileSystem.dll')}`,
    CS_APP_PATH,
  ],
  { stdio: 'inherit' }
);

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
    `/reference:${path.join(NET_REF_DIR, 'System.Windows.Forms.dll')}`,
    `/reference:${path.join(NET_REF_DIR, 'System.Drawing.dll')}`,
    `/reference:${path.join(NET_REF_DIR, 'System.IO.Compression.dll')}`,
    `/reference:${path.join(NET_REF_DIR, 'System.IO.Compression.FileSystem.dll')}`,
    `/reference:${path.join(NET_REF_DIR, 'Microsoft.CSharp.dll')}`,
    CS_SETUP_PATH,
  ],
  { stdio: 'inherit' }
);

// Clean up intermediate artifacts
fs.rmSync(STAGE, { recursive: true, force: true });
fs.rmSync(PAYLOAD_ZIP, { force: true });
fs.rmSync(VERSION_TXT, { force: true });

const appKb = (fs.statSync(OUT_APP_EXE).size / 1024).toFixed(1);
const setupKb = (fs.statSync(OUT_SETUP_EXE).size / 1024).toFixed(1);
console.log(`\nBuilt desktop app:      ${OUT_APP_EXE} (${appKb} KB)`);
console.log(`Built Windows setup:    ${OUT_SETUP_EXE} (${setupKb} KB)`);
