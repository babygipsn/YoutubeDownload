const ILLEGAL = /[<>:"/\\|?*\x00-\x1f\x7f]/g;
const INVISIBLE = new RegExp('[\\u200b-\\u200f\\u202a-\\u202e\\u2060\\ufeff]', 'g');
const RESERVED_WINDOWS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_STEM = 120;

function sanitize(value) {
  return String(value ?? '')
    .replace(ILLEGAL, '')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
}

/**
 * `Title [videoId] 1080p.mp4`, trimmed to something Windows, the downloads API and the user's
 * file manager all accept.
 */
export function buildFilename({ title, videoId, qualityLabel, container }) {
  const parts = [sanitize(title) || 'video'];
  if (videoId) parts.push(`[${sanitize(videoId)}]`);
  if (qualityLabel) parts.push(sanitize(qualityLabel));

  let stem = parts.filter(Boolean).join(' ');
  if (stem.length > MAX_STEM) stem = stem.slice(0, MAX_STEM).trim();
  if (RESERVED_WINDOWS.test(stem)) stem = `_${stem}`;
  if (!stem) stem = 'video';

  return `${stem}.${container}`;
}
