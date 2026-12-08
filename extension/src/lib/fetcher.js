import { ERR, JobError } from './messages.js';

/**
 * Ranged downloader for googlevideo streams.
 *
 * Requests are issued strictly one at a time, and that is not a simplification to be optimised
 * away later: googlevideo rejects overlapping range requests on the same URL. Firing nine 4 MB
 * ranges in parallel returns HTTP 403 for eight of them; the identical sequence run sequentially
 * downloads the whole file. Concurrency here buys nothing anyway, since the server paces a single
 * connection faster than the chunk loop can consume it.
 *
 * Two other server limits shape the constants below: a single request may not span more than
 * ~12 MB, and a URL that has served its quota starts refusing everything, at which point only a
 * freshly resolved URL will do.
 */

const CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_ATTEMPTS = 4;
const MAX_REFRESHES = 8;

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true }
    );
  });
}

function totalFromUrl(url) {
  try {
    const clen = Number(new URL(url).searchParams.get('clen'));
    return Number.isFinite(clen) && clen > 0 ? clen : 0;
  } catch {
    return 0;
  }
}

async function request(state, range) {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const response = await fetch(state.url, {
        signal: state.signal,
        credentials: 'omit',
        cache: 'no-store',
        headers: { range }
      });

      // A 403 means this URL is spent or expired rather than that the video is unavailable, so
      // resolve a fresh one and retry the same range from the same offset.
      if (response.status === 403 && state.refreshUrl && state.refreshes < MAX_REFRESHES) {
        state.refreshes += 1;
        state.url = await state.refreshUrl();
        attempt = 0;
        continue;
      }
      if (response.status !== 200 && response.status !== 206) {
        throw new JobError(ERR.NETWORK, `HTTP ${response.status}`);
      }
      return response;
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      if (attempt >= MAX_ATTEMPTS) {
        throw error instanceof JobError ? error : new JobError(ERR.NETWORK, String(error.message ?? error));
      }
      await delay(400 * 2 ** (attempt - 1), state.signal);
    }
  }
}

async function fetchRange(state, start, end) {
  const response = await request(state, `bytes=${start}-${end}`);
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength === 0) throw new JobError(ERR.NETWORK, 'empty range response');
  return buffer;
}

async function downloadWhole(state, onProgress) {
  // googlevideo rejects range-less requests outright, so even this fallback asks for a range.
  const response = await request(state, 'bytes=0-');
  const chunks = [];
  let received = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress?.(received, 0);
  }
  return { chunks, bytes: received };
}

/**
 * Downloads a stream as an ordered list of Uint8Array chunks.
 *
 * The chunks are deliberately left unconcatenated: the caller feeds them into the ffmpeg worker
 * one at a time and drops each reference as it goes, so the process never holds two full copies
 * of a multi-hundred-megabyte track.
 *
 * @returns {Promise<{chunks: Uint8Array[], bytes: number}>}
 */
export async function downloadStream(url, options = {}) {
  const { totalBytes = 0, signal, onProgress, refreshUrl } = options;
  const state = { url, signal, refreshUrl, refreshes: 0 };
  const total = totalBytes || totalFromUrl(url);

  if (!total) return downloadWhole(state, onProgress);

  const chunks = [];
  let received = 0;

  for (let start = 0; start < total; start += CHUNK_SIZE) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const end = Math.min(start + CHUNK_SIZE, total) - 1;
    const buffer = await fetchRange(state, start, end);
    chunks.push(buffer);
    received += buffer.byteLength;
    onProgress?.(received, total);
  }

  return { chunks, bytes: received };
}
