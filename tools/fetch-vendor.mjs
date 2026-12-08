#!/usr/bin/env node
/**
 * Vendors the ffmpeg.wasm core into extension/vendor/.
 *
 * MV3 forbids loading remote code, so the core cannot be pulled from a CDN at runtime — it has to
 * ship inside the extension. This script fetches the pinned npm tarball, checks it against the
 * registry's own integrity hash, records what it installed, and refuses to overwrite a previously
 * vendored copy whose hash has changed unless --force is passed.
 *
 * Usage: node tools/fetch-vendor.mjs [--force]
 */

import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE = '@ffmpeg/core';
const VERSION = '0.12.10';

const WANTED = [
  { entry: 'package/dist/umd/ffmpeg-core.js', out: 'ffmpeg-core.js' },
  { entry: 'package/dist/umd/ffmpeg-core.wasm', out: 'ffmpeg-core.wasm' }
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const vendorDir = resolve(root, 'extension', 'vendor');
const manifestPath = resolve(vendorDir, 'INTEGRITY.json');
const force = process.argv.includes('--force');

function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

/** Minimal ustar reader — enough for an npm tarball, which is always a flat ustar archive. */
function untar(buffer) {
  const files = new Map();
  let offset = 0;

  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;

    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeField = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeField, 8) || 0;
    const type = String.fromCharCode(header[156]);

    const start = offset + 512;
    if (type === '0' || type === '\0') files.set(name, buffer.subarray(start, start + size));

    offset = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

function integrityOf(buffer, algorithm) {
  return `${algorithm}-${createHash(algorithm).update(buffer).digest('base64')}`;
}

async function main() {
  log(`fetching ${PACKAGE}@${VERSION} metadata`);
  const metaResponse = await fetch(`https://registry.npmjs.org/${encodeURIComponent(PACKAGE)}/${VERSION}`);
  if (!metaResponse.ok) fail(`registry returned HTTP ${metaResponse.status}`);
  const meta = await metaResponse.json();

  const tarballUrl = meta?.dist?.tarball;
  const declaredIntegrity = meta?.dist?.integrity;
  if (!tarballUrl) fail('registry metadata has no tarball URL');

  log(`downloading ${tarballUrl}`);
  const tarResponse = await fetch(tarballUrl);
  if (!tarResponse.ok) fail(`tarball returned HTTP ${tarResponse.status}`);
  const tarball = Buffer.from(await tarResponse.arrayBuffer());

  if (declaredIntegrity) {
    const algorithm = declaredIntegrity.split('-')[0];
    const actual = integrityOf(tarball, algorithm);
    if (actual !== declaredIntegrity) fail(`integrity mismatch\n  expected ${declaredIntegrity}\n  actual   ${actual}`);
    log(`integrity ok (${declaredIntegrity.slice(0, 24)}…)`);
  } else {
    log('warning: registry did not declare an integrity hash');
  }

  const previous = existsSync(manifestPath) ? JSON.parse(await readFile(manifestPath, 'utf8')) : null;
  if (previous && previous.tarball !== declaredIntegrity && !force) {
    fail(
      `vendored copy was built from a different tarball (${previous.version}).\n` +
        '       re-run with --force if the change is intended.'
    );
  }

  const files = untar(gunzipSync(tarball));
  await mkdir(vendorDir, { recursive: true });

  const record = { package: PACKAGE, version: VERSION, tarball: declaredIntegrity ?? null, files: {} };

  for (const { entry, out } of WANTED) {
    const contents = files.get(entry);
    if (!contents) fail(`tarball is missing ${entry}`);
    const target = resolve(vendorDir, out);
    await writeFile(target, contents);
    record.files[out] = integrityOf(contents, 'sha256');
    log(`wrote extension/vendor/${out} (${(contents.length / 1024 / 1024).toFixed(1)} MB)`);
  }

  await writeFile(manifestPath, `${JSON.stringify(record, null, 2)}\n`);
  log('done — load extension/ as an unpacked extension');
}

main().catch((error) => fail(String(error?.stack ?? error)));
