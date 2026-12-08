import { ERR, JobError } from './messages.js';

/**
 * Resolves a video id to a player response that actually contains downloadable stream URLs.
 *
 * The web client no longer gets them: as of the current player it receives only a
 * `serverAbrStreamingUrl` and negotiates media over SABR, so there is nothing to fetch directly.
 * The mobile clients still return plain `url` fields per format — and, usefully, those URLs carry
 * no `n` throttle parameter and no `signatureCipher`, which is why this extension needs no
 * signature deciphering at all.
 *
 * Clients are tried in order and the first one that returns direct URLs wins.
 *
 * IMPORTANT: this module must run in the content script's isolated world, not in the service
 * worker or the offscreen document. YouTube answers 403 to any request carrying an
 * `Origin: chrome-extension://…` header, and that header cannot be suppressed from an extension
 * page. From a content script on youtube.com the call is same-origin, so no Origin is attached
 * and the request is indistinguishable from the page's own.
 */

const ENDPOINT = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

const CLIENTS = [
  {
    id: 5,
    context: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82'
    }
  },
  {
    id: 28,
    context: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.65.10',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      androidSdkVersion: 32,
      osName: 'Android',
      osVersion: '12'
    }
  },
  {
    id: 7,
    context: {
      clientName: 'TVHTML5',
      clientVersion: '7.20250219.14.00'
    }
  }
];

function hasDirectUrls(response) {
  const adaptive = response?.streamingData?.adaptiveFormats ?? [];
  const progressive = response?.streamingData?.formats ?? [];
  return [...adaptive, ...progressive].some((format) => Boolean(format.url));
}

async function callPlayer(client, videoId, language) {
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    headers: {
      'content-type': 'application/json',
      'x-youtube-client-name': String(client.id),
      'x-youtube-client-version': client.context.clientVersion
    },
    body: JSON.stringify({
      context: { client: { ...client.context, hl: language, gl: 'US' } },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true
    })
  });

  if (!response.ok) throw new JobError(ERR.NETWORK, `player HTTP ${response.status}`);
  return response.json();
}

/**
 * @returns {Promise<object>} a player response guaranteed to contain at least one direct URL
 */
export async function fetchPlayerResponse(videoId, language = 'en') {
  if (!/^[\w-]{5,20}$/.test(videoId ?? '')) throw new JobError(ERR.NOT_WATCH, 'bad video id');

  let lastStatus = null;
  let lastReason = '';

  for (const client of CLIENTS) {
    let response;
    try {
      response = await callPlayer(client, videoId, language);
    } catch (error) {
      if (error instanceof JobError && error.code === ERR.NETWORK) continue;
      throw error;
    }

    const status = response?.playabilityStatus?.status;
    if (status && status !== 'OK') {
      lastStatus = status;
      lastReason = response.playabilityStatus.reason ?? '';
      continue;
    }
    if (hasDirectUrls(response)) return response;
    lastStatus = lastStatus ?? 'SABR_ONLY';
  }

  if (lastStatus === 'LOGIN_REQUIRED' || lastStatus === 'AGE_VERIFICATION_REQUIRED') {
    throw new JobError(ERR.DRM, lastReason);
  }
  if (lastStatus === 'UNPLAYABLE' || lastStatus === 'ERROR') {
    throw new JobError(ERR.UNAVAILABLE, lastReason);
  }
  throw new JobError(ERR.NO_STREAMS, lastReason || 'no client returned direct stream URLs');
}
