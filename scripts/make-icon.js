#!/usr/bin/env node
/**
 * make-icon.js -- Generate assets/app-icon.ico and assets/icon-preview.png (zero dependencies).
 * Usage: node scripts/make-icon.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ------------------------------------------------------------------ PNG encoder

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodePNG(w, h, rgba) {
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ------------------------------------------------------------------ Geometry

const mix = (a, b, t) => a + (b - a) * t;

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) {
    const cx = Math.min(Math.max(x, x0 + r), x1 - r);
    const cy = Math.min(Math.max(y, y0 + r), y1 - r);
    const dx = x - cx, dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  }
  if (x >= x0 + r && x <= x1 - r) return true;
  if (y >= y0 + r && y <= y1 - r) return true;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function insideTriangle(x, y, ax, ay, bx, by, cx, cy) {
  const s = (px, py, qx, qy, rx, ry) => (px - rx) * (qy - ry) - (qx - rx) * (py - ry);
  const d1 = s(x, y, ax, ay, bx, by);
  const d2 = s(x, y, bx, by, cx, cy);
  const d3 = s(x, y, cx, cy, ax, ay);
  const neg = (d1 < 0) || (d2 < 0) || (d3 < 0);
  const pos = (d1 > 0) || (d2 > 0) || (d3 > 0);
  return !(neg && pos);
}

function insideGlyph(x, y, size) {
  if (size >= 48) {
    if (insideRoundRect(x, y, 0.185, 0.320, 0.605, 0.430, 0.030)) return true;
    if (insideTriangle(x, y, 0.560, 0.245, 0.815, 0.375, 0.560, 0.505)) return true;
    if (insideRoundRect(x, y, 0.395, 0.570, 0.815, 0.680, 0.030)) return true;
    if (insideTriangle(x, y, 0.440, 0.495, 0.185, 0.625, 0.440, 0.755)) return true;
    return false;
  }
  if (insideRoundRect(x, y, 0.175, 0.430, 0.825, 0.570, 0.020)) return true;
  if (insideTriangle(x, y, 0.350, 0.175, 0.350, 0.825, 0.055, 0.500)) return true;
  if (insideTriangle(x, y, 0.650, 0.175, 0.650, 0.825, 0.945, 0.500)) return true;
  return false;
}

function renderRGBA(size) {
  const SS = 4;
  const out = Buffer.alloc(size * size * 4);
  const n = SS * SS;
  const radius = size <= 24 ? 0.135 : 0.205;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bg = 0, fg = 0, r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          if (!insideRoundRect(x, y, 0.015, 0.015, 0.985, 0.985, radius)) continue;
          bg++;
          const t = Math.min(1, Math.max(0, (y - 0.05) / 0.9));
          r += mix(0x38, 0x0E, t);
          g += mix(0x9B, 0x4B, t);
          b += mix(0xFF, 0xC4, t);
          if (insideGlyph(x, y, size)) fg++;
        }
      }
      let R = bg ? r / bg : 0, G = bg ? g / bg : 0, B = bg ? b / bg : 0;
      const f = bg ? fg / bg : 0;
      R = mix(R, 255, f); G = mix(G, 255, f); B = mix(B, 255, f);
      const i = (py * size + px) * 4;
      out[i] = Math.round(R);
      out[i + 1] = Math.round(G);
      out[i + 2] = Math.round(B);
      out[i + 3] = Math.round(255 * bg / n);
    }
  }
  return out;
}

// ------------------------------------------------------------------ ICO builder

function buildICO(sizes) {
  const images = sizes.map((s) => ({ size: s, png: encodePNG(s, s, renderRGBA(s)) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + 16 * images.length;
  for (const img of images) {
    const e = Buffer.alloc(16);
    e[0] = img.size >= 256 ? 0 : img.size;
    e[1] = img.size >= 256 ? 0 : img.size;
    e[2] = 0;
    e[3] = 0;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(img.png.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += img.png.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.png)]);
}

// ------------------------------------------------------------------ Preview

function paste(dst, dw, dh, src, sw, sh, ox, oy) {
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const si = (y * sw + x) * 4;
      const a = src[si + 3] / 255;
      if (a <= 0) continue;
      const dx = ox + x, dy = oy + y;
      if (dx < 0 || dy < 0 || dx >= dw || dy >= dh) continue;
      const di = (dy * dw + dx) * 4;
      dst[di] = Math.round(mix(dst[di], src[si], a));
      dst[di + 1] = Math.round(mix(dst[di + 1], src[si + 1], a));
      dst[di + 2] = Math.round(mix(dst[di + 2], src[si + 2], a));
      dst[di + 3] = 255;
    }
  }
}

function buildPreview() {
  const W = 470, H = 330;
  const buf = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const dark = y > 300;
      const v = dark ? 0x20 : 0xF2;
      buf[i] = buf[i + 1] = buf[i + 2] = v;
      buf[i + 3] = 255;
    }
  }
  paste(buf, W, H, renderRGBA(256), 256, 256, 16, 22);
  paste(buf, W, H, renderRGBA(128), 128, 128, 300, 22);
  paste(buf, W, H, renderRGBA(64), 64, 64, 300, 160);
  paste(buf, W, H, renderRGBA(48), 48, 48, 376, 160);
  paste(buf, W, H, renderRGBA(32), 32, 32, 300, 234);
  paste(buf, W, H, renderRGBA(16), 16, 16, 344, 250);
  paste(buf, W, H, renderRGBA(32), 32, 32, 380, 234);
  paste(buf, W, H, renderRGBA(16), 16, 16, 420, 234);
  return encodePNG(W, H, buf);
}

// ------------------------------------------------------------------ Main

const assetsDir = path.resolve(__dirname, '..', 'assets');
fs.mkdirSync(assetsDir, { recursive: true });
const ico = buildICO([16, 32, 48, 64, 128, 256]);
fs.writeFileSync(path.join(assetsDir, 'app-icon.ico'), ico);
fs.writeFileSync(path.join(assetsDir, 'icon-preview.png'), buildPreview());
console.log(`Generated assets/app-icon.ico (${ico.length} bytes, 6 sizes) and assets/icon-preview.png`);
