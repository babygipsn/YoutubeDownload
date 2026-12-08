import { MSG, TARGET, ERR, JobError } from '../lib/messages.js';
import { buildFilename } from '../lib/filename.js';
import { buildModel, planJob, toDisplayModel } from '../lib/formats.js';

/**
 * Orchestrator. It owns the format model and the download lifecycle.
 *
 * The player response itself is fetched by the content script and handed here: YouTube rejects
 * requests carrying an `Origin: chrome-extension://…` header with a 403, so that one call has to
 * originate from the page. Everything after it — the stream table, the plan, the job — stays in
 * the extension, and the content script only ever renders labels and sizes.
 */

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const MODEL_TTL_MS = 25 * 60 * 1000;

/** videoId -> { model, fetchedAt } */
const models = new Map();
/** jobId -> { tabId } while a job is in flight. */
const jobs = new Map();
/** downloadId -> blobUrl, so the object URL is released once Chrome is done with it. */
const pendingRevokes = new Map();

let creatingOffscreen = null;

/* ------------------------------------------------------------------ model */

function cacheModel(videoId, playerResponse) {
  const model = buildModel(playerResponse);
  models.set(videoId, { model, fetchedAt: Date.now() });
  // The map is only a cache; a handful of entries is plenty and keeps the worker cheap to revive.
  if (models.size > 8) models.delete(models.keys().next().value);
  return model;
}

/**
 * Returns the model for a video, asking the content script to fetch a fresh player response when
 * the cache is cold or stale. The service worker cannot make that request itself — see the file
 * header.
 */
async function getModel(videoId, tabId, { force = false } = {}) {
  const cached = models.get(videoId);
  if (!force && cached && Date.now() - cached.fetchedAt < MODEL_TTL_MS) return cached.model;
  if (tabId === undefined) throw new JobError(ERR.NO_DATA, 'no tab to fetch the player response');

  const reply = await chrome.tabs.sendMessage(tabId, { type: MSG.FETCH_PLAYER, videoId });
  if (!reply?.ok) throw new JobError(reply?.code ?? ERR.NO_STREAMS, reply?.detail ?? 'player fetch failed');
  return cacheModel(videoId, reply.response);
}

/* ------------------------------------------------------------------ offscreen */

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.BLOBS],
      justification: 'Downloads media streams and runs the WebAssembly muxer off the service worker.'
    })
    .catch((error) => {
      if (!String(error?.message ?? error).includes('Only a single offscreen')) throw error;
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  await creatingOffscreen;
}

/**
 * The offscreen document owns the blob URLs Chrome is still reading from, so it must outlive the
 * job that produced them — closing it early would kill the download mid-write.
 */
const CONNECTION_ERRORS = ['Receiving end does not exist', 'message port closed', 'No matching signature'];

/**
 * `createDocument()` resolves once the document exists, not once its module script has run and
 * registered a message listener — so the first send after creation can legitimately find nobody
 * home. Retry briefly rather than failing the job on a startup race.
 */
async function sendToOffscreen(message, attempts = 12) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      const text = String(error?.message ?? error);
      if (!CONNECTION_ERRORS.some((needle) => text.includes(needle))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  throw new JobError(ERR.NETWORK, 'the offscreen document never started');
}

async function closeOffscreenIfIdle() {
  if (jobs.size > 0 || pendingRevokes.size > 0) return;
  if (!(await hasOffscreen())) return;
  await chrome.offscreen.closeDocument().catch(() => {});
}

/* ------------------------------------------------------------------ jobs */

function notifyTab(jobId, payload) {
  const job = jobs.get(jobId);
  if (!job) return;
  chrome.tabs.sendMessage(job.tabId, { jobId, ...payload }).catch(() => {
    jobs.delete(jobId);
  });
}

async function startJob(jobId, request, tabId) {
  jobs.set(jobId, { tabId });
  try {
    const model = await getModel(request.videoId, tabId);
    const plan = planJob(model, request.container, request.qualityId);
    if (!plan) throw new JobError(ERR.NO_STREAMS, 'nothing matched that choice');

    await ensureOffscreen();
    await sendToOffscreen({
      target: TARGET.OFFSCREEN,
      type: MSG.RUN_JOB,
      jobId,
      job: {
        container: plan.container,
        video: plan.video,
        audio: plan.audio,
        qualityLabel: plan.qualityLabel,
        meta: {
          videoId: model.videoId,
          title: model.title,
          author: model.author,
          durationSec: model.durationSec
        }
      }
    });
  } catch (error) {
    console.error('[ytdl] job could not start', error);
    notifyTab(jobId, {
      type: MSG.JOB_ERROR,
      code: error instanceof JobError ? error.code : ERR.NETWORK,
      detail: String(error?.message ?? error)
    });
    jobs.delete(jobId);
    await closeOffscreenIfIdle();
  }
}

async function deliver(jobId, payload) {
  const { blobUrl, container, qualityLabel, meta } = payload;
  const filename = buildFilename({ title: meta.title, videoId: meta.videoId, qualityLabel, container });

  try {
    const downloadId = await chrome.downloads.download({
      url: blobUrl,
      filename,
      conflictAction: 'uniquify',
      saveAs: false
    });
    pendingRevokes.set(downloadId, blobUrl);
    notifyTab(jobId, { type: MSG.JOB_DONE, filename });
  } catch (error) {
    console.error('[ytdl] handing the file to the downloads API failed', error);
    notifyTab(jobId, { type: MSG.JOB_ERROR, code: ERR.NETWORK, detail: String(error?.message ?? error) });
    revoke(blobUrl);
  } finally {
    jobs.delete(jobId);
    await closeOffscreenIfIdle();
  }
}

function revoke(blobUrl) {
  chrome.runtime.sendMessage({ target: TARGET.OFFSCREEN, type: MSG.REVOKE, blobUrl }).catch(() => {});
}

chrome.downloads.onChanged.addListener(async (delta) => {
  const blobUrl = pendingRevokes.get(delta.id);
  if (!blobUrl) return;
  const state = delta.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;

  pendingRevokes.delete(delta.id);
  // The offscreen document owns the object URL, so only it can release it.
  if (await hasOffscreen()) revoke(blobUrl);
  await closeOffscreenIfIdle();
});

/* ------------------------------------------------------------------ routing */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== TARGET.BACKGROUND) return false;

  switch (message.type) {
    case MSG.GET_MODEL:
      // The content script already did the fetch, so this is pure parsing.
      try {
        const model = cacheModel(message.videoId, message.playerResponse);
        sendResponse({ ok: true, display: toDisplayModel(model) });
      } catch (error) {
        sendResponse({
          ok: false,
          code: error instanceof JobError ? error.code : ERR.NETWORK,
          detail: String(error?.message ?? error)
        });
      }
      return false;

    case MSG.START_JOB:
      startJob(message.jobId, message.request, sender.tab?.id);
      sendResponse({ ok: true });
      return false;

    case MSG.CANCEL_JOB:
      chrome.runtime
        .sendMessage({ target: TARGET.OFFSCREEN, type: MSG.ABORT_JOB, jobId: message.jobId })
        .catch(() => {});
      jobs.delete(message.jobId);
      closeOffscreenIfIdle();
      sendResponse({ ok: true });
      return false;

    case MSG.REFRESH_URL:
      getModel(message.videoId, jobs.get(message.jobId)?.tabId, { force: true })
        .then((model) => {
          const streams = [...model.audio, ...model.qualities.flatMap((q) => [...q.byCodec.values()])];
          sendResponse({ url: streams.find((stream) => stream.itag === message.itag)?.url ?? '' });
        })
        .catch(() => sendResponse({ url: '' }));
      return true;

    case MSG.JOB_PROGRESS:
      notifyTab(message.jobId, { type: MSG.JOB_PROGRESS, phase: message.phase, ratio: message.ratio });
      return false;

    case MSG.JOB_ERROR:
      notifyTab(message.jobId, { type: MSG.JOB_ERROR, code: message.code, detail: message.detail });
      jobs.delete(message.jobId);
      closeOffscreenIfIdle();
      return false;

    case MSG.DELIVER:
      deliver(message.jobId, message.payload);
      return false;

    default:
      return false;
  }
});
