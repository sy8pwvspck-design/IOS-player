// Mochy Web Player — phase 1: core player and library.
// Local audio files are stored in this browser (IndexedDB) and played with the
// native <audio> element. Mochy's behaviour is followed where the Android app
// defines it: previous restarts a track after 3 s, holding next/previous
// changes speed (2x / 0.5x) until released, and repeat/shuffle work as in the app.

(() => {
  "use strict";

  const DB_NAME = "mochy-web";
  const STORE = "tracks";
  const PREFS_KEY = "mochy-web-prefs";
  const RESTART_THRESHOLD = 3;      // seconds before "previous" restarts the track
  const HOLD_DELAY = 300;           // ms a press must last to count as a hold
  const HOLD_FAST = 2;              // next held -> 2x
  const HOLD_SLOW = 0.5;            // previous held -> 0.5x

  const $ = (id) => document.getElementById(id);
  const els = {
    fileInput: $("file-input"), trackList: $("track-list"), empty: $("empty"),
    mini: $("mini"), miniOpen: $("mini-open"), miniCover: $("mini-cover"),
    miniTitle: $("mini-title"), miniArtist: $("mini-artist"),
    miniToggle: $("mini-toggle"), miniNext: $("mini-next"),
    player: $("player"), playerBg: $("player-bg"), playerClose: $("player-close"),
    cover: $("cover"), title: $("title"), artist: $("artist"),
    seek: $("seek"), timeNow: $("time-now"), timeTotal: $("time-total"),
    shuffle: $("shuffle"), prev: $("prev"), toggle: $("toggle"), next: $("next"),
    repeat: $("repeat"), volume: $("volume"),
    queue: $("queue"), queueOpen: $("queue-open"), queueClose: $("queue-close"),
    queueList: $("queue-list"), audio: $("audio"),
  };

  // ---------- state ----------
  const state = {
    library: [],          // [{ id, title, artist, blob }] in import order
    byId: new Map(),
    context: [],          // ids the current playback came from (unshuffled)
    order: [],            // ids in play order (shuffled when shuffle is on)
    index: -1,            // position in order
    shuffle: false,
    repeat: "off",        // "off" | "all" | "one"
    volume: 1,
    objectUrl: null,
    seeking: false,
    holdTimer: null,
    holding: null,        // null | "next" | "prev"
  };

  // ---------- preferences (localStorage, best effort) ----------
  function loadPrefs() {
    try {
      const p = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
      if (typeof p.shuffle === "boolean") state.shuffle = p.shuffle;
      if (["off", "all", "one"].includes(p.repeat)) state.repeat = p.repeat;
      if (typeof p.volume === "number") state.volume = Math.min(1, Math.max(0, p.volume));
    } catch { /* storage unavailable: keep defaults */ }
  }
  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        shuffle: state.shuffle, repeat: state.repeat, volume: state.volume,
      }));
    } catch { /* ignore */ }
  }

  // ---------- IndexedDB ----------
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function dbAll() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function dbPut(track) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(track);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async function dbDelete(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // ---------- helpers ----------
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

  // "Artist - Title.mp3" -> { artist, title }; anything else is the title alone.
  function parseName(filename) {
    const base = filename.replace(/\.[^.]+$/, "").trim();
    const parts = base.split(" - ");
    if (parts.length >= 2) {
      return { artist: parts[0].trim(), title: parts.slice(1).join(" - ").trim() };
    }
    return { artist: "Unknown artist", title: base || "Untitled" };
  }

  function fmt(sec) {
    if (!isFinite(sec) || sec < 0) return "0:00";
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = String(s % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
  }

  // A stable hue per track gives each track its own background colour until
  // artwork colour extraction arrives in a later phase.
  function hueFor(str) {
    let h = 0;
    for (const ch of str) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h % 360;
  }

  function track(id) { return state.byId.get(id); }
  function currentId() { return state.order[state.index]; }
  function current() { return track(currentId()); }

  // ---------- library ----------
  function renderLibrary() {
    els.trackList.replaceChildren();
    els.empty.hidden = state.library.length > 0;
    for (const t of state.library) {
      const li = document.createElement("li");
      li.dataset.id = t.id;
      if (t.id === currentId()) li.classList.add("current");
      li.innerHTML = `
        <div class="cover cover-md"></div>
        <div class="meta"><div class="title"></div><div class="artist"></div></div>
        <button class="remove" aria-label="Remove">&times;</button>`;
      li.querySelector(".title").textContent = t.title;
      li.querySelector(".artist").textContent = t.artist;
      li.querySelector(".cover").style.background =
        `linear-gradient(135deg, hsl(${hueFor(t.title)} 60% 35%), hsl(${hueFor(t.artist)} 70% 55%))`;
      li.addEventListener("click", (e) => {
        if (e.target.closest(".remove")) return;
        play(t.id, state.library.map((x) => x.id));
      });
      li.querySelector(".remove").addEventListener("click", () => removeTrack(t.id));
      els.trackList.appendChild(li);
    }
  }

  async function importFiles(files) {
    for (const file of files) {
      if (!file.type.startsWith("audio/") && !/\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i.test(file.name)) continue;
      const { title, artist } = parseName(file.name);
      const t = { id: uid(), title, artist, blob: file };
      await dbPut(t);
      state.library.push(t);
      state.byId.set(t.id, t);
    }
    renderLibrary();
    renderQueue();
  }

  async function removeTrack(id) {
    await dbDelete(id);
    state.library = state.library.filter((t) => t.id !== id);
    state.byId.delete(id);
    const wasPlaying = currentId() === id;
    state.context = state.context.filter((x) => x !== id);
    state.order = state.order.filter((x) => x !== id);
    if (wasPlaying) {
      if (state.order.length) {
        state.index = Math.min(state.index, state.order.length - 1);
        load(state.order[state.index], false);
      } else {
        stop();
      }
    } else {
      state.index = state.order.indexOf(currentId());
    }
    renderLibrary();
    renderQueue();
    updateChrome();
  }

  // ---------- playback ----------
  function buildOrder(ids, startId) {
    if (!state.shuffle) return ids.slice();
    const rest = ids.filter((x) => x !== startId);
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    return startId ? [startId, ...rest] : rest;
  }

  function play(id, context) {
    if (context) {
      state.context = context.slice();
      state.order = buildOrder(state.context, id);
      state.index = state.order.indexOf(id);
    } else {
      state.index = state.order.indexOf(id);
    }
    load(id, true);
  }

  function load(id, autoplay) {
    const t = track(id);
    if (!t) return;
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = URL.createObjectURL(t.blob);
    els.audio.src = state.objectUrl;
    els.audio.playbackRate = 1;
    els.audio.volume = state.volume;
    els.seek.value = 0;
    els.timeNow.textContent = "0:00";
    if (autoplay) els.audio.play().catch(() => {});
    updateChrome();
    renderLibrary();
    renderQueue();
    updateMediaSession();
  }

  function stop() {
    els.audio.pause();
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
    els.audio.removeAttribute("src");
    els.audio.load();
    state.index = -1;
    state.order = [];
    state.context = [];
    updateChrome();
    renderLibrary();
    renderQueue();
  }

  function next(fromEnd = false) {
    if (state.repeat === "one" && fromEnd) {
      els.audio.currentTime = 0;
      els.audio.play().catch(() => {});
      return;
    }
    if (state.index + 1 < state.order.length) {
      state.index += 1;
      load(currentId(), true);
    } else if (state.repeat === "all" && state.order.length) {
      state.index = 0;
      load(currentId(), true);
    } else if (fromEnd) {
      els.audio.pause();
      els.audio.currentTime = 0;
      updateChrome();
    }
  }

  function previous() {
    if (els.audio.currentTime > RESTART_THRESHOLD || state.index <= 0) {
      els.audio.currentTime = 0;
      return;
    }
    state.index -= 1;
    load(currentId(), true);
  }

  function togglePlay() {
    if (!els.audio.src) return;
    if (els.audio.paused) els.audio.play().catch(() => {});
    else els.audio.pause();
  }

  function setShuffle(on) {
    state.shuffle = on;
    const cur = currentId();
    state.order = buildOrder(state.context, cur);
    state.index = state.order.indexOf(cur);
    savePrefs();
    updateChrome();
    renderQueue();
  }

  function cycleRepeat() {
    state.repeat = state.repeat === "off" ? "all" : state.repeat === "all" ? "one" : "off";
    savePrefs();
    updateChrome();
  }

  // Holding next/previous changes speed until released, as in the Android app.
  function attachHold(button, action, rate) {
    const start = (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      state.holding = null;
      clearTimeout(state.holdTimer);
      state.holdTimer = setTimeout(() => {
        state.holding = action;
        els.audio.playbackRate = rate;
      }, HOLD_DELAY);
    };
    const end = () => {
      clearTimeout(state.holdTimer);
      if (state.holding === action) {
        state.holding = null;
        els.audio.playbackRate = 1;
      } else if (state.holding === null && pressing === action) {
        action === "next" ? next() : previous();
      }
      pressing = null;
    };
    let pressing = null;
    button.addEventListener("pointerdown", (e) => { pressing = action; start(e); });
    button.addEventListener("pointerup", end);
    button.addEventListener("pointerleave", () => {
      if (state.holding === action) { state.holding = null; els.audio.playbackRate = 1; }
      clearTimeout(state.holdTimer);
      pressing = null;
    });
    button.addEventListener("pointercancel", () => {
      clearTimeout(state.holdTimer);
      state.holding = null;
      els.audio.playbackRate = 1;
      pressing = null;
    });
  }

  // ---------- UI sync ----------
  function updateChrome() {
    const t = current();
    const playing = !els.audio.paused && !!els.audio.src;
    const symbol = playing ? "❚❚" : "▶";
    els.toggle.textContent = symbol;
    els.miniToggle.textContent = symbol;
    els.miniNext.textContent = "⏭";

    els.mini.hidden = !t;
    if (t) {
      els.miniTitle.textContent = t.title;
      els.miniArtist.textContent = t.artist;
      els.miniCover.style.background = coverGradient(t);
      els.title.textContent = t.title;
      els.artist.textContent = t.artist;
      els.cover.style.background = coverGradient(t);
      els.playerBg.style.background =
        `radial-gradient(circle at 30% 20%, hsl(${hueFor(t.title)} 70% 45%), transparent 60%)`;
    }

    els.shuffle.setAttribute("aria-pressed", String(state.shuffle));
    els.shuffle.classList.toggle("on", state.shuffle);
    els.repeat.textContent = `Repeat ${state.repeat}`;
    els.repeat.classList.toggle("on", state.repeat !== "off");
    els.volume.value = String(state.volume);
  }

  function coverGradient(t) {
    return `linear-gradient(135deg, hsl(${hueFor(t.title)} 60% 35%), hsl(${hueFor(t.artist)} 70% 55%))`;
  }

  function renderQueue() {
    els.queueList.replaceChildren();
    if (!state.order.length) {
      const p = document.createElement("p");
      p.className = "queue-empty";
      p.textContent = "Nothing in the queue. Pick a track to start.";
      els.queueList.appendChild(p);
      return;
    }
    state.order.forEach((id, i) => {
      const t = track(id);
      if (!t) return;
      const li = document.createElement("li");
      if (i === state.index) li.classList.add("current");
      li.innerHTML = `
        <div class="cover cover-sm"></div>
        <div class="meta"><div class="title"></div><div class="artist"></div></div>`;
      li.querySelector(".title").textContent = t.title;
      li.querySelector(".artist").textContent = t.artist;
      li.querySelector(".cover").style.background = coverGradient(t);
      li.addEventListener("click", () => {
        state.index = i;
        load(id, true);
      });
      els.queueList.appendChild(li);
    });
  }

  function updateMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const t = current();
    if (!t) { navigator.mediaSession.metadata = null; return; }
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist });
  }

  function setupMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    ms.setActionHandler("play", () => els.audio.play().catch(() => {}));
    ms.setActionHandler("pause", () => els.audio.pause());
    ms.setActionHandler("previoustrack", previous);
    ms.setActionHandler("nexttrack", () => next());
    ms.setActionHandler("seekto", (d) => { if (d.seekTime != null) els.audio.currentTime = d.seekTime; });
  }

  // ---------- wiring ----------
  function bind() {
    els.fileInput.addEventListener("change", async () => {
      const files = Array.from(els.fileInput.files || []);
      els.fileInput.value = "";
      if (files.length) await importFiles(files);
    });

    els.miniOpen.addEventListener("click", () => { els.player.hidden = false; });
    els.playerClose.addEventListener("click", () => { els.player.hidden = true; });
    els.queueOpen.addEventListener("click", () => { els.queue.hidden = false; renderQueue(); });
    els.queueClose.addEventListener("click", () => { els.queue.hidden = true; });

    els.toggle.addEventListener("click", togglePlay);
    els.miniToggle.addEventListener("click", togglePlay);
    els.miniNext.addEventListener("click", () => next());
    attachHold(els.next, "next", HOLD_FAST);
    attachHold(els.prev, "prev", HOLD_SLOW);

    els.shuffle.addEventListener("click", () => setShuffle(!state.shuffle));
    els.repeat.addEventListener("click", cycleRepeat);

    els.volume.addEventListener("input", () => {
      state.volume = Number(els.volume.value);
      els.audio.volume = state.volume;
      savePrefs();
    });

    els.seek.addEventListener("pointerdown", () => { state.seeking = true; });
    els.seek.addEventListener("input", () => {
      const d = els.audio.duration;
      if (isFinite(d)) els.timeNow.textContent = fmt((Number(els.seek.value) / 1000) * d);
    });
    els.seek.addEventListener("change", () => {
      const d = els.audio.duration;
      if (isFinite(d)) els.audio.currentTime = (Number(els.seek.value) / 1000) * d;
      state.seeking = false;
    });

    const a = els.audio;
    a.addEventListener("play", updateChrome);
    a.addEventListener("pause", updateChrome);
    a.addEventListener("ended", () => next(true));
    a.addEventListener("loadedmetadata", () => { els.timeTotal.textContent = fmt(a.duration); });
    a.addEventListener("timeupdate", () => {
      if (!state.seeking && isFinite(a.duration)) {
        els.seek.value = String(Math.round((a.currentTime / a.duration) * 1000));
        els.timeNow.textContent = fmt(a.currentTime);
      }
    });
    a.addEventListener("error", () => {
      // Unplayable file: skip to the next track instead of stalling.
      if (state.index + 1 < state.order.length) next();
    });

    setupMediaSession();
    window.addEventListener("keydown", (e) => {
      if (e.target.matches("input, textarea")) return;
      if (e.code === "Space") { e.preventDefault(); togglePlay(); }
    });
  }

  // ---------- boot ----------
  async function boot() {
    loadPrefs();
    bind();
    try {
      const saved = await dbAll();
      state.library = saved.sort((x, y) => x.title.localeCompare(y.title));
      state.library.forEach((t) => state.byId.set(t.id, t));
    } catch {
      // Storage blocked (private mode, for example): the app still works for this session.
    }
    els.audio.volume = state.volume;
    renderLibrary();
    updateChrome();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
  }

  boot();
})();
