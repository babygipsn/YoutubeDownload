import { ERR, JobError } from './messages.js';

const VIDEO_CODEC_PRIORITY = { avc1: 3, av01: 2, vp9: 1, vp8: 0 };

export const CONTAINERS = [
  { id: 'mp4', label: 'MP4', kind: 'video' },
  { id: 'mkv', label: 'MKV', kind: 'video' },
  { id: 'mp3', label: 'MP3', kind: 'audio' },
  { id: 'ogg', label: 'OGG', kind: 'audio' }
];

/** Above this, ffmpeg holds input and output in wasm's 32-bit address space at the same time. */
export const LARGE_JOB_BYTES = 1.2 * 1024 * 1024 * 1024;

function codecFamily(mimeType) {
  const match = /codecs="([^"]+)"/.exec(mimeType ?? '');
  if (!match) return 'unknown';
  const first = match[1].split(',')[0].trim().toLowerCase();
  if (first.startsWith('avc1') || first.startsWith('h264')) return 'avc1';
  if (first.startsWith('av01')) return 'av01';
  if (first.startsWith('vp9') || first.startsWith('vp09')) return 'vp9';
  if (first.startsWith('vp8')) return 'vp8';
  if (first.startsWith('mp4a')) return 'mp4a';
  if (first.startsWith('opus')) return 'opus';
  if (first.startsWith('vorbis')) return 'vorbis';
  return first.split('.')[0];
}

function containerOf(mimeType) {
  const match = /^(audio|video)\/([a-z0-9]+)/.exec(mimeType ?? '');
  return match ? match[2] : 'unknown';
}

function sizeOf(format, durationSec) {
  const declared = Number(format.contentLength);
  if (Number.isFinite(declared) && declared > 0) return declared;
  const bitrate = format.averageBitrate ?? format.bitrate;
  if (Number.isFinite(bitrate) && durationSec > 0) return Math.round((bitrate * durationSec) / 8);
  return 0;
}

function normalise(format, durationSec) {
  const mimeType = format.mimeType ?? '';
  return {
    itag: format.itag,
    kind: mimeType.startsWith('audio/') ? 'audio' : 'video',
    container: containerOf(mimeType),
    codec: codecFamily(mimeType),
    bitrate: format.bitrate ?? format.averageBitrate ?? 0,
    height: format.height ?? 0,
    fps: format.fps ?? 0,
    qualityLabel: format.qualityLabel || (format.height ? `${format.height}p` : ''),
    isDrc: Boolean(format.isDrc),
    isDefaultAudio: format.audioTrack ? Boolean(format.audioTrack.audioIsDefault) : true,
    sizeBytes: sizeOf(format, durationSec),
    url: format.url ?? ''
  };
}

function betterVideo(a, b) {
  if (!a) return b;
  return b.bitrate > a.bitrate ? b : a;
}

function betterAudio(a, b) {
  if (!a) return b;
  if (a.isDrc !== b.isDrc) return a.isDrc ? b : a;
  if (a.isDefaultAudio !== b.isDefaultAudio) return a.isDefaultAudio ? a : b;
  return b.bitrate > a.bitrate ? b : a;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/**
 * Turns a player response into the internal model: every usable stream, grouped and deduplicated.
 * Throws a JobError when the video cannot be downloaded at all.
 */
export function buildModel(response) {
  const details = response?.videoDetails;
  const streaming = response?.streamingData;
  if (!details || !streaming) throw new JobError(ERR.NO_DATA, 'player response has no streams');

  const durationSec = Number(details.lengthSeconds ?? 0);
  const streams = [...(streaming.adaptiveFormats ?? []), ...(streaming.formats ?? [])]
    .filter((format) => format.url)
    .map((format) => normalise(format, durationSec));

  if (streams.length === 0) throw new JobError(ERR.NO_STREAMS, 'no stream carried a url');
  if (details.isLive || details.isLiveNow) throw new JobError(ERR.LIVE, 'live stream');

  const video = streams.filter((stream) => stream.kind === 'video' && stream.height);
  const audio = streams.filter((stream) => stream.kind === 'audio');
  if (video.length === 0 && audio.length === 0) throw new JobError(ERR.NO_DATA, 'no usable tracks');

  const byLabel = new Map();
  for (const stream of video) {
    const bucket = byLabel.get(stream.qualityLabel) ?? { label: stream.qualityLabel, height: 0, fps: 0, byCodec: new Map() };
    bucket.byCodec.set(stream.codec, betterVideo(bucket.byCodec.get(stream.codec), stream));
    bucket.height = Math.max(bucket.height, stream.height);
    bucket.fps = Math.max(bucket.fps, stream.fps);
    byLabel.set(stream.qualityLabel, bucket);
  }

  const qualities = [...byLabel.values()].sort((a, b) => b.height - a.height || b.fps - a.fps);

  return {
    videoId: details.videoId ?? '',
    title: details.title ?? 'video',
    author: details.author ?? '',
    durationSec,
    qualities,
    audio
  };
}

function pickVideo(model, qualityId, container) {
  const bucket = model.qualities.find((quality) => quality.label === qualityId);
  if (!bucket) return null;
  const preference = container === 'mp4' ? ['avc1', 'av01', 'vp9', 'vp8'] : ['av01', 'vp9', 'avc1', 'vp8'];
  for (const codec of preference) {
    const match = bucket.byCodec.get(codec);
    if (match) return match;
  }
  return [...bucket.byCodec.values()].sort(
    (a, b) => (VIDEO_CODEC_PRIORITY[b.codec] ?? -1) - (VIDEO_CODEC_PRIORITY[a.codec] ?? -1)
  )[0] ?? null;
}

function pickAudio(model, container) {
  if (model.audio.length === 0) return null;
  const preference =
    container === 'ogg' ? ['opus', 'mp4a', 'vorbis'] : container === 'mp3' ? ['mp4a', 'opus'] : ['mp4a', 'opus', 'vorbis'];
  for (const codec of preference) {
    const match = model.audio.filter((stream) => stream.codec === codec).reduce(betterAudio, null);
    if (match) return match;
  }
  return model.audio.reduce(betterAudio, null);
}

/** Resolves a menu choice into the concrete streams the offscreen document will download. */
export function planJob(model, container, qualityId) {
  const spec = CONTAINERS.find((entry) => entry.id === container);
  if (!spec) return null;

  const audio = pickAudio(model, container);

  if (spec.kind === 'audio') {
    if (!audio) return null;
    return { container, video: null, audio, qualityLabel: '', estimatedBytes: audio.sizeBytes };
  }

  const video = pickVideo(model, qualityId, container);
  if (!video) return null;

  return {
    container,
    video,
    audio,
    qualityLabel: video.qualityLabel,
    estimatedBytes: video.sizeBytes + (audio?.sizeBytes ?? 0)
  };
}

/**
 * The stripped-down view the content script renders from. Stream URLs deliberately stay in the
 * extension: the page process never sees them.
 */
export function toDisplayModel(model) {
  const byContainer = {};

  for (const spec of CONTAINERS) {
    if (spec.kind === 'audio') {
      const plan = planJob(model, spec.id, null);
      byContainer[spec.id] = {
        qualities: [],
        estimatedBytes: plan?.estimatedBytes ?? 0,
        estimateText: formatBytes(plan?.estimatedBytes ?? 0),
        available: Boolean(plan)
      };
      continue;
    }

    const qualities = model.qualities
      .map((bucket) => {
        const plan = planJob(model, spec.id, bucket.label);
        if (!plan) return null;
        return {
          id: bucket.label,
          label: bucket.label,
          codec: plan.video.codec,
          estimatedBytes: plan.estimatedBytes,
          sizeText: formatBytes(plan.estimatedBytes),
          large: plan.estimatedBytes > LARGE_JOB_BYTES
        };
      })
      .filter(Boolean);

    byContainer[spec.id] = {
      qualities,
      estimatedBytes: qualities[0]?.estimatedBytes ?? 0,
      estimateText: qualities[0]?.sizeText ?? '—',
      available: qualities.length > 0
    };
  }

  return {
    videoId: model.videoId,
    title: model.title,
    author: model.author,
    durationSec: model.durationSec,
    containers: CONTAINERS,
    byContainer,
    largeThreshold: LARGE_JOB_BYTES
  };
}
