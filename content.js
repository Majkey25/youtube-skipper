const state = {
  settings: SegmentSettings.sanitizeSettings(),
  videoID: null,
  video: null,
  lastShort: null,
  segments: [],
  requestVersion: 0,
  skipButton: null,
  skipButtonText: null,
  toast: null,
  markerLayer: null,
  markerHost: null,
  lastAutoKey: null
};

start();

async function start() {
  const stored = await chrome.storage.sync.get('settings');
  state.settings = SegmentSettings.sanitizeSettings(stored.settings);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync' || !changes.settings) {
      return;
    }
    const previous = state.settings;
    const { newValue } = changes.settings;
    state.settings = SegmentSettings.sanitizeSettings(newValue);
    // Sanitizing gives playback settings a stable key order, including category modes.
    const themeOnly = newValue?.theme === state.settings.theme &&
      previous.theme !== state.settings.theme &&
      JSON.stringify(previous.youtube) === JSON.stringify(state.settings.youtube);
    checkContext(!themeOnly);
  });

  document.addEventListener('yt-navigate-finish', () => checkContext(true));
  document.addEventListener('play', () => checkContext(false), true);
  document.addEventListener('pause', () => checkContext(false), true);
  window.addEventListener('popstate', () => checkContext(true));

  checkContext(true);
  setInterval(() => checkContext(false), 750);
}

function isPlayingVideo(video, requireInView) {
  if (video.paused || video.ended || video.closest('[hidden], [aria-hidden="true"]')) {
    return false;
  }
  if (!video.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
    return false;
  }
  const rect = video.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && (!requireInView || (
    rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth
  ));
}

function selectVideo(videoID, reloading = false) {
  const shorts = videoID && location.pathname.startsWith('/shorts/');
  if (!shorts) {
    state.lastShort = null;
    // Only Shorts need to track the outgoing player before segment data arrives.
    if (!videoID || reloading || state.segments.length === 0) {
      return null;
    }
  }

  const main = document.querySelectorAll('video.html5-main-video');
  const videos = main.length ? main : document.querySelectorAll('video');
  let active = null;
  for (const video of videos) {
    if (!isPlayingVideo(video, shorts || videos.length > 1)) {
      continue;
    }
    if (active) {
      return null;
    }
    active = video;
  }

  if (!shorts || !active) {
    return active;
  }

  // A swipe can change the URL and the playing media in either order.
  const previous = state.lastShort;
  const src = active.currentSrc;
  if (previous) {
    const samePlayer = active === previous.video.deref();
    if (samePlayer && previous.src && !src) {
      return null;
    }
    const sameMedia = samePlayer && (!previous.src || previous.src === src);
    if (sameMedia !== (videoID === previous.videoID)) {
      return null;
    }
    if (samePlayer && previous.src === src) {
      return active;
    }
  }
  // Keep the ID across player removal without retaining a detached video.
  state.lastShort = { videoID, video: new WeakRef(active), src };
  return active;
}

function isCurrentVideo() {
  return state.videoID === SegmentUtils.extractVideoId(location.href) && state.video === selectVideo(state.videoID);
}

function checkContext(forceReload) {
  const nextVideoID = SegmentUtils.extractVideoId(location.href);
  const reload = forceReload || nextVideoID !== state.videoID;
  const nextVideo = selectVideo(nextVideoID, reload);
  const videoChanged = nextVideo !== state.video;

  if (videoChanged || reload) {
    state.lastAutoKey = null;
    state.skipButton?.remove();
    state.skipButton = null;
    state.skipButtonText = null;
    if (state.toast) {
      clearTimeout(state.toast.hideTimer);
      state.toast.remove();
      state.toast = null;
    }
    clearMarkers();
  }

  if (videoChanged) {
    detachVideo();
    state.video = nextVideo;
    attachVideo();
  }

  if (reload) {
    state.videoID = nextVideoID;
    reloadCurrentVideo();
  } else if (videoChanged) {
    renderMarkers();
    handlePlaybackPosition();
  } else if (state.settings.youtube.showMarkers && state.segments.length > 0 && !state.markerLayer?.isConnected) {
    renderMarkers();
  }
}

function attachVideo() {
  if (!state.video) {
    return;
  }
  state.video.addEventListener('timeupdate', handlePlaybackPosition);
  state.video.addEventListener('seeking', handlePlaybackPosition);
  state.video.addEventListener('loadedmetadata', renderMarkers);
  state.video.addEventListener('durationchange', renderMarkers);
}

function detachVideo() {
  if (!state.video) {
    return;
  }
  state.video.removeEventListener('timeupdate', handlePlaybackPosition);
  state.video.removeEventListener('seeking', handlePlaybackPosition);
  state.video.removeEventListener('loadedmetadata', renderMarkers);
  state.video.removeEventListener('durationchange', renderMarkers);
}

async function reloadCurrentVideo() {
  const requestVersion = ++state.requestVersion;
  state.segments = [];

  if (!state.settings.youtube.enabled || !state.videoID) {
    return;
  }

  const categories = SegmentSettings.activeCategories(state.settings);
  if (categories.length === 0) {
    return;
  }

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_SEGMENTS',
      videoID: state.videoID,
      categories
    });

    if (requestVersion !== state.requestVersion) {
      return;
    }

    if (state.videoID !== SegmentUtils.extractVideoId(location.href)) {
      checkContext(false);
      return;
    }

    if (!response?.ok) {
      throw new Error(response?.error || 'Failed to load segment data');
    }

    state.segments = SegmentUtils.normalizeSegments(response.segments)
      .filter((segment) => state.settings.youtube.categories[segment.category] !== 'ignore');

    if (!state.video) {
      if (state.segments.length > 0) checkContext(false);
      return;
    }
    renderMarkers();
    handlePlaybackPosition();
  } catch (error) {
    if (requestVersion !== state.requestVersion) {
      return;
    }
    console.warn('[Segment Skip]', error);
  }
}

function handlePlaybackPosition() {
  const video = state.video;
  if (!video || !state.settings.youtube.enabled || state.segments.length === 0) {
    hideSkipButton();
    return;
  }

  const currentTime = video.currentTime;
  const active = state.segments.filter(
    (segment) => currentTime >= segment.start && currentTime < segment.end
  );

  if (active.length === 0 || !isCurrentVideo()) {
    state.lastAutoKey = null;
    hideSkipButton();
    return;
  }

  const autoSegment = active.find(
    (segment) => state.settings.youtube.categories[segment.category] === 'auto'
  );

  if (autoSegment) {
    const key = `${autoSegment.UUID}:${Math.floor(currentTime * 10)}`;
    if (state.lastAutoKey !== key) {
      state.lastAutoKey = key;
      skipSegment(autoSegment);
    }
    return;
  }

  const buttonSegment = active.find(
    (segment) => state.settings.youtube.categories[segment.category] === 'button'
  );

  if (buttonSegment) {
    showSkipButton(buttonSegment);
  } else {
    hideSkipButton();
  }
}

function skipSegment(segment) {
  const video = state.video;
  const time = video?.currentTime;
  if (!video || !Number.isFinite(segment.end) || time < segment.start || time >= segment.end) {
    hideSkipButton();
    return;
  }

  const skippedSeconds = segment.end - time;
  video.currentTime = segment.end;
  hideSkipButton();

  if (state.settings.youtube.showToast) {
    showToast(`Skipped ${labelForCategory(segment.category)} · ${SegmentUtils.secondsLabel(skippedSeconds)}`);
  }
}

function showSkipButton(segment) {
  if (state.skipButton?.isConnected && state.skipButton.segment === segment) {
    return;
  }

  const player = getPlayer();
  if (!player) {
    return;
  }

  if (!state.skipButton?.isConnected) {
    state.skipButton = document.createElement('button');
    state.skipButton.type = 'button';
    state.skipButton.className = 'majkey-segment-skip-button';

    state.skipButtonText = document.createElement('span');
    state.skipButtonText.className = 'majkey-segment-skip-text';

    const icon = document.createElement('span');
    icon.className = 'majkey-segment-skip-icon';
    icon.setAttribute('aria-hidden', 'true');

    state.skipButton.append(state.skipButtonText, icon);
    state.skipButton.addEventListener('click', (event) => {
      const button = event.currentTarget;
      if (button === state.skipButton && button.isConnected && button.segment && isCurrentVideo()) {
        skipSegment(button.segment);
      }
    });
    player.appendChild(state.skipButton);
  }

  state.skipButton.segment = segment;
  state.skipButtonText.textContent = `Skip ${labelForCategory(segment.category)}`;
  state.skipButton.hidden = false;
}

function hideSkipButton() {
  if (state.skipButton) {
    state.skipButton.hidden = true;
    state.skipButton.segment = null;
  }
}

function showToast(text) {
  const player = getPlayer();
  if (!player) {
    return;
  }

  if (!state.toast?.isConnected) {
    state.toast = document.createElement('div');
    state.toast.className = 'majkey-segment-toast';
    player.appendChild(state.toast);
  }

  state.toast.textContent = text;
  state.toast.classList.remove('is-visible');
  void state.toast.offsetWidth;
  state.toast.classList.add('is-visible');
  clearTimeout(state.toast.hideTimer);
  state.toast.hideTimer = setTimeout(() => state.toast?.classList.remove('is-visible'), 1800);
}

function renderMarkers() {
  clearMarkers();

  const video = state.video;
  if (!state.settings.youtube.showMarkers || state.segments.length === 0 || !video) {
    return;
  }
  if (!Number.isFinite(video.duration) || video.duration <= 0 || !isCurrentVideo()) {
    return;
  }

  const progressHost = getPlayer()?.querySelector('.ytp-progress-list');
  if (!progressHost) {
    return;
  }

  const layer = document.createElement('div');
  layer.className = 'majkey-segment-marker-layer';

  for (const segment of state.segments) {
    const left = Math.max(0, Math.min(100, (segment.start / video.duration) * 100));
    const right = Math.max(0, Math.min(100, (segment.end / video.duration) * 100));
    const width = Math.max(0.08, right - left);
    const definition = SegmentSettings.CATEGORY_DEFINITIONS[segment.category];

    const marker = document.createElement('span');
    marker.className = 'majkey-segment-marker';
    marker.style.left = `${left}%`;
    marker.style.width = `${width}%`;
    marker.style.background = definition?.color || '#ffffff';
    marker.title = labelForCategory(segment.category);
    layer.appendChild(marker);
  }

  progressHost.appendChild(layer);
  state.markerLayer = layer;
  state.markerHost = progressHost;
}

function clearMarkers() {
  state.markerLayer?.remove();
  state.markerLayer = null;
  state.markerHost = null;
}

function getPlayer() {
  return state.video.closest('.html5-video-player') || state.video.parentElement;
}

function labelForCategory(category) {
  const label = SegmentSettings.CATEGORY_DEFINITIONS[category]?.label || category || 'segment';
  return label.toLowerCase();
}
