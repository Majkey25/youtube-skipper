const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const sponsor = { category: 'sponsor', actionType: 'skip', segment: [10, 20] };
const intro = { category: 'intro', actionType: 'skip', segment: [30, 40] };

function video(currentTime, player) {
  return Object.assign(new EventTarget(), {
    currentTime, currentSrc: '', paused: false, isConnected: true,
    closest(selector) { return selector === '.html5-video-player' ? player : null; },
    checkVisibility() { return !this.hidden; },
    getBoundingClientRect() { return { left: 0, right: 360, top: 0, bottom: 640, width: 360, height: 640 }; }
  });
}

async function playback(currentTime, preview, path = '/watch?v=fixtureVid01') {
  const requests = [];
  const location = new URL(path, 'https://www.youtube.com');
  const document = new EventTarget();
  const settings = { showMarkers: false, showToast: false };
  const page = { document, location, requests, initialSettings: settings };
  const player = {
    querySelector(selector) { return selector === '.ytp-progress-list' ? page.progress : null; },
    appendChild(button) {
      page.button = button;
      button.isConnected = true;
    }
  };
  page.video = video(currentTime, player);
  document.querySelectorAll = (selector) => {
    const main = page.mainVideos || [page.video];
    if (selector === 'video.html5-main-video') return main;
    if (selector === 'video') return preview ? [preview, ...main] : main;
    return [];
  };
  document.querySelector = (selector) => document.querySelectorAll(selector)[0] || null;
  document.createElement = () => Object.assign(new EventTarget(), {
    style: {},
    appendChild(child) { this.lastChild = child; child.isConnected = true; },
    append() {}, setAttribute() {}, remove() { this.isConnected = false; }
  });

  vm.runInNewContext(script, {
    document, location, window: Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844 }),
    SegmentSettings: require('../lib/settings.js'),
    SegmentUtils: require('../lib/segment-utils.js'),
    setInterval(callback) { page.check = callback; },
    chrome: {
      storage: {
        sync: { async get() { return { settings }; } },
        onChanged: {
          addListener(listener) {
            page.change = (value) => listener({ settings: { newValue: value } }, 'sync');
          }
        }
      },
      runtime: {
        sendMessage({ videoID }) {
          return new Promise((resolve) => requests.push({
            videoID,
            async reply(...segments) {
              resolve({ ok: true, segments });
              await new Promise(setImmediate);
            }
          }));
        }
      }
    }
  });
  await new Promise(setImmediate);
  return page;
}

test('ordinary videos without segments skip player scans and resume on navigation', async () => {
  const page = await playback(12);
  const query = page.document.querySelectorAll;
  let queries = 0;
  page.document.querySelectorAll = selector => {
    queries++;
    return query(selector);
  };
  await page.requests[0].reply();
  for (let i = 0; i < 80; i++) page.check();
  page.document.dispatchEvent(new Event('play'));
  assert.equal(queries, 0);

  page.location.search = '?v=fixtureVid02';
  page.check();
  assert.equal(page.requests[1].videoID, 'fixtureVid02');
  await page.requests[1].reply(sponsor);
  assert.equal(page.video.currentTime, 20);
  assert.ok(queries > 0);

  page.change({ enabled: false });
  queries = 0;
  page.check();
  page.document.dispatchEvent(new Event('pause'));
  assert.equal(queries, 0);
});

test('a Short without segments still guards a swipe where the URL changes first', async () => {
  const page = await playback(12, null, '/shorts/fixtureVid01');
  page.video.currentSrc = 'blob:fixture-1';
  page.check();
  await page.requests[0].reply();
  page.location.pathname = '/shorts/fixtureVid02';
  page.check();
  await page.requests[1].reply(sponsor);
  assert.equal(page.video.currentTime, 12);
  page.video.currentSrc = 'blob:fixture-2';
  page.check();
  assert.equal(page.video.currentTime, 20);
});

test('skips and controls belong to the main player even when a preview comes first', async () => {
  const previewPlayer = { appendChild(button) { this.button = button; } };
  const preview = video(12, previewPlayer);
  const page = await playback(12, preview);
  await page.requests[0].reply(sponsor, intro);
  assert.equal(preview.currentTime, 12);
  assert.equal(page.video.currentTime, 20);
  page.video.currentTime = 31;
  page.video.dispatchEvent(new Event('seeking'));
  assert.equal(previewPlayer.button, undefined);
  assert.equal(page.button.hidden, false);
});

test('a new Short cannot seek the outgoing player while the URL leads playback', async () => {
  const page = await playback(32, null, '/shorts/fixtureVid01');
  const next = video(12, {});
  next.paused = true;
  page.mainVideos = [page.video, next];
  page.video.currentSrc = 'blob:fixture-1';
  await page.requests[0].reply(intro);
  const oldButton = page.button;

  page.video.currentTime = 12;
  page.location.pathname = '/shorts/fixtureVid02';
  page.document.dispatchEvent(new Event('yt-navigate-finish'));
  await page.requests[1].reply(sponsor);
  page.video.currentSrc = '';
  page.check();
  assert.equal(page.video.currentTime, 12);
  assert.equal(next.currentTime, 12);
  assert.equal(oldButton.isConnected, false);

  page.video.paused = true;
  next.paused = false;
  page.check();
  assert.equal(page.video.currentTime, 12);
  assert.equal(next.currentTime, 20);
  assert.equal(page.requests.length, 2);
});

test('a reused Shorts player waits for both a new source and a new ID', async () => {
  const page = await playback(12, null, '/shorts/fixtureVid01');
  page.video.currentSrc = 'blob:fixture-1';
  await page.requests[0].reply(sponsor);
  assert.equal(page.video.currentTime, 20);

  page.video.currentTime = 13;
  page.video.currentSrc = 'blob:fixture-2';
  page.video.dispatchEvent(new Event('timeupdate'));
  page.check();
  assert.equal(page.video.currentTime, 13);
  page.location.pathname = '/shorts/fixtureVid02';
  page.check();
  await page.requests[1].reply({ ...sponsor, segment: [10, 15] });
  assert.equal(page.video.currentTime, 15);
});

test('a Short that starts before its URL changes cannot use the previous segments', async () => {
  const page = await playback(32, null, '/shorts/fixtureVid01');
  const player = { appendChild(button) { this.button = button; button.isConnected = true; } };
  const next = video(12, player);
  await page.requests[0].reply(sponsor, intro);
  const oldButton = page.button;
  page.mainVideos = [page.video, next];
  page.video.hidden = true;
  oldButton.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 32);
  page.check();
  assert.equal(next.currentTime, 12);

  page.location.pathname = '/shorts/fixtureVid02';
  page.check();
  await page.requests[1].reply({ ...intro, segment: [10, 15] });
  oldButton.dispatchEvent(new Event('click'));
  assert.equal(next.currentTime, 12);
  player.button.dispatchEvent(new Event('click'));
  assert.equal(next.currentTime, 15);
});

test('removing the outgoing Short before navigation cannot transfer its segments', async () => {
  const page = await playback(0, null, '/shorts/fixtureVid01');
  await page.requests[0].reply(sponsor);
  page.video.isConnected = false;
  const next = video(12, {});
  page.mainVideos = [next];
  page.check();
  assert.equal(next.currentTime, 12);

  page.location.pathname = '/shorts/fixtureVid02';
  page.check();
  await page.requests[1].reply({ ...sponsor, segment: [10, 15] });
  assert.equal(next.currentTime, 15);
});

test('a paused main player blocks both skip modes and never falls back to a preview', async () => {
  const preview = video(12, {});
  const page = await playback(32, preview);
  await page.requests[0].reply(sponsor, intro);
  page.video.paused = true;
  page.button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 32);
  page.video.currentTime = 12;
  page.video.dispatchEvent(new Event('seeking'));
  page.document.dispatchEvent(new Event('pause'));
  assert.equal(page.button.isConnected, false);
  assert.equal(page.video.currentTime, 12);
  assert.equal(preview.currentTime, 12);

  page.video.paused = false;
  page.document.dispatchEvent(new Event('play'));
  assert.equal(page.video.currentTime, 20);
  assert.equal(page.requests.length, 1);
});

test('two visible playing main videos suspend skipping until a single target remains', async () => {
  const page = await playback(12, null, '/shorts/fixtureVid01');
  const other = video(12, {});
  page.mainVideos = [other, page.video];
  await page.requests[0].reply(sponsor);
  page.check();
  assert.equal(page.video.currentTime, 12);
  assert.equal(other.currentTime, 12);
  other.hidden = true;
  page.check();
  assert.equal(page.video.currentTime, 20);
  assert.equal(other.currentTime, 12);
});

test('a reused video cannot apply old segments before the navigation check', async () => {
  const page = await playback(0);
  await page.requests[0].reply(sponsor);
  page.location.search = '?v=fixtureVid02';
  page.video.currentTime = 12;
  page.video.dispatchEvent(new Event('timeupdate'));
  assert.equal(page.video.currentTime, 12);

  page.check();
  assert.equal(page.requests[1].videoID, 'fixtureVid02');
  await page.requests[1].reply({ ...sponsor, segment: [11, 15] });
  assert.equal(page.video.currentTime, 15);
});

test('an old reply cannot seek after the URL changes but before navigation finishes', async () => {
  const page = await playback(13);
  page.location.pathname = '/shorts/fixtureVid02';
  page.location.search = '';
  await page.requests[0].reply(sponsor);
  assert.equal(page.video.currentTime, 13);
  page.video.dispatchEvent(new Event('seeking'));
  assert.equal(page.video.currentTime, 13);
});

test('a manual skip must still be inside the displayed segment when clicked', async () => {
  const page = await playback(32);
  await page.requests[0].reply(intro);
  page.video.currentTime = 5;
  page.button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 5);

  page.video.currentTime = 30;
  page.video.dispatchEvent(new Event('seeking'));
  page.button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 40);
});

test('a previous player cannot control a replacement with the same video ID', async () => {
  const page = await playback(34);
  await page.requests[0].reply(sponsor, intro);
  const previous = page.video;
  const button = page.button;
  page.video = video(35, previous.closest('.html5-video-player'));
  previous.currentTime = 14;
  previous.dispatchEvent(new Event('seeking'));
  assert.equal(previous.currentTime, 14);
  page.check();
  assert.equal(page.requests.length, 1);
  button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 35);

  page.video.currentTime = 14;
  previous.dispatchEvent(new Event('timeupdate'));
  assert.equal(page.video.currentTime, 14);
  page.video.dispatchEvent(new Event('timeupdate'));
  assert.equal(page.video.currentTime, 20);
});

test('a button cannot skip a different video before or after navigation finishes', async () => {
  const page = await playback(32);
  await page.requests[0].reply(intro);
  const button = page.button;
  page.location.search = '?v=fixtureVid02';
  button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 32);

  page.document.dispatchEvent(new Event('yt-navigate-finish'));
  await page.requests[1].reply({ ...intro, segment: [25, 45] });
  button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 32);
  page.button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 45);
});

test('popup theme changes preserve pending segments and the active skip button', async () => {
  const page = await playback(32);
  page.change({ theme: 'dark', youtube: page.initialSettings });
  assert.equal(page.requests.length, 1);
  await page.requests[0].reply(intro);
  const button = page.button;

  page.change({ theme: 'light', youtube: page.initialSettings });
  assert.equal(page.requests.length, 1);
  button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 40);
});

test('theme changes preserve the marker layer from a pending reply', async () => {
  const page = await playback(0);
  page.video.duration = 60;
  page.progress = page.document.createElement('div');
  const youtube = { ...page.initialSettings, showMarkers: true };
  page.change({ youtube });
  const pending = page.requests.at(-1);

  page.change({ youtube, theme: 'dark' });
  await pending.reply(sponsor);
  const layer = page.progress.lastChild;
  assert.equal(layer?.lastChild?.className, 'majkey-segment-marker');

  page.change({ youtube, theme: 'light' });
  assert.equal(page.progress.lastChild, layer);
  assert.equal(layer.isConnected, true);
  assert.equal(page.requests.length, 2);
});

test('theme changes still detect navigation and apply simultaneous mode changes', async () => {
  const page = await playback(12);
  page.location.search = '?v=fixtureVid02';
  page.change({ theme: 'dark', youtube: page.initialSettings });
  assert.equal(page.requests[1].videoID, 'fixtureVid02');

  const youtube = { ...page.initialSettings, categories: { sponsor: 'button' } };
  page.change({ theme: 'light', youtube });
  assert.equal(page.requests.length, 3);
  await page.requests[2].reply(sponsor);
  assert.equal(page.video.currentTime, 12);
  page.button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 20);
});

test('removing settings reloads even when only the theme returns to its default', async () => {
  const page = await playback(0);
  page.change({ theme: 'dark' });
  assert.equal(page.requests.length, 2);
  page.change(undefined);
  assert.equal(page.requests.length, 3);
});

test('navigation and disabling skipping invalidate pending replies', async () => {
  const page = await playback(12);
  page.location.search = '?v=fixtureVid02';
  page.document.dispatchEvent(new Event('yt-navigate-finish'));
  await page.requests[0].reply(sponsor);
  assert.equal(page.video.currentTime, 12);
  page.change({ enabled: false });
  await page.requests[1].reply(sponsor);
  page.video.dispatchEvent(new Event('timeupdate'));
  assert.equal(page.video.currentTime, 12);
  assert.equal(page.requests.length, 2);
});

test('a mode change during navigation looks up the new video and keeps the manual choice', async () => {
  const page = await playback(12);
  page.location.search = '?v=fixtureVid02';
  page.change({ showToast: false, categories: { sponsor: 'button' } });
  assert.equal(page.requests[1].videoID, 'fixtureVid02');
  await page.requests[1].reply(sponsor);
  await page.requests[0].reply({ ...sponsor, segment: [10, 25] });
  assert.equal(page.video.currentTime, 12);
  page.button.dispatchEvent(new Event('click'));
  assert.equal(page.video.currentTime, 20);
});
