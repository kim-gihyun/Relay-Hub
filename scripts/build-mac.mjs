// Builds dist/RelayHub-Mac.dmg: Relay Hub.app with its own Node.js, for Apple silicon and Intel.
// Runs on a Mac with Apple's Command Line Tools:  node scripts/build-mac.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderIconPng } from './make-icon.mjs';
import { stageApp } from './stage-app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const WORK = path.join(DIST, '_mac');
const DMG = path.join(DIST, 'RelayHub-Mac.dmg');
const SWIFT = path.join(ROOT, 'launcher', 'mac', 'RelayHub.swift');

export const MIN_MACOS = '13.5'; // what Node.js 24 needs
// The Node.js inside the app. The checksums are those in nodejs.org's SHASUMS256.txt.
export const NODE_VERSION = '24.24.0';
const NODE_SHA256 = {
  arm64: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
  x64: '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
};

const run = (command, args) => execFileSync(command, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' }).trim();

/** The app icon in every size macOS asks for, put together by Apple's own tool. */
function makeIcon(out) {
  const set = path.join(WORK, 'RelayHub.iconset');
  fs.mkdirSync(set);
  for (const size of [16, 32, 128, 256, 512]) {
    fs.writeFileSync(path.join(set, `icon_${size}x${size}.png`), renderIconPng(size));
    fs.writeFileSync(path.join(set, `icon_${size}x${size}@2x.png`), renderIconPng(size * 2));
  }
  run('/usr/bin/iconutil', ['-c', 'icns', set, '-o', out]);
}

export function infoPlist(version, buildHash) {
  const folder = 'Agents you start in Relay Hub work with the files in the project folder you choose.';
  const text = {
    CFBundleDevelopmentRegion: 'en',
    CFBundleExecutable: 'RelayHub',
    CFBundleIconFile: 'RelayHub',
    CFBundleIdentifier: 'io.github.kim-gihyun.relay-hub',
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: 'Relay Hub',
    CFBundleDisplayName: 'Relay Hub',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    RelayBuild: buildHash,
    LSApplicationCategoryType: 'public.app-category.developer-tools',
    LSMinimumSystemVersion: MIN_MACOS,
    NSDesktopFolderUsageDescription: folder,
    NSDocumentsFolderUsageDescription: folder,
    NSDownloadsFolderUsageDescription: folder,
    NSRemovableVolumesUsageDescription: folder,
  };
  const lines = Object.entries(text).map(([key, value]) => `  <key>${key}</key>\n  <string>${value}</string>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${lines.join('\n')}
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
    <key>NSExceptionDomains</key>
    <dict>
      <key>127.0.0.1</key>
      <dict>
        <key>NSExceptionAllowsInsecureHTTPLoads</key>
        <true/>
      </dict>
    </dict>
  </dict>
</dict>
</plist>
`;
}

/** Downloads Node.js for one kind of Mac, checks it, and returns the unpacked folder. */
async function getNode(arch) {
  const name = `node-v${NODE_VERSION}-darwin-${arch}`;
  const res = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${name}.tar.gz`);
  if (!res.ok) throw new Error(`Node.js could not be downloaded: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  const actual = crypto.createHash('sha256').update(data).digest('hex');
  if (actual !== NODE_SHA256[arch]) throw new Error(`${name}.tar.gz has the wrong checksum: ${actual}`);
  const archive = path.join(WORK, `${name}.tar.gz`);
  fs.writeFileSync(archive, data);
  run('/usr/bin/tar', ['-xzf', archive, '-C', WORK, `${name}/bin/node`, `${name}/lib/node_modules/npm`, `${name}/LICENSE`]);
  return path.join(WORK, name);
}

function compile(target) {
  const out = path.join(WORK, `RelayHub-${target}`);
  const args = ['swiftc', '-O', '-swift-version', '5', '-parse-as-library', '-target', `${target}-apple-macos${MIN_MACOS}`, SWIFT, '-o', out];
  const res = spawnSync('/usr/bin/xcrun', args, { encoding: 'utf8' });
  process.stderr.write(res.stderr || '');
  if (res.status !== 0) throw new Error(`The Mac app does not compile for ${target}.`);
  // Such a method compiles, but macOS never calls it: links or downloads would silently do nothing.
  if (/nearly matches/.test(res.stderr)) throw new Error('A delegate method does not match its declaration (see the warning above).');
  return out;
}

/** hdiutil can fail for a moment while macOS still scans the new files. */
function makeDmg(folder) {
  const args = ['create', '-volname', 'Relay Hub', '-srcfolder', folder, '-fs', 'HFS+', '-format', 'ULFO', '-ov', DMG];
  for (const wait of [2, 4, 8, 16, 32, 0]) {
    const res = spawnSync('/usr/bin/hdiutil', args, { encoding: 'utf8' });
    if (res.status === 0) return;
    console.warn(`hdiutil: ${String(res.stderr).trim()}`);
    if (!wait) throw new Error('The disk image could not be made.');
    spawnSync('/bin/sync');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait * 1000);
  }
}

/** Checks the app the way people get it: from inside the finished disk image. */
function checkDmg() {
  const mount = path.join(WORK, 'mount');
  fs.mkdirSync(mount);
  run('/usr/bin/hdiutil', ['attach', DMG, '-nobrowse', '-readonly', '-mountpoint', mount]);
  try {
    const app = path.join(mount, 'Relay Hub.app');
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);
    for (const file of ['MacOS/RelayHub', 'Helpers/node']) {
      const archs = run('/usr/bin/lipo', ['-archs', path.join(app, 'Contents', file)]).split(' ').sort().join(' ');
      if (archs !== 'arm64 x86_64') throw new Error(`${file} is only for ${archs}.`);
    }
    if (fs.readlinkSync(path.join(mount, 'Applications')) !== '/Applications') throw new Error('The Applications link is missing.');
  } finally {
    run('/usr/bin/hdiutil', ['detach', mount, '-force']);
  }
}

async function build() {
  if (process.platform !== 'darwin') throw new Error('The Mac app can only be built on a Mac.');
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });

  const image = path.join(WORK, 'image');
  const app = path.join(image, 'Relay Hub.app');
  const contents = path.join(app, 'Contents');
  // Programs go in MacOS and Helpers, everything else in Resources: codesign insists on it.
  for (const dir of ['MacOS', 'Helpers', 'Resources']) fs.mkdirSync(path.join(contents, dir), { recursive: true });

  const { buildHash, skipped } = stageApp(path.join(contents, 'Resources', 'app'));
  if (skipped.length) console.log(`Left out: ${skipped.join(', ')}`);
  fs.writeFileSync(path.join(contents, 'Resources', 'app', '.relay-build-version'), buildHash);
  fs.writeFileSync(path.join(contents, 'Info.plist'), infoPlist(version, buildHash));
  fs.writeFileSync(path.join(contents, 'PkgInfo'), 'APPL????');
  makeIcon(path.join(contents, 'Resources', 'RelayHub.icns'));
  run('/usr/bin/plutil', ['-lint', path.join(contents, 'Info.plist')]);

  const [arm, intel] = await Promise.all([getNode('arm64'), getNode('x64')]);
  const node = path.join(contents, 'Helpers', 'node');
  const program = path.join(contents, 'MacOS', 'RelayHub');
  run('/usr/bin/lipo', ['-create', path.join(arm, 'bin', 'node'), path.join(intel, 'bin', 'node'), '-output', node]);
  run('/usr/bin/lipo', ['-create', compile('arm64'), compile('x86_64'), '-output', program]);
  run('/usr/bin/ditto', [path.join(arm, 'lib', 'node_modules', 'npm'), path.join(contents, 'Resources', 'npm')]);
  fs.copyFileSync(path.join(arm, 'LICENSE'), path.join(contents, 'Resources', 'Node.js LICENSE.txt'));
  fs.chmodSync(node, 0o755);
  fs.chmodSync(program, 0o755);

  // Apple silicon only runs signed programs. "-" signs without an Apple certificate, so macOS
  // still asks before the first start. From the inside out, and nothing may change afterwards.
  run('/usr/bin/xattr', ['-cr', app]);
  run('/usr/bin/codesign', ['--force', '--sign', '-', node]);
  run('/usr/bin/codesign', ['--force', '--sign', '-', app]);

  fs.symlinkSync('/Applications', path.join(image, 'Applications'));
  makeDmg(image);
  checkDmg();
  const size = (fs.statSync(DMG).size / 1024 / 1024).toFixed(0);
  console.log(`Built ${path.relative(ROOT, DMG)} (${size} MB, version ${version}, build ${buildHash})`);
  fs.rmSync(WORK, { recursive: true, force: true });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await build();
