import { MSG, TARGET, PHASE, ERR, JobError } from '../lib/messages.js';
import { downloadStream } from '../lib/fetcher.js';
import { buildFfmpegJob } from '../lib/ffmpeg-jobs.js';

/**
 * The working end of the extension: pulls the media down, drives ffmpeg and hands a finished blob
 * back to the service worker.
 *
 * It runs in an offscreen document because a service worker is torn down while idle, which a
 * ten-minute 4K download would not survive, and because ffmpeg.wasm wants a real page to host its
 * worker.
 */

const CORE_URL = chrome.runtime.getURL('vendor/ffmpeg-core.js');
const WASM_URL = chrome.runtime.getURL('vendor/ffmpeg-core.wasm');

const activeJobs = new Map();

/* ------------------------------------------------------------------ ffmpeg worker */

class FfmpegWorker {
  #worker;
  #pending = new Map();
  #nextId = 1;
  #onProgress;

  constructor(onProgress) {
    this.#onProgress = onProgress;
    this.#worker = new Worker(chrome.runtime.getURL('src/offscreen/ffmpeg-worker.js'));

    this.#worker.onmessage = (event) => {
      const message = event.data;
      if (message.type === 'progress') {
        this.#onProgress?.(message.ratio);
        return;
      }
      const entry = this.#pending.get(message.id);
      if (!entry) return;
      this.#pending.delete(message.id);
      if (message.type === 'error') entry.reject(new Error(message.error));
      else entry.resolve(message);
    };

    this.#worker.onerror = (event) => {
      const error = new Error(event.message || 'ffmpeg worker crashed');
      for (const entry of this.#pending.values()) entry.reject(error);
      this.#pending.clear();
    };
  }

  #call(payload, transfer = []) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#worker.postMessage({ ...payload, id }, transfer);
    });
  }

  init() {
    return this.#call({ type: 'init', coreUrl: CORE_URL, wasmUrl: WASM_URL });
  }

  writeChunk(name, chunk) {
    // The buffer is transferred, not copied, so the view's own offsets have to travel with it.
    return this.#call(
      { type: 'write', name, chunk: chunk.buffer, byteOffset: chunk.byteOffset, byteLength: chunk.byteLength },
      [chunk.buffer]
    );
  }

  run(args) {
    return this.#call({ type: 'run', args });
  }

  async read(name, cleanup) {
    return (await this.#call({ type: 'read', name, cleanup })).data;
  }

  terminate() {
    this.#worker.terminate();
    this.#pending.clear();
  }
}

/* ------------------------------------------------------------------ pipeline */

function report(jobId, phase, ratio) {
  chrome.runtime
    .sendMessage({ target: TARGET.BACKGROUND, type: MSG.JOB_PROGRESS, jobId, phase, ratio })
    .catch(() => {});
}

async function refreshUrl(jobId, videoId, itag) {
  const response = await chrome.runtime.sendMessage({
    target: TARGET.BACKGROUND,
    type: MSG.REFRESH_URL,
    jobId,
    videoId,
    itag
  });
  if (!response?.url) throw new JobError(ERR.NETWORK, 'could not refresh an expired stream URL');
  return response.url;
}

function fetchTrack(jobId, stream, videoId, phase, signal) {
  return downloadStream(stream.url, {
    totalBytes: stream.sizeBytes,
    signal,
    refreshUrl: () => refreshUrl(jobId, videoId, stream.itag),
    onProgress: (received, total) => report(jobId, phase, total ? received / total : 0)
  });
}

/** Moves chunks into MEMFS one at a time, releasing each JS reference as it goes. */
async function feed(worker, name, chunks) {
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    chunks[i] = null;
    if (chunk) await worker.writeChunk(name, chunk);
  }
}

function phaseFor(job) {
  if (job.container === 'mp3') return PHASE.ENCODING;
  if (job.container === 'ogg' && job.audio?.codec !== 'opus') return PHASE.ENCODING;
  return PHASE.MUXING;
}

async function runJob(jobId, job) {
  const controller = new AbortController();
  const entry = { controller, worker: null };
  activeJobs.set(jobId, entry);
  const { signal } = controller;

  report(jobId, PHASE.PREPARING, 0);

  const recipe = buildFfmpegJob(job, job.meta);
  const videoInput = recipe.inputs.find((input) => input.role === 'video');
  const audioInput = recipe.inputs.find((input) => input.role === 'audio');

  const tracks = [];
  if (videoInput) {
    tracks.push([videoInput.name, await fetchTrack(jobId, job.video, job.meta.videoId, PHASE.VIDEO, signal)]);
  }
  if (audioInput) {
    const source = job.audio ?? job.video;
    tracks.push([audioInput.name, await fetchTrack(jobId, source, job.meta.videoId, PHASE.AUDIO, signal)]);
  }
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

  const phase = phaseFor(job);
  const worker = new FfmpegWorker((ratio) => report(jobId, phase, ratio));
  entry.worker = worker;

  try {
    await worker.init();
    report(jobId, phase, 0);

    for (const [name, track] of tracks) await feed(worker, name, track.chunks);
    tracks.length = 0;

    await worker.run(recipe.args);
    const data = await worker.read(recipe.output, recipe.inputs.map((input) => input.name));

    report(jobId, PHASE.SAVING, 1);

    // Free the wasm heap before allocating the blob, so peak memory is one copy, not two.
    worker.terminate();
    entry.worker = null;

    const blobUrl = URL.createObjectURL(new Blob([data], { type: recipe.mime }));
    await chrome.runtime.sendMessage({
      target: TARGET.BACKGROUND,
      type: MSG.DELIVER,
      jobId,
      payload: { blobUrl, container: job.container, qualityLabel: job.qualityLabel, meta: job.meta }
    });
  } finally {
    entry.worker?.terminate();
  }
}

function classify(error) {
  if (error instanceof JobError) return error.code;
  const text = String(error?.message ?? error).toLowerCase();
  if (text.includes('memory') || text.includes('allocation') || text.includes('abort')) return ERR.MEMORY;
  return ERR.NETWORK;
}

async function handleRun(jobId, job) {
  try {
    await runJob(jobId, job);
  } catch (error) {
    if (error?.name !== 'AbortError') {
      console.error('[ytdl] job failed', error);
      chrome.runtime
        .sendMessage({
          target: TARGET.BACKGROUND,
          type: MSG.JOB_ERROR,
          jobId,
          code: classify(error),
          detail: String(error?.message ?? error)
        })
        .catch(() => {});
    }
  } finally {
    activeJobs.delete(jobId);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== TARGET.OFFSCREEN) return false;

  switch (message.type) {
    case MSG.RUN_JOB:
      handleRun(message.jobId, message.job);
      sendResponse({ ok: true });
      return false;

    case MSG.ABORT_JOB: {
      const entry = activeJobs.get(message.jobId);
      entry?.controller.abort();
      entry?.worker?.terminate();
      activeJobs.delete(message.jobId);
      sendResponse({ ok: true });
      return false;
    }

    case MSG.REVOKE:
      URL.revokeObjectURL(message.blobUrl);
      sendResponse({ ok: true });
      return false;

    default:
      return false;
  }
});
