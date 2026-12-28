"use strict";

/* ============================================================
   Shuffle - YouTube Playlist Randomizer
   ============================================================ */

/* ---------- tiny helpers ---------- */
const $  = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

function esc(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[ch]));
}

function clamp(n, min, max) { return Math.min(Math.max(n, min), max); }

/* ---------- settings (persisted) ---------- */
const SETTINGS_KEY = "shuffle.settings.v1";
const QUEUE_KEY    = "shuffle.queue.v1";
const titleCache   = new Map();

/* Legacy "viewport" size migrated to "full" on load - the theater mode is gone,
   so the saved preference must never resolve to a no-op. */
const LEGACY_SIZES = { viewport: "full" };
const DEFAULTS = { size: "full", autoplay: true, loop: false, titles: true };
let settings = Object.assign({}, DEFAULTS);

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) settings = Object.assign({}, DEFAULTS, JSON.parse(raw));
  } catch (_) {}
  if (LEGACY_SIZES[settings.size]) settings.size = LEGACY_SIZES[settings.size];
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
}

/* ---------- app state ---------- */
let player = null;
let playerReady = false;
let playerReadyPromise = null;
let currentShuffled = [];
let currentPlaylistLabel = "";
let activeIndex = -1;
let busy = false;
/* Consecutive playback errors; reset whenever a video actually starts
   playing (see handlePlaybackError's auto-skip). */
let errorStreak = 0;

/* ---------- DOM refs ---------- */
const dom = {};
function cacheDom() {
  [
    "playlistInput", "shuffleBtn", "sizeSelect", "autoplayToggle",
    "loopToggle", "prevBtn", "nextBtn",
    "status", "stage", "playerBox",
    "ytHost", "queue", "queueCount", "queueFilter", "queueEmpty", "nowPlaying",
    "clearBtn"
  ].forEach((id) => { dom[id] = document.getElementById(id); });
}

/* ---------- status line ---------- */
function setStatus(msg, kind, spinner) {
  dom.status.className = "status" + (kind ? " " + kind : "");
  dom.status.innerHTML = (spinner ? '<span class="spinner"></span>' : "") + esc(msg);
}

/* ---------- input parsing (full links, IDs, multi-line) ---------- */
function extract(text) {
  const playlists = [];
  const videos = [];
  const listRe = /[?&]list=([A-Za-z0-9_-]{6,})/g;
  let m;
  while ((m = listRe.exec(text))) playlists.push(m[1]);
  const tokens = String(text).split(/[\s,;]+/).filter(Boolean);
  for (const t of tokens) {
    // Heuristic: if it's long and starts with PL, treat as playlist.
    // This specific pattern matches the IDs provided by the user.
    if (/^PL[A-Za-z0-9_-]{31,}$/.test(t)) {
      playlists.push(t);
    } else if (/^[A-Za-z0-9_-]{11}$/.test(t)) {
      videos.push(t);
    }
  }
  return {
    playlists: Array.from(new Set(playlists)),
    videos: Array.from(new Set(videos))
  };
}

/* ---------- true shuffle (Fisher-Yates, no modulo bias) ---------- */
function randInt(n) {
  if (n <= 1) return 0;
  if (window.crypto && window.crypto.getRandomValues) {
    const buf = new Uint32Array(1);
    const limit = Math.floor(4294967296 / n) * n;
    let x;
    do { window.crypto.getRandomValues(buf); x = buf[0]; } while (x >= limit);
    return x % n;
  }
  return Math.floor(Math.random() * n);
}

function fisherYates(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

/* ---------- YouTube IFrame API bootstrap ---------- */
let ytReady = false;
const ytWaiters = [];

function whenYTReady() {
  if (ytReady) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const waiter = { resolve: resolve, reject: reject };
    ytWaiters.push(waiter);
    setTimeout(() => {
      const i = ytWaiters.indexOf(waiter);
      if (i !== -1) ytWaiters.splice(i, 1);
      reject(new Error("YouTube API did not load - check your connection or ad blocker."));
    }, 15000);
  });
}

window.onYouTubeIframeAPIReady = function () {
  ytReady = true;
  const pending = ytWaiters.splice(0, ytWaiters.length);
  pending.forEach((w) => w.resolve());
};

function loadYTApi() {
  if (window.YT && window.YT.Player) { ytReady = true; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Could not load the YouTube API script."));
    document.head.appendChild(s);
  });
}

function baseVars(extra) {
  const v = Object.assign({}, extra || {});
  if (location.protocol === "http:" || location.protocol === "https:") {
    v.origin = location.origin;
  }
  return v;
}

function playerErrorMessage(code) {
  switch (Number(code)) {
    case 2:   return "Invalid video ID.";
    case 5:   return "HTML5 player error on this video.";
    case 100: return "Video not found (private or removed).";
    case 101:
    case 150: return "The owner has disabled embedding for this video.";
    default:  return "Playback error (code " + code + ").";
  }
}

/* ---------- playlist enumeration (off-screen reader player) ---------- */
/* FIX 1: interval handle is function-scoped, always cleared, settle-once
   guard, and a hard timeout so a stuck playlist can never hang the app. */
function enumeratePlaylist(playlistId) {
  return new Promise((resolve, reject) => {
    const holder = document.getElementById("loaderHolder");
    holder.innerHTML = '<div id="loaderEl"></div>';
    let settled = false;
    let loader = null;
    let iv = null;
    let lastError = null;

    const finish = (err, ids) => {
      if (settled) return;
      settled = true;
      if (iv) { clearInterval(iv); iv = null; }
      try { if (loader && loader.destroy) loader.destroy(); } catch (_) {}
      holder.innerHTML = "";
      if (err) reject(err); else resolve(ids);
    };

    try {
      loader = new YT.Player("loaderEl", {
        height: "200",
        width: "200",
        playerVars: baseVars({
          listType: "playlist",
          list: playlistId,
          autoplay: 0,
          playsinline: 1
        }),
        events: {
          onReady: () => {
            let tries = 0;
            let cued = false;
            iv = setInterval(() => {
              tries++;
              try {
                const listIds = loader.getPlaylist() || [];
                if (listIds.length) {
                  finish(null, listIds);
                  return;
                }
                /* For single-video playlists getPlaylist may be empty; check
                   video data as a fallback. */
                const videoData = loader.getVideoData() || {};
                if (videoData.video_id) {
                  finish(null, [videoData.video_id]);
                  return;
                }
              } catch (_) {}
              if (!cued && tries >= 4) {
                cued = true;
                try { loader.cuePlaylist({ list: playlistId, listType: "playlist" }); } catch (_) {}
              }
              /* A playlist whose first video has embedding disabled still
                 fires onError(101/150) while the remaining videos load fine.
                 Give the player a grace period after an error before giving
                 up: if any ids show up in that window, the playlist is fine. */
              if (lastError && tries > 24) { finish(new Error(lastError)); return; }
              if (tries > 80) finish(new Error("Timed out reading playlist " + playlistId + "."));
            }, 250);
          },
          onError: (e) => {
            lastError = playerErrorMessage(e && e.data);
            /* Do not reject immediately - the interval keeps polling and may
               still recover the playlist's video list. */
          }
        }
      });
    } catch (_) {
      finish(new Error("Could not create the reader player."));
    }
  });
}

/* ---------- main player ---------- */
/* FIX 2: ensurePlayer returns a promise that only resolves on onReady,
   so we never cue into a player that is not ready yet. */
function ensurePlayer() {
  if (player) return playerReadyPromise;
  dom.ytHost.innerHTML = "";
  playerReady = false;
  playerReadyPromise = new Promise((resolve) => {
    player = new YT.Player(dom.ytHost, {
      width: "100%",
      height: "100%",
      playerVars: baseVars({
        autoplay: settings.autoplay ? 1 : 0,
        playsinline: 1,
        rel: 0,
        modestbranding: 1
      }),
      events: {
        onReady: () => { playerReady = true; resolve(player); },
        onStateChange: onPlayerState,
        onError: (e) => handlePlaybackError(e.data),
        onAutoplayBlocked: () => setStatus("Browser blocked autoplay - press Play to start.", "")
      }
    });
  });
  return playerReadyPromise;
}

/* FIX 3: cuePlaylist is tried in two API forms; each attempt is verified
   via getPlaylist() before we declare success or failure. */
function cueQueue(p, ids, index, onDone) {
  let tried = 0;
  const MAX_TRIES = 3;

  const cue = () => {
    tried++;
    try {
      if (tried === 1) {
        p.cuePlaylist(ids, index);
      } else if (tried === 2) {
        p.cuePlaylist({ listType: "playlist", playlistId: ids.join(','), index: index });
      } else {
        p.cuePlaylist({ list: ids.join(','), index: index });
      }
    } catch (_) {}
    setTimeout(check, 700);
  };

  const check = () => {
    let n = 0;
    try { n = (p.getPlaylist() || []).length; } catch (_) {}
    if (n > 0) { if (onDone) onDone(); return; }
    if (tried >= MAX_TRIES) { setStatus("Could not queue the playlist.", "err"); return; }
    cue();
  };

  cue();
}

async function playShuffled(ids, label) {
  currentShuffled = ids.slice();
  currentPlaylistLabel = label || "";
  activeIndex = -1;
  errorStreak = 0;
  if (skipTimer) { clearTimeout(skipTimer); skipTimer = 0; }
  dom.queueFilter.value = "";
  /* Remember the raw input (link or ID) so it can refill the field
     after a reload. */
  savedInput = dom.playlistInput ? String(dom.playlistInput.value).trim() : "";
  /* Record what was actually shuffled so the Shuffle button can tell a
     reshuffle (unchanged input) from a new playlist (changed input). */
  lastParsedText = savedInput;
  saveQueue();
  const p = await ensurePlayer();
  dom.playerBox.classList.add("has-player");
  applyLoop();
  renderQueue();
  dom.prevBtn.disabled = false;
  dom.nextBtn.disabled = false;
  /* Re-assert the size now that the IFrame exists, so the player and its
     container always match the selected size setting. */
  applySize();
  cueQueue(p, currentShuffled, 0, () => {
    if (settings.autoplay) { try { p.playVideo(); } catch (_) {} }
  });
}

/* The shuffled queue (and the playlist it came from) survives page reloads,
   along with the index of the video the user was on, so restore resumes
   from where they left off. The original input text is saved too, so the
   input field is refilled after a reload. */
function saveQueue() {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify({
      ids: currentShuffled,
      label: currentPlaylistLabel,
      input: savedInput,
      index: activeIndex >= 0 ? activeIndex : -1
    }));
  } catch (_) {}
}
let savedInput = "";
/* Trimmed input text of the queue that is currently loaded/shuffled. */
let lastParsedText = "";

function loadQueue() {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.ids) || !data.ids.length) return false;
    currentShuffled = data.ids.filter((v) => typeof v === "string" && v);
    currentPlaylistLabel = data.label || "";
    savedInput = typeof data.input === "string" ? data.input : "";
    lastParsedText = String(savedInput).trim();
    savedIndex = (typeof data.index === "number" &&
                  data.index >= 0 && data.index < currentShuffled.length)
      ? data.index
      : 0;
    return currentShuffled.length > 0;
  } catch (_) {
    return false;
  }
}
let savedIndex = 0;

/* Restore the last session's queue on load: render the list (thumbnails and
   titles work without the player) and queue it into the player once the
   YouTube IFrame is ready. Autoplay is left off so the browser doesn't
   ambush the visitor with sound. */
async function restoreQueue() {
  if (!loadQueue()) return;
  activeIndex = savedIndex;
  /* Refill the input field with the saved playlist link/ID. */
  if (savedInput && dom.playlistInput) {
    dom.playlistInput.value = savedInput;
    autoGrowInput();
  }
  renderQueue();
  /* Scroll the queue list so the video you left off on is in view
     (setActive's scroll uses smooth behavior, which can be janky before
     the user interacts - scroll instantly on load). */
  if (activeIndex >= 0) {
    setActive(activeIndex, false);
    const el = dom.queue.querySelector('.q-item[data-index="' + activeIndex + '"]');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
  }
  dom.prevBtn.disabled = false;
  dom.nextBtn.disabled = false;
  applySize();
  setStatus("Restored your last queue - press Play to continue from video " +
    (activeIndex + 1) + ".", "");
  try {
    await loadYTApi();
    await whenYTReady();
    /* Give the freshly created IFrame a moment to initialise before the
       first cuePlaylist call - cueing too early makes the API silently
       drop the playlist. cueQueue's retry loop covers the rest. */
    await new Promise((r) => setTimeout(r, 400));
    const p = await ensurePlayer();
    dom.playerBox.classList.add("has-player");
    applyLoop();
    cueQueue(p, currentShuffled, savedIndex);
  } catch (_) {
    /* Queue list still shows; user can shuffle a new playlist. */
  }
}

/* ---------- player events ---------- */
function onPlayerState(e) {
  if (!window.YT || !window.YT.PlayerState) return;
  const state = e.data;
  /* A video that actually started playing breaks the error streak, so the
     auto-skip sweep starts fresh from the next failure. */
  if (state === window.YT.PlayerState.PLAYING) errorStreak = 0;
  if (state === window.YT.PlayerState.PLAYING ||
      state === window.YT.PlayerState.PAUSED ||
      state === window.YT.PlayerState.BUFFERING) {
    syncActiveFromPlayer();
  }
}

/* Index the UI last jumped to via playVideoAt(). YouTube fires state events
   for the video that was playing *before* the jump moments after the jump,
   and those stale events must not drag the highlighted row back - without
   this guard, Prev/Next could appear to skip a video. Cleared once the
   player reports the jumped-to video itself. */
let pendingJumpIdx = -1;

function syncActiveFromPlayer() {
  if (!player) return;
  let vid = "";
  try { vid = (player.getVideoData() || {}).video_id || ""; } catch (_) {}
  if (!vid) return;
  const idx = currentShuffled.indexOf(vid);
  if (idx === -1) return;
  /* Stale event from the pre-jump video while a jump is in flight - ignore. */
  if (pendingJumpIdx !== -1 && idx !== pendingJumpIdx) return;
  if (idx === pendingJumpIdx) pendingJumpIdx = -1;
  if (idx !== activeIndex) {
    setActive(idx, false);
    /* Keep the saved position in sync so a reload resumes here. */
    saveQueue();
  }
}

/* ---------- unplayable videos: auto-skip ---------- */
/* YouTube reports every unplayable video through onError - removed/private
   (100), embedding disabled or age-restricted (101/150), HTML5 failure (5).
   Instead of stalling on the error we show the reason briefly and move on to
   the next video in the queue. errorStreak counts consecutive failures and
   resets whenever a video actually starts playing, so a queue where every
   video fails can never loop forever. The skipped video stays in the queue -
   it's passed over, not removed. */
let skipTimer = 0;
function handlePlaybackError(code) {
  errorStreak++;
  let vid = "";
  try { vid = (player && playerReady ? (player.getVideoData() || {}).video_id : "") || ""; } catch (_) {}
  const failedIdx = (vid && currentShuffled.indexOf(vid) !== -1)
    ? currentShuffled.indexOf(vid)
    : activeIndex;

  if (errorStreak > currentShuffled.length) {
    setStatus("Every video in the queue failed to play - nothing left to skip to.", "err");
    return;
  }
  setStatus(playerErrorMessage(code) + " Skipping to the next video...", "err");
  if (skipTimer) clearTimeout(skipTimer);
  /* Short pause so the reason is readable before the queue moves on. */
  skipTimer = setTimeout(() => {
    skipTimer = 0;
    if (!player || !playerReady || !currentShuffled.length) return;
    /* Only skip if the player is still on the video that failed - the user
       may have clicked somewhere else in the meantime. */
    let nowVid = "";
    try { nowVid = (player.getVideoData() || {}).video_id || ""; } catch (_) {}
    if (nowVid && vid && nowVid !== vid) return;
    const next = failedIdx + 1;
    if (next < currentShuffled.length) {
      jumpTo(next);
    } else if (settings.loop) {
      jumpTo(0);
    } else if (currentShuffled.length === 1) {
      setStatus("The only video in the queue couldn't play.", "err");
    } else {
      setStatus("Reached the end of the queue - some videos were skipped.", "");
    }
  }, 1200);
}

/* ---------- queue rendering ---------- */
function thumbUrl(vid) { return "https://i.ytimg.com/vi/" + vid + "/mqdefault.jpg"; }

function renderQueue() {
  dom.queue.innerHTML = "";
  syncQueueCount();
  dom.nowPlaying.hidden = true;

  if (currentShuffled.length) {
    const frag = document.createDocumentFragment();
    currentShuffled.forEach((vid, i) => {
      const li = document.createElement("li");
      li.className = "q-item" + (i === activeIndex ? " active" : "");
      li.dataset.index = String(i);
      li.dataset.video = vid;
      const cached = titleCache.get(vid);
      li.innerHTML =
        '<span class="q-idx">' + (i + 1) + "</span>" +
        '<img class="q-thumb" loading="lazy" src="' + thumbUrl(vid) + '" alt="" />' +
        '<span class="q-meta">' +
          '<span class="q-title">' + esc(cached ? cached.title : "Loading title...") + "</span>" +
          '<span class="q-sub">' + esc(cached ? cached.author : vid) + "</span>" +
        "</span>";
      li.addEventListener("click", () => jumpTo(i));
      frag.appendChild(li);
    });
    dom.queue.appendChild(frag);
  }

  applyQueueFilter();
  lazyFetchTitles();
}

/* Single count pill next to the Queue label: "33/369" while a video is
   playing (1-based position / queue length), plain "369" when nothing is
   selected. */
function syncQueueCount() {
  if (!dom.queueCount) return;
  const total = currentShuffled.length;
  dom.queueCount.textContent = (activeIndex >= 0 && total > 0)
    ? (activeIndex + 1) + "/" + total
    : String(total);
}

function setActive(idx, scroll) {
  activeIndex = idx;
  $$(".q-item", dom.queue).forEach((n) => {
    n.classList.toggle("active", Number(n.dataset.index) === idx);
  });
  syncQueueCount();
  if (idx >= 0 && currentShuffled[idx]) {
    const vid = currentShuffled[idx];
    const cached = titleCache.get(vid);
    dom.nowPlaying.hidden = false;
    dom.nowPlaying.textContent = "Now playing: " + (cached ? cached.title : "video " + (idx + 1));
    if (scroll) {
      const el = dom.queue.querySelector('.q-item[data-index="' + idx + '"]');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  } else {
    dom.nowPlaying.hidden = true;
  }
}

/* FIX 4: the queue filter actually filters - by title, author, or video
   id - and re-applies after titles load or the queue re-renders. */
function applyQueueFilter() {
  const q = (dom.queueFilter.value || "").trim().toLowerCase();
  let visible = 0;
  $$(".q-item", dom.queue).forEach((li) => {
    const vid = (li.dataset.video || "").toLowerCase();
    const cached = titleCache.get(li.dataset.video);
    const title = cached ? String(cached.title).toLowerCase() : "";
    const author = cached ? String(cached.author).toLowerCase() : "";
    const hit = !q || title.indexOf(q) !== -1 || author.indexOf(q) !== -1 || vid.indexOf(q) !== -1;
    li.style.display = hit ? "" : "none";
    if (hit) visible++;
  });
  if (!currentShuffled.length) {
    dom.queueEmpty.style.display = "block";
    dom.queueEmpty.textContent = "Your shuffled queue will appear here.";
  } else if (visible === 0) {
    dom.queueEmpty.style.display = "block";
    dom.queueEmpty.textContent = 'No queue items match "' + q + '".';
  } else {
    dom.queueEmpty.style.display = "none";
  }
}

/* ---------- lazy titles via public oEmbed ---------- */
let titleObserver = null;
let titleInFlight = 0;

function lazyFetchTitles() {
  if (titleObserver) titleObserver.disconnect();
  titleObserver = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const li = en.target;
      const vid = li.dataset.video;
      if (!vid || titleCache.has(vid)) return;
      titleObserver.unobserve(li);
      fetchTitle(vid, li);
    });
  }, { root: dom.queue, rootMargin: "150px" });
  $$(".q-item", dom.queue).forEach((li) => {
    const vid = li.dataset.video;
    if (vid && !titleCache.has(vid)) titleObserver.observe(li);
  });
}

function fetchTitle(vid, li) {
  if (titleInFlight >= 4) { setTimeout(() => fetchTitle(vid, li), 700); return; }
  titleInFlight++;
  const page = "https://www.youtube.com/watch?v=" + vid;
  const url = "https://www.youtube.com/oembed?url=" + encodeURIComponent(page) + "&format=json";
  fetch(url)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      titleInFlight--;
      if (j && j.title) {
        titleCache.set(vid, { title: j.title, author: j.author_name || "" });
        const t = li.querySelector(".q-title");
        const s = li.querySelector(".q-sub");
        if (t) t.textContent = j.title;
        if (s) s.textContent = j.author_name || vid;
        if (Number(li.dataset.index) === activeIndex) {
          dom.nowPlaying.textContent = "Now playing: " + j.title;
        }
        applyQueueFilter();
      }
    })
    .catch(() => {
      titleInFlight--;
      const t = li.querySelector(".q-title");
      if (t && !titleCache.has(vid)) t.textContent = "Title unavailable";
    });
}

/* ---------- controls ---------- */
async function doShuffle() {
  if (busy) return;
  const text = dom.playlistInput.value;
  /* The Reshuffle button is gone - the big Shuffle button doubles as
     reshuffle: pressing it with unchanged input re-shuffles the current
     queue instantly (no playlist re-read). Changed input = normal shuffle.
     lastParsedText is the authoritative record of what was last shuffled,
     so a restored queue still reshuffles correctly even if the textarea
     text differs only by whitespace. */
  const trimmed = String(text).trim();
  if (currentShuffled.length && trimmed === lastParsedText) {
    reshuffle();
    return;
  }
  const parsed = extract(text);
  if (!parsed.playlists.length && !parsed.videos.length) {
    setStatus("Paste a playlist link or ID first.", "err");
    dom.playlistInput.focus();
    return;
  }
  busy = true;
  dom.shuffleBtn.disabled = true;
  try {
    await whenYTReady();
    let ids = [];
    const failures = [];
    if (parsed.playlists.length) {
      setStatus(parsed.playlists.length > 1
        ? "Reading " + parsed.playlists.length + " playlists..."
        : "Reading playlist...", "", true);
      for (const pid of parsed.playlists) {
        try {
          const got = await enumeratePlaylist(pid);
          ids = ids.concat(got);
        } catch (err) {
          /* One unreadable playlist (private, embedding disabled, removed)
             must not abort the whole batch - the rest still get shuffled. */
          failures.push(pid + ": " + (err && err.message ? err.message : "failed"));
        }
      }
    } else if (parsed.videos.length) {
      setStatus("Loading " + parsed.videos.length + " video" +
        (parsed.videos.length === 1 ? "" : "s") + "...", "", true);
      ids = parsed.videos.slice();
    } else {
      /* If no playlists or videos were found, we should not continue. */
      throw new Error("No valid playlist IDs or links found in the input.");
    }
    ids = Array.from(new Set(ids));
    if (!ids.length) {
      throw new Error(failures.length
        ? "None of the playlists could be read. " + failures[0]
        : "No playable videos found - the playlist may be private or empty.");
    }
    fisherYates(ids);
    await playShuffled(ids, parsed.playlists[0] || "");
    let msg = "Shuffled " + ids.length + " video" + (ids.length === 1 ? "" : "s") +
      (currentPlaylistLabel ? " from playlist " + currentPlaylistLabel : "") + ".";
    if (failures.length) {
      msg += " " + failures.length + " playlist" + (failures.length === 1 ? "" : "s") +
        " could not be read (" + failures[0] + ").";
    }
    setStatus(msg, failures.length ? "" : "ok");
  } catch (err) {
    setStatus(err && err.message ? err.message : "Something went wrong.", "err");
  } finally {
    busy = false;
    dom.shuffleBtn.disabled = false;
  }
}

function reshuffle() {
  if (!currentShuffled.length || busy || !player || !playerReady) return;
  fisherYates(currentShuffled);
  activeIndex = -1;
  errorStreak = 0;
  if (skipTimer) { clearTimeout(skipTimer); skipTimer = 0; }
  saveQueue();
  renderQueue();
  cueQueue(player, currentShuffled, 0, () => {
    if (settings.autoplay) { try { player.playVideo(); } catch (_) {} }
  });
  setStatus("Reshuffled " + currentShuffled.length + " videos.", "ok");
}

function jumpTo(index) {
  if (!player || !playerReady) return;
  if (index < 0 || index >= currentShuffled.length) return;
  /* Mark where we jumped so stale onStateChange events from the video that
     was playing before the jump don't move the highlight back (see
     syncActiveFromPlayer). */
  pendingJumpIdx = index;
  try { player.playVideoAt(index); } catch (_) {}
  setActive(index, true);
  /* Persist the new position right away - the player state event can lag
     behind (or never fire while paused), and a reload must resume here. */
  saveQueue();
}

function stepVideo(delta) {
  if (!player || !playerReady || !currentShuffled.length) return;
  let idx = activeIndex;
  if (idx < 0) {
    try { idx = player.getPlaylistIndex(); } catch (_) { idx = -1; }
  }
  let next = idx + delta;
  if (next < 0) next = settings.loop ? currentShuffled.length - 1 : 0;
  if (next >= currentShuffled.length) next = settings.loop ? 0 : currentShuffled.length - 1;
  jumpTo(next);
}

function applyLoop() {
  if (!player || !playerReady) return;
  try { player.setLoop(settings.loop); } catch (_) {}
}

/* ---------- sizing ---------- */
/* applySize() is the only place that decides the player's dimensions.
   Every mode is computed straight from viewport metrics - it never reads
   back the size it previously wrote - so repeated calls are idempotent and
   the box can never shrink itself step by step. */
const FIXED_SIZES = { "240": 240, "360": 360, "480": 480, "720": 720, "1080": 1080, "1440": 1440, "2160": 2160 };
const SIZE_MODES = ["full", "width", "height", "240", "360", "480", "720", "1080", "1440", "2160"];
const PAGE_PAD = 18;  /* must match .app horizontal padding */
const MIN_H = 180;
const RATIO = 16 / 9;

function sizeMode() {
  let mode = String((dom.sizeSelect && dom.sizeSelect.value) || settings.size || "full");
  if (SIZE_MODES.indexOf(mode) === -1) mode = "full";
  return mode;
}

/* Total width the player may use. In full-bleed modes (width/height) the
   stage spans the whole viewport, so use the document client width (which
   excludes the scrollbar) for a true edge-to-edge fit. In fit-to-viewport
   the stage is fixed to the full window, so use the full window width. */
function availableWidth() {
  const mode = sizeMode();
  if (mode === "full") {
    return Math.max(window.innerWidth || document.documentElement.clientWidth || 1024, 240);
  }
  if (mode === "width" || mode === "height") {
    return Math.max(document.documentElement.clientWidth || window.innerWidth || 1024, 240);
  }
  const vw = window.innerWidth || document.documentElement.clientWidth || 1024;
  const stageW = dom.stage && dom.stage.clientWidth
    ? dom.stage.clientWidth
    : Math.max(vw - PAGE_PAD * 2, 240);
  return Math.max(stageW, 240);
}

/* Height the player may use. "Fit to height" and "fit to viewport" span
   the whole viewport; every other mode keeps the space left over after
   the controls card. */
function availableHeight() {
  const mode = sizeMode();
  if (mode === "height") {
    return Math.max(window.innerHeight || document.documentElement.clientHeight || 0, MIN_H);
  }
  if (mode === "full") {
    /* Fit to viewport: the player fills the entire window edge to edge.
       clientHeight excludes any horizontal scrollbar so the box exactly
       matches the visible viewport height. */
    return Math.max(document.documentElement.clientHeight || window.innerHeight || 0, MIN_H);
  }
  const app = document.querySelector(".app");
  const controls = document.querySelector(".controls-card");
  const h = (el) => (el ? el.offsetHeight : 0);
  const appPadTop = app ? (parseFloat(getComputedStyle(app).paddingTop) || 0) : 18;
  /* In full-bleed modes the stage cancels the app's top gutter with a
     negative margin, so the top gutter must NOT be counted as used space -
     otherwise the player is sized too short and a big gap opens between it
     and the cards. Only the normal in-flow modes (fixed sizes) reserve it. */
  const isFullBleed = sizeMode() === "width" || sizeMode() === "height";
  let used = (isFullBleed ? 0 : appPadTop)
    + 18 /* stage margin-bottom (matches the 18px card gap) */
    + h(controls)
    + 24 /* breathing room */;
  return Math.max(window.innerHeight - used, MIN_H);
}

/* Fit a 16:9 box inside (maxW, maxH) while keeping the ratio exact. */
function boxFor(maxW, maxH, preferH) {
  let w, h;
  if (preferH) {
    h = maxH;
    w = Math.round(h * RATIO);
    if (w > maxW) { w = maxW; h = Math.round(w / RATIO); }
  } else {
    w = maxW;
    h = Math.round(w / RATIO);
    if (h > maxH) { h = maxH; w = Math.round(h * RATIO); }
  }
  return { w: Math.max(w, 160), h: Math.max(h, MIN_H) };
}

function applySize() {
  const mode = sizeMode();

  /* No playlist loaded yet -> show the welcome placeholder (the "paste a
     playlist" message) in a normal-sized card and drop every full-bleed
     size class, so the cards sit in the ordinary flow below it instead of
     being pushed under a hidden full-screen stage. */
  const hasQueue = currentShuffled.length > 0;
  if (dom.stage) dom.stage.hidden = false;
  document.body.classList.toggle("welcome", !hasQueue);
  if (!hasQueue) {
    document.body.classList.remove("size-full", "size-width", "size-height", "size-fixed");
    /* Clear any inline box size so the placeholder card uses its natural
       aspect-ratio height. */
    if (dom.playerBox) {
      dom.playerBox.style.width = "";
      dom.playerBox.style.height = "";
      dom.playerBox.style.maxWidth = "";
      dom.playerBox.style.aspectRatio = "";
    }
    syncQueueOffset();
    return;
  }
  document.body.classList.remove("welcome");

  /* "Fit to viewport" lets the player use the full window edge to edge;
     "fit to width" removes the page gutter; "fit to height" sizes the
     player to the full viewport height (centered horizontally by CSS);
     fixed modes center the box. Classes are applied before measuring so
     the metrics below reflect the final layout. */
  const isFixed = !!FIXED_SIZES[mode];
  document.body.classList.toggle("size-full", mode === "full");
  document.body.classList.toggle("size-width", mode === "width");
  document.body.classList.toggle("size-height", mode === "height");
  document.body.classList.toggle("size-fixed", isFixed);

  const maxW = availableWidth();
  const maxH = availableHeight();

  let box;
  if (mode === "height") {
    /* Touch top and bottom: height is the full viewport, width follows
       from 16:9 and the box is centered horizontally by CSS. */
    box = { w: Math.round(maxH * RATIO), h: maxH };
  } else if (mode === "full") {
    /* Fit to viewport: the box fills the whole window - it touches the
       left, right, top and bottom edges. When the viewport isn't 16:9,
       YouTube letterboxes the video inside the stretched iframe. */
    box = { w: maxW, h: maxH };
  } else if (FIXED_SIZES[mode]) {
    box = boxFor(maxW, FIXED_SIZES[mode], true);
  } else {
    /* Fit to width: edge to edge, height follows from 16:9. */
    box = { w: maxW, h: Math.round(maxW / RATIO) };
  }

  writeBox(box.w, box.h);

  /* Tell the CSS how far the queue card starts from the top of the
     viewport so its max-height cap can keep it inside the screen (the
     player height is JS-decided, so CSS can't guess this offset). */
  syncQueueOffset();
}

/* Publishes the queue card's own viewport-top offset as --queue-top on
   :root so its CSS max-height cap keeps the card fully on screen. Measured
   directly from the card (the two-column grid places it under the player,
   whose height is JS-decided, so CSS can't guess this offset). */
function syncQueueOffset() {
  const card = document.querySelector(".queue-card");
  const top = (card && card.offsetParent !== null)
    ? card.getBoundingClientRect().top
    : 120;
  document.documentElement.style.setProperty("--queue-top", Math.round(top) + "px");
  /* Two-column grid: the queue column stretches to the row height, so cap
     the card at the row's own height. Without this the card could exceed
     the (stretched) column and overflow below the screen when the queue is
     long. In fit-to-viewport the column carries its own fixed height (big
     enough for 10 items), so the card is capped at that instead of the
     collapsed row height. */
  const col = document.querySelector(".queue-col");
  if (col && col.offsetParent !== null && getComputedStyle(col).display.includes("flex")) {
    const h = col.getBoundingClientRect().height;
    card.style.maxHeight = h > 0 ? Math.round(h) + "px" : "";
  } else {
    card.style.maxHeight = "";
  }
  /* Fit-to-viewport: the grid row collapses (the stage is absolutely
     positioned), so re-cap the card at the column's fixed height. */
  if (sizeMode() === "full" && col && col.offsetParent !== null) {
    const ch = col.getBoundingClientRect().height;
    if (ch > 0) card.style.maxHeight = Math.round(ch) + "px";
  }
}

function writeBox(w, h) {
  const s = dom.playerBox.style;
  s.width = w + "px";
  s.height = h + "px";
  s.aspectRatio = "auto";
  /* In fit-to-viewport the stage is fixed to the full window (100vw), so
     the box must not be clamped by max-width:100% - it fills the stage
     and touches the left and right window edges. */
  s.maxWidth = sizeMode() === "full" ? "none" : "100%";
  if (player && playerReady) {
    try { player.setSize(w, h); } catch (_) {}
  }
  /* The YouTube API writes inline width/height on its iframe, which beats
     any stylesheet rule. Mirror the box size onto the iframe directly so
     the video can never stay at a stale (smaller) size. */
  $$("iframe", dom.playerBox).forEach((f) => {
    f.style.width = w + "px";
    f.style.height = h + "px";
  });
}

/* ---------- keyboard ---------- */
/* FIX 5: shortcuts bail out on Ctrl/Cmd/Alt combos (browser shortcuts keep
   working) and while typing in any input/textarea. */
function onKey(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target && e.target.tagName ? e.target.tagName : "").toUpperCase();
  const typing = tag === "INPUT" || tag === "TEXTAREA" || (e.target && e.target.isContentEditable);

  if (e.key === "Escape") {
    if (typing && e.target.blur) e.target.blur();
    return;
  }
  if (typing) return;

  const k = String(e.key || "").toLowerCase();
  switch (k) {
    case "n": stepVideo(1); break;
    case "p": stepVideo(-1); break;
    /* R re-shuffles the current queue, same action as the Shuffle button. */
    case "r": reshuffle(); break;
  }
}

/* ---------- events ---------- */
/* The textarea auto-grows as you paste/type - no maximum height. */
function autoGrowInput() {
  const t = dom.playlistInput;
  t.style.height = "auto";
  t.style.height = (t.scrollHeight + 2) + "px";
}

/* Wipes every key this app writes (settings + saved queue), clears the
   in-memory state, empties the player and returns the page to its fresh,
   first-visit look. */
function clearStorage() {
  try { localStorage.removeItem(SETTINGS_KEY); } catch (_) {}
  try { localStorage.removeItem(QUEUE_KEY); } catch (_) {}

  settings = Object.assign({}, DEFAULTS);
  titleCache.clear();
  currentShuffled = [];
  currentPlaylistLabel = "";
  savedInput = "";
  lastParsedText = "";
  savedIndex = 0;
  activeIndex = -1;
  errorStreak = 0;
  if (skipTimer) { clearTimeout(skipTimer); skipTimer = 0; }

  /* Tear down the IFrame so no old video can keep playing behind the
     placeholder. */
  if (player) {
    /* destroy() removes the IFrame; ensurePlayer() builds a brand-new one on
       the next shuffle (ytReady stays true - the API script itself is still
       loaded and must not be "re-armed" into a wait that never resolves). */
    try { player.destroy(); } catch (_) {}
    player = null;
    playerReady = false;
    playerReadyPromise = null;
  }
  if (dom.ytHost) dom.ytHost.innerHTML = "";
  if (dom.playerBox) dom.playerBox.classList.remove("has-player");

  /* Restore the controls to their defaults and empty every field. */
  if (dom.playlistInput) { dom.playlistInput.value = ""; autoGrowInput(); }
  if (dom.sizeSelect) dom.sizeSelect.value = DEFAULTS.size;
  if (dom.autoplayToggle) dom.autoplayToggle.checked = DEFAULTS.autoplay;
  if (dom.loopToggle) dom.loopToggle.checked = DEFAULTS.loop;
  if (dom.queueFilter) dom.queueFilter.value = "";
  [dom.prevBtn, dom.nextBtn].forEach((b) => {
    if (b) b.disabled = true;
  });

  renderQueue();
  applySize();
  setStatus("Storage cleared - settings and queue are back to their defaults.", "ok");
  if (dom.playlistInput) dom.playlistInput.focus();
}

function bindEvents() {
  dom.shuffleBtn.addEventListener("click", doShuffle);

  dom.playlistInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); doShuffle(); }
  });
  dom.playlistInput.addEventListener("input", autoGrowInput);

  dom.sizeSelect.addEventListener("change", () => {
    settings.size = dom.sizeSelect.value;
    saveSettings();
    applySize();
  });
  dom.autoplayToggle.addEventListener("change", () => {
    settings.autoplay = dom.autoplayToggle.checked; saveSettings();
  });
  dom.loopToggle.addEventListener("change", () => {
    settings.loop = dom.loopToggle.checked; saveSettings(); applyLoop();
  });
  dom.prevBtn.addEventListener("click", () => stepVideo(-1));
  dom.nextBtn.addEventListener("click", () => stepVideo(1));
  if (dom.clearBtn) dom.clearBtn.addEventListener("click", clearStorage);

  dom.queueFilter.addEventListener("input", applyQueueFilter);

  /* Sized purely from viewport metrics, so window resize is the only trigger
     needed - no ResizeObserver, which would re-fire on every player resize
     and feed the new size back into the calculation. */
  let sizeRaf = 0;
  const queueSize = () => {
    if (sizeRaf) cancelAnimationFrame(sizeRaf);
    sizeRaf = requestAnimationFrame(() => { sizeRaf = 0; applySize(); });
  };

  window.addEventListener("resize", queueSize);
  window.addEventListener("orientationchange", queueSize);
  window.addEventListener("load", queueSize);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(queueSize).catch(() => {});
  }

  document.addEventListener("keydown", onKey);
}

/* ---------- init ---------- */
function init() {
  cacheDom();
  loadSettings();

  dom.sizeSelect.value = SIZE_MODES.indexOf(settings.size) !== -1 ? settings.size : "full";
  settings.size = dom.sizeSelect.value;
  saveSettings();
  dom.autoplayToggle.checked = settings.autoplay !== false;
  dom.loopToggle.checked = !!settings.loop;

  bindEvents();
  applySize();
  setStatus("Ready - paste a playlist and hit Shuffle.");
  restoreQueue();

  loadYTApi().catch((err) => {
    setStatus(err && err.message ? err.message : "Could not load YouTube.", "err");
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}