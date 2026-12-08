/**
 * Owns everything the user sees: the pill in the watch-page action row and the dropdown behind
 * it. It never touches the network and never sees a stream URL — it asks the service worker for a
 * display model, and sends back the choice the user made.
 *
 * Two details are load-bearing against YouTube's own DOM behaviour:
 *  - the pill is *moved*, never rebuilt, when the action row re-renders, so an open menu and its
 *    listeners survive;
 *  - the menu is portaled to <body> and positioned fixed, because the action row sits inside
 *    containers that clip overflow and create their own stacking contexts.
 *
 * Set `localStorage['ytdl-debug'] = '1'` to trace lifecycle events in the console.
 */
(() => {
  'use strict';

  const TARGET_BACKGROUND = 'background';
  const MSG = {
    GET_MODEL: 'get-model',
    FETCH_PLAYER: 'fetch-player',
    START_JOB: 'start-job',
    CANCEL_JOB: 'cancel-job',
    JOB_PROGRESS: 'job-progress',
    JOB_DONE: 'job-done',
    JOB_ERROR: 'job-error'
  };
  const PHASE_LABELS = {
    preparing: 'phasePreparing',
    video: 'phaseVideo',
    audio: 'phaseAudio',
    muxing: 'phaseMuxing',
    encoding: 'phaseEncoding',
    saving: 'phaseSaving'
  };

  const MOUNT_SELECTORS = [
    'ytd-watch-metadata #top-level-buttons-computed',
    '#actions #top-level-buttons-computed',
    'ytd-menu-renderer #top-level-buttons-computed'
  ];

  const MENU_WIDTH = 320;

  /** Stamped onto the root so `#ytdl-root`'s dataset says which build a page is actually running. */
  const BUILD = '5';

  const ICON =
    '<svg class="ytdl-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M12 3a1 1 0 0 1 1 1v8.59l2.3-2.3a1 1 0 1 1 1.4 1.42l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 1 1 1.4-1.42l2.3 2.3V4a1 1 0 0 1 1-1z"/>' +
    '<path d="M4 15a1 1 0 0 1 1 1v2a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2a1 1 0 1 1 2 0v2a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-2a1 1 0 0 1 1-1z"/>' +
    '</svg>';

  const t = (key, fallback) => chrome.i18n.getMessage(key) || fallback;

  const escapeHtml = (value) =>
    String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

  let debugEnabled = false;
  try {
    debugEnabled = localStorage.getItem('ytdl-debug') === '1';
  } catch {
    // storage blocked; tracing stays off
  }
  const debug = (...args) => {
    if (debugEnabled) console.debug('[ytdl]', ...args);
  };

  const state = {
    videoId: null,
    display: null,
    loading: false,
    error: '',
    errorDetail: '',
    container: 'mp4',
    qualityId: null,
    open: false,
    jobId: null,
    root: null,
    menu: null
  };

  /* ---------------------------------------------------------------- mounting */

  function currentVideoId() {
    if (location.pathname === '/watch') return new URLSearchParams(location.search).get('v');
    const shorts = /^\/shorts\/([\w-]+)/.exec(location.pathname);
    return shorts ? shorts[1] : null;
  }

  function findMount() {
    for (const selector of MOUNT_SELECTORS) {
      const node = document.querySelector(selector);
      if (node) return node;
    }
    return null;
  }

  function buildRoot() {
    const root = document.createElement('div');
    root.id = 'ytdl-root';
    root.dataset.state = 'idle';
    root.dataset.build = BUILD;
    root.innerHTML =
      '<button id="ytdl-trigger" type="button" aria-haspopup="menu" aria-expanded="false">' +
      '<span class="ytdl-fill"></span>' +
      ICON +
      `<span class="ytdl-label">${t('buttonLabel', 'Download')}</span>` +
      '</button>';

    root.querySelector('#ytdl-trigger').addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      debug('trigger click', { open: state.open, jobId: state.jobId });
      if (state.jobId) {
        cancelJob();
        return;
      }
      state.error = '';
      state.errorDetail = '';
      toggleMenu(!state.open);
    });

    return root;
  }

  function buildMenu() {
    const menu = document.createElement('div');
    menu.id = 'ytdl-menu';
    menu.className = 'ytdl-menu';
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    menu.addEventListener('click', (event) => event.stopPropagation());
    return menu;
  }

  function teardown() {
    state.root?.remove();
    state.menu?.remove();
    state.root = null;
    state.menu = null;
    state.open = false;
  }

  function ensureButton() {
    if (!currentVideoId()) {
      if (state.root) debug('leaving watch page, removing pill');
      teardown();
      return;
    }

    const mount = findMount();
    if (!mount) return;

    if (!state.root?.isConnected) {
      state.root = buildRoot();
      mount.appendChild(state.root);
      debug('pill created');
    } else if (state.root.parentElement !== mount) {
      // Moving keeps the element identity, so listeners and any open menu survive the re-render.
      mount.appendChild(state.root);
      debug('pill moved to new action row');
    }

    if (!state.menu?.isConnected) {
      state.menu = buildMenu();
      document.body.appendChild(state.menu);
      if (state.open) {
        state.menu.hidden = false;
        renderMenu();
      }
      debug('menu portal created');
    }
  }

  /* ---------------------------------------------------------------- data */

  /**
   * The player request has to be issued from here rather than from the service worker: YouTube
   * answers 403 to anything carrying an `Origin: chrome-extension://…` header, and extension
   * pages cannot suppress that header. From the content script the call is same-origin.
   */
  let innertube = null;
  function getInnertube() {
    if (!innertube) innertube = import(chrome.runtime.getURL('src/lib/innertube.js'));
    return innertube;
  }

  function uiLanguage() {
    return (navigator.language || 'en').split('-')[0];
  }

  async function fetchPlayer(videoId) {
    const { fetchPlayerResponse } = await getInnertube();
    return fetchPlayerResponse(videoId, uiLanguage());
  }

  async function loadModel() {
    const videoId = currentVideoId();
    if (!videoId) return;

    state.videoId = videoId;
    state.loading = true;
    state.error = '';
    state.errorDetail = '';
    renderMenu();
    debug('requesting player response', videoId);

    try {
      const playerResponse = await fetchPlayer(videoId);
      if (videoId !== currentVideoId()) return;

      const response = await chrome.runtime.sendMessage({
        target: TARGET_BACKGROUND,
        type: MSG.GET_MODEL,
        videoId,
        playerResponse
      });
      if (videoId !== currentVideoId()) return;
      debug('model response', response);

      if (response?.ok) {
        state.display = response.display;
        state.qualityId = state.display.byContainer.mp4?.qualities?.[0]?.id ?? null;
        state.error = '';
      } else {
        state.display = null;
        state.error = response?.code ?? 'errNoData';
        state.errorDetail = response?.detail ?? '';
      }
    } catch (error) {
      // Either a JobError from the player fetch, or "Extension context invalidated" after the
      // extension was reloaded with this tab left open.
      debug('model request failed', error?.code, error);
      state.display = null;
      state.error = error?.code ?? 'errNetwork';
      state.errorDetail = String(error?.detail || error?.message || error);
    } finally {
      state.loading = false;
      renderMenu();
    }
  }

  /* ---------------------------------------------------------------- menu */

  function positionMenu() {
    const trigger = state.root?.querySelector('#ytdl-trigger');
    const menu = state.menu;
    if (!trigger || !menu || menu.hidden) return;

    const rect = trigger.getBoundingClientRect();
    const width = menu.offsetWidth || MENU_WIDTH;
    const height = menu.offsetHeight || 0;

    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const below = rect.bottom + 8;
    const fitsBelow = below + height <= window.innerHeight - 8;
    const top = fitsBelow ? below : Math.max(8, rect.top - 8 - height);

    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.style.maxHeight = `${Math.round(Math.max(220, (fitsBelow ? window.innerHeight - below : rect.top) - 16))}px`;
  }

  function toggleMenu(open) {
    state.open = open;
    const trigger = state.root?.querySelector('#ytdl-trigger');
    trigger?.setAttribute('aria-expanded', String(open));

    if (!state.menu?.isConnected) {
      debug('menu portal missing, recreating');
      ensureButton();
      if (!state.menu) return;
    }
    state.menu.hidden = !open;
    if (!open) return;

    renderMenu();
    positionMenu();
    if (!state.display && !state.loading && !state.error) loadModel();
  }

  function activeQualities() {
    return state.display?.byContainer?.[state.container]?.qualities ?? [];
  }

  function currentEstimate() {
    const bucket = state.display?.byContainer?.[state.container];
    if (!bucket) return { text: '—', large: false };
    if (bucket.qualities.length === 0) return { text: bucket.estimateText, large: false };
    const quality = bucket.qualities.find((entry) => entry.id === state.qualityId) ?? bucket.qualities[0];
    return { text: quality.sizeText, large: quality.large };
  }

  function renderMenu() {
    const menu = state.menu;
    if (!menu || !state.open) return;

    // No model and no error yet means the fetch is about to start — show the wait, not a failure.
    if (state.loading || (!state.display && !state.error)) {
      menu.innerHTML = `<div class="ytdl-foot"><div class="ytdl-note">${t('phasePreparing', 'Loading…')}</div></div>`;
      positionMenu();
      return;
    }

    if (state.error || !state.display) {
      const key = state.error || 'errNoData';
      // The technical detail is shown too: these failures are usually specific (an HTTP status, a
      // codec complaint) and a bare "try again" wastes the information.
      const detail = state.errorDetail
        ? `<div class="ytdl-detail">${escapeHtml(state.errorDetail)}</div>`
        : '';
      menu.innerHTML =
        `<div class="ytdl-foot"><div class="ytdl-note ytdl-error">${t(key, 'Unavailable')}</div>${detail}</div>`;
      positionMenu();
      return;
    }

    const qualities = activeQualities();
    const isAudio = qualities.length === 0;

    if (!isAudio && !qualities.some((quality) => quality.id === state.qualityId)) {
      state.qualityId = qualities[0].id;
    }
    const estimate = currentEstimate();

    const chips = state.display.containers
      .map((spec) => {
        const available = state.display.byContainer[spec.id]?.available;
        return (
          `<button class="ytdl-chip" type="button" role="menuitemradio" data-container="${spec.id}"` +
          ` aria-pressed="${spec.id === state.container}"${available ? '' : ' disabled'}>${spec.label}</button>`
        );
      })
      .join('');

    const rows = qualities
      .map(
        (quality) =>
          `<button class="ytdl-row" type="button" role="menuitemradio" data-quality="${quality.id}"` +
          ` aria-checked="${quality.id === state.qualityId}">` +
          `<span class="ytdl-res">${quality.label}</span>` +
          `<span class="ytdl-meta">${quality.codec}</span>` +
          `<span class="ytdl-size">${quality.sizeText}</span></button>`
      )
      .join('');

    menu.innerHTML =
      `<div class="ytdl-section">${t('menuFormat', 'Format')}</div>` +
      `<div class="ytdl-chips">${chips}</div>` +
      (isAudio ? '' : `<div class="ytdl-section">${t('menuQuality', 'Quality')}</div><div class="ytdl-list">${rows}</div>`) +
      '<div class="ytdl-foot">' +
      `<div class="ytdl-estimate"><span>${t('estimatedSize', 'Estimated size')}</span><span>${estimate.text}</span></div>` +
      `<div class="ytdl-note"${estimate.large ? '' : ' hidden'}>${t('warnLarge', '')}</div>` +
      `<button class="ytdl-go" type="button">${t('menuStart', 'Download')}</button>` +
      '</div>';

    menu.querySelectorAll('.ytdl-chip').forEach((chip) =>
      chip.addEventListener('click', () => {
        state.container = chip.dataset.container;
        renderMenu();
      })
    );
    menu.querySelectorAll('.ytdl-row').forEach((row) =>
      row.addEventListener('click', () => {
        state.qualityId = row.dataset.quality;
        renderMenu();
      })
    );
    menu.querySelector('.ytdl-go').addEventListener('click', startJob);

    positionMenu();
  }

  /* ---------------------------------------------------------------- job */

  function setTrigger(label, ratio, running) {
    const root = state.root;
    if (!root) return;
    root.dataset.state = running ? 'running' : 'idle';
    root.querySelector('.ytdl-label').textContent = label;
    root.querySelector('.ytdl-fill').style.width = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;

    // While a job runs the pill doubles as the cancel control, so say so rather than leaving the
    // only way out a page reload.
    root.querySelector('#ytdl-trigger').title = running ? t('menuCancel', 'Cancel') : '';
  }

  function resetTrigger() {
    state.jobId = null;
    setTrigger(t('buttonLabel', 'Download'), 0, false);
  }

  function cancelJob() {
    const jobId = state.jobId;
    if (!jobId) return;
    debug('cancelling', jobId);
    resetTrigger();
    chrome.runtime.sendMessage({ target: TARGET_BACKGROUND, type: MSG.CANCEL_JOB, jobId }).catch(() => {});
  }

  async function startJob() {
    if (state.jobId || !state.display) return;

    const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    state.jobId = jobId;
    toggleMenu(false);
    setTrigger(t('phasePreparing', 'Preparing…'), 0, true);
    debug('starting job', jobId, state.container, state.qualityId);

    try {
      await chrome.runtime.sendMessage({
        target: TARGET_BACKGROUND,
        type: MSG.START_JOB,
        jobId,
        request: {
          videoId: state.display.videoId,
          container: state.container,
          qualityId: state.qualityId
        }
      });
    } catch (error) {
      debug('start failed', error);
      showFailure('errNetwork', String(error?.message ?? error));
    }
  }

  function showFailure(code, detail) {
    resetTrigger();
    state.error = code;
    state.errorDetail = detail ?? '';
    toggleMenu(true);
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;

    // The service worker cannot reach YouTube's player endpoint itself, so it asks this tab.
    if (message.type === MSG.FETCH_PLAYER) {
      fetchPlayer(message.videoId)
        .then((response) => sendResponse({ ok: true, response }))
        .catch((error) => {
          debug('player fetch for worker failed', error?.code, error);
          sendResponse({ ok: false, code: error?.code ?? 'errNetwork', detail: String(error?.message ?? error) });
        });
      return true;
    }

    if (message.jobId !== state.jobId) return;

    if (message.type === MSG.JOB_PROGRESS) {
      const base = t(PHASE_LABELS[message.phase] ?? 'phasePreparing', '');
      const showPercent = message.phase === 'video' || message.phase === 'audio';
      const percent = showPercent && Number.isFinite(message.ratio) ? ` ${Math.round(message.ratio * 100)}%` : '';
      setTrigger(`${base}${percent}`, message.ratio ?? 0, true);
      return;
    }

    if (message.type === MSG.JOB_DONE) {
      // Clear the job first: the pill is a cancel control while one is running, and there is
      // nothing left to cancel.
      state.jobId = null;
      setTrigger(t('phaseDone', 'Saved to Downloads'), 1, false);
      setTimeout(() => {
        if (!state.jobId) setTrigger(t('buttonLabel', 'Download'), 0, false);
      }, 3000);
      return;
    }

    if (message.type === MSG.JOB_ERROR) {
      debug('job error', message.code, message.detail);
      showFailure(message.code ?? 'errNetwork', message.detail);
    }
  });

  /* ---------------------------------------------------------------- lifecycle */

  document.addEventListener('click', () => {
    if (state.open) toggleMenu(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.open) toggleMenu(false);
  });
  window.addEventListener('scroll', () => positionMenu(), { passive: true, capture: true });
  window.addEventListener('resize', () => positionMenu());

  function onNavigate() {
    const videoId = currentVideoId();
    if (videoId === state.videoId && state.display) return;

    debug('navigated to', videoId);
    state.videoId = videoId;
    state.display = null;
    state.error = '';
    state.errorDetail = '';
    state.qualityId = null;
    state.loading = false;
    if (state.jobId) resetTrigger();
    toggleMenu(false);
    ensureButton();
  }

  window.addEventListener('yt-navigate-finish', onNavigate);
  window.addEventListener('popstate', onNavigate);

  // YouTube mutates the DOM continuously, so the observer only schedules one check per frame and
  // ignores mutations we caused ourselves.
  let scheduled = false;
  new MutationObserver((records) => {
    if (scheduled) return;
    const ours = records.every(
      (record) => state.menu?.contains(record.target) || state.root?.contains(record.target)
    );
    if (ours) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      ensureButton();
    });
  }).observe(document.documentElement, { childList: true, subtree: true });

  ensureButton();
  debug('content script ready');
})();
