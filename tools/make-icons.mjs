#!/usr/bin/env node
/**
 * Generates the extension icons without any image dependency.
 *
 * Everything is drawn analytically at 4x and box-filtered down, which gives clean edges at 16px
 * where a naive rasteriser would alias badly.
 *
 * Usage: node tools/make-icons.mjs
 */

import { deflateSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIZES = [16, 32, 48, 128];
const SUPERSAMPLE = 4;
const BACKGROUND = [204, 0, 0, 255];
const GLYPH = [255, 255, 255, 255];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const iconDir = resolve(root, 'extension', 'icons');

function insideRoundedSquare(x, y, radius) {
  if (x >= radius && x <= 1 - radius) return y >= 0 && y <= 1;
  if (y >= radius && y <= 1 - radius) return x >= 0 && x <= 1;
  const cx = x < 0.5 ? radius : 1 - radius;
  const cy = y < 0.5 ? radius : 1 - radius;
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

function insideGlyph(x, y) {
  const shaft = x >= 0.43 && x <= 0.57 && y >= 0.2 && y <= 0.5;
  const headHalf = 0.24 * (1 - (y - 0.5) / 0.22);
  const head = y >= 0.5 && y <= 0.72 && Math.abs(x - 0.5) <= headHalf;
  const tray = y >= 0.78 && y <= 0.86 && x >= 0.24 && x <= 0.76;
  return shaft || head || tray;
}

function sample(x, y) {
  if (!insideRoundedSquare(x, y, 0.22)) return [0, 0, 0, 0];
  return insideGlyph(x, y) ? GLYPH : BACKGROUND;
}

function render(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const step = 1 / (size * SUPERSAMPLE);

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const x = (px * SUPERSAMPLE + sx + 0.5) * step;
          const y = (py * SUPERSAMPLE + sy + 0.5) * step;
          const [sr, sg, sb, sa] = sample(x, y);
          const weight = sa / 255;
          r += sr * weight;
          g += sg * weight;
          b += sb * weight;
          a += sa;
        }
      }

      const samples = SUPERSAMPLE * SUPERSAMPLE;
      const alpha = a / samples;
      const coverage = alpha / 255 || 1;
      const offset = (py * size + px) * 4;
      pixels[offset] = Math.round(r / samples / coverage);
      pixels[offset + 1] = Math.round(g / samples / coverage);
      pixels[offset + 2] = Math.round(b / samples / coverage);
      pixels[offset + 3] = Math.round(alpha);
    }
  }
  return pixels;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

await mkdir(iconDir, { recursive: true });
for (const size of SIZES) {
  const png = encodePng(size, render(size));
  await writeFile(resolve(iconDir, `${size}.png`), png);
  process.stdout.write(`wrote extension/icons/${size}.png (${png.length} bytes)\n`);
}
