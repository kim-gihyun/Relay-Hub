import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// Generates crisp multi-resolution RGBA PNGs, ICO (32/64/128), and SVG icon
// featuring Relay's obsidian squircle, platinum-silver starlight orbital ring,
// and three glowing jewel agent orbs (Claude terracotta, Codex jade, Gemini sapphire).

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

export function renderIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = size / 64;
  const cx = (size - 1) * 0.5;
  const cy = (size - 1) * 0.5;

  const ringR = 19.5 * s;
  const nodes = [
    { x: cx, y: cy - ringR, color: [77, 136, 242] }, // Gemini sapphire
    { x: cx + ringR * 0.866, y: cy + ringR * 0.5, color: [25, 169, 130] }, // Codex jade
    { x: cx - ringR * 0.866, y: cy + ringR * 0.5, color: [216, 116, 80] }, // Claude terracotta
  ];

  const stars = [];
  for (let i = 0; i < 48; i += 1) {
    const a = (i / 48) * Math.PI * 2 + (i % 3) * 0.08;
    const r = ringR + (((i * 7) % 9) - 4) * s;
    stars.push({
      x: cx + Math.cos(a) * r,
      y: cy + Math.sin(a) * r,
      bright: i % 5 === 0 ? 1.0 : 0.48,
    });
  }

  const cornerR = 14.5 * s;
  const rimInner = -1.3 * s;
  const rimOuter = 0.25 * s;
  const ringVar = 13.0 * s * s;
  const starCut = 3.4 * s;
  const starVar = 1.65 * s * s;
  const nodeCut = 7.8 * s;
  const nodeCoreVar = 5.8 * s * s;
  const nodeHotVar = 1.45 * s * s;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);

      const qx = Math.max(Math.abs(dx) - (cx - cornerR), 0);
      const qy = Math.max(Math.abs(dy) - (cy - cornerR), 0);
      const sdf = Math.hypot(qx, qy) - cornerR;
      const maskAlpha = Math.max(0, Math.min(1, 0.5 - sdf));
      if (maskAlpha <= 0) continue;

      const bgGlow = Math.max(0, 1 - dist / (34 * s));
      let r = 18 + bgGlow * 16;
      let g = 19 + bgGlow * 17;
      let b = 22 + bgGlow * 20;

      if (sdf > rimInner && sdf < rimOuter) {
        r += 46;
        g += 48;
        b += 54;
      }

      const ringDist = Math.abs(dist - ringR);
      const ringHalo = Math.exp(-(ringDist * ringDist) / ringVar);
      r += ringHalo * 124;
      g += ringHalo * 128;
      b += ringHalo * 138;

      for (let i = 0; i < stars.length; i += 1) {
        const st = stars[i];
        const sdx = x - st.x;
        const sdy = y - st.y;
        const sd2 = sdx * sdx + sdy * sdy;
        if (sd2 < starCut * starCut) {
          const glow = Math.exp(-sd2 / starVar) * st.bright;
          r += glow * 228;
          g += glow * 228;
          b += glow * 234;
        }
      }

      for (let i = 0; i < nodes.length; i += 1) {
        const n = nodes[i];
        const ndx = x - n.x;
        const ndy = y - n.y;
        const nd2 = ndx * ndx + ndy * ndy;
        if (nd2 < nodeCut * nodeCut) {
          const core = Math.exp(-nd2 / nodeCoreVar);
          const hot = Math.exp(-nd2 / nodeHotVar);
          r += core * n.color[0] + hot * 122;
          g += core * n.color[1] + hot * 122;
          b += core * n.color[2] + hot * 122;
        }
      }

      const idx = (y * size + x) * 4;
      rgba[idx + 0] = clampByte(r);
      rgba[idx + 1] = clampByte(g);
      rgba[idx + 2] = clampByte(b);
      rgba[idx + 3] = clampByte(maskAlpha * 255);
    }
  }

  return encodePng(size, size, rgba);
}

function buildMultiResIco(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirBuffers = [];
  let offset = 6 + count * 16;
  for (const { size, png } of pngEntries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirBuffers.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirBuffers, ...pngEntries.map((e) => e.png)]);
}

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <radialGradient id="bg" cx="50%" cy="50%" r="55%">
      <stop offset="0%" stop-color="#23252c"/>
      <stop offset="100%" stop-color="#121317"/>
    </radialGradient>
    <filter id="glow" x="-40%" y="-40%" width="180%" height="180%">
      <feGaussianBlur stdDeviation="1.8" result="b"/>
      <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="14" fill="url(#bg)" stroke="#444854" stroke-width="1.2"/>
  <circle cx="32" cy="32" r="19.5" fill="none" stroke="#c8cdd8" stroke-opacity="0.45" stroke-width="1.5"/>
  <circle cx="32" cy="32" r="19.5" fill="none" stroke="#ffffff" stroke-opacity="0.6" stroke-width="1.2" stroke-dasharray="1.2 4.8" stroke-linecap="round"/>
  <circle cx="32" cy="12.5" r="4.2" fill="#4d88f2" filter="url(#glow)"/>
  <circle cx="48.9" cy="41.8" r="4.2" fill="#19a982" filter="url(#glow)"/>
  <circle cx="15.1" cy="41.8" r="4.2" fill="#d87450" filter="url(#glow)"/>
  <circle cx="32" cy="12.5" r="1.5" fill="#ffffff" fill-opacity="0.75"/>
  <circle cx="48.9" cy="41.8" r="1.5" fill="#ffffff" fill-opacity="0.75"/>
  <circle cx="15.1" cy="41.8" r="1.5" fill="#ffffff" fill-opacity="0.75"/>
</svg>
`;

export function generateIcon(outIcoPath, publicDir = null) {
  const png32 = renderIconPng(32);
  const png64 = renderIconPng(64);
  const png128 = renderIconPng(128);
  const png256 = renderIconPng(256);

  const icoBuf = buildMultiResIco([
    { size: 32, png: png32 },
    { size: 64, png: png64 },
    { size: 128, png: png128 },
  ]);

  fs.mkdirSync(path.dirname(outIcoPath), { recursive: true });
  fs.writeFileSync(outIcoPath, icoBuf);

  // Also save high-res 256px PNG next to .ico for the native high-DPI splash screen
  const splashPngPath = path.join(path.dirname(outIcoPath), 'relay-icon-256.png');
  fs.writeFileSync(splashPngPath, png256);

  if (publicDir) {
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'favicon.ico'), icoBuf);
    fs.writeFileSync(path.join(publicDir, 'icon-192.png'), renderIconPng(192));
    fs.writeFileSync(path.join(publicDir, 'icon-256.png'), png256);
    fs.writeFileSync(path.join(publicDir, 'icon.svg'), ICON_SVG, 'utf8');
  }

  return { icoPath: outIcoPath, splashPngPath };
}
