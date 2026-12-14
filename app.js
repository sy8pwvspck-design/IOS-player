// Mochy Web Player — phases 1 and 2: library, playlists and search.
// Audio files and playlists are stored in this browser (IndexedDB) and played with
// the native <audio> element. Mochy's behaviour is followed where the Android app
// defines it: previous restarts a track after 3 s, holding next/previous changes
// speed (2x / 0.5x) until released, and repeat/shuffle work as in the app.

(() => {
  "use strict";

  const DB_NAME = "mochy-web";
  const DB_VERSION = 2;
  const TRACKS = "tracks";
  const PLAYLISTS = "playlists";
  const PREFS_KEY = "mochy-web-prefs";
  const RESTART_THRESHOLD = 3;      // seconds before "previous" restarts the track
  const HOLD_DELAY = 300;           // ms a press must last to count as a hold
  const HOLD_FAST = 2;              // next held -> 2x
  const HOLD_SLOW = 0.5;            // previous held -> 0.5x

  const $ = (id) => document.getElementById(id);
  const els = {
    fileInput: $("file-input"), tabs: document.querySelectorAll(".tab"),
    viewSongs: $("view-songs"), viewPlaylists: $("view-playlists"), viewSearch: $("view-search"),
    trackList: $("track-list"), empty: $("empty"),
    newPlaylist: $("new-playlist"), playlistList: $("playlist-list"), playlistsEmpty: $("playlists-empty"),
    search: $("search"), searchHint: $("search-hint"), searchNone: $("search-none"),
    searchPlaylistsHead: $("search-playlists-head"), searchPlaylists: $("search-playlists"),
    searchSongsHead: $("search-songs-head"), searchSongs: $("search-songs"),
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
    plSheet: $("playlist-sheet"), plName: $("playlist-name"), plCount: $("playlist-count"),
    plClose: $("playlist-close"), plPlay: $("playlist-play"), plShuffle: $("playlist-shuffle"),
    plRename: $("playlist-rename"), plDelete: $("playlist-delete"), plTracks: $("playlist-tracks"),
    addSheet: $("add-sheet"), addList: $("add-list"), addClose: $("add-close"), addNew: $("add-new"),
  };

  // ---------- state ----------
  const state = {
    library: [],          // [{ id, title, artist, blob }]
    byId: new Map(),
    playlists: [],        // [{ id, name, trackIds, createdAt }]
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
    tab: "songs",
    openPlaylistId: null,
    addTrackId: null,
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
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains(TRACKS)) d.createObjectStore(TRACKS, { keyPath: "id" });
          if (!d.objectStoreNames.contains(PLAYLISTS)) d.createObjectStore(PLAYLISTS, { keyPath: "id" });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  async function dbRun(store, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  const dbAll = (store) => dbRun(store, "readonly", (s) => s.getAll());
  const dbPut = (store, value) => dbRun(store, "readwrite", (s) => s.put(value));
  const dbDelete = (store, id) => dbRun(store, "readwrite", (s) => s.delete(id));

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

  // A stable hue per track gives each track its own colour until
  // artwork colour extraction arrives in a later phase.
  function hueFor(str) {
    let h = 0;
    for (const ch of str) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h % 360;
  }
  function coverGradient(t) {
    return `linear-gradient(135deg, hsl(${hueFor(t.title)} 60% 35%), hsl(${hueFor(t.artist)} 70% 55%))`;
  }
  function plural(n, word) { return `${n} ${word}${n === 1 ? "" : "s"}`; }

  function track(id) { return state.byId.get(id); }
  function currentId() { return state.order[state.index]; }
  function current() { return track(currentId()); }
  function playlistById(id) { return state.playlists.find((p) => p.id === id); }

  // A row for a track, with optional action buttons and a tap handler.
  function trackRow(t, { actions = [], onActivate } = {}) {
    const li = document.createElement("li");
    li.dataset.id = t.id;
    if (t.id === currentId()) li.classList.add("current");

    const cover = document.createElement("div");
    cover.className = "cover cover-md";
    cover.style.background = coverGradient(t);

    const meta = document.createElement("div");
    meta.className = "meta";
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = t.title;
    const artist = document.createElement("div");
    artist.className = "artist";
    artist.textContent = t.artist;
    meta.append(title, artist);

    li.append(cover, meta);
    for (const a of actions) {
      const b = document.createElement("button");
      b.className = "row-btn";
      b.textContent = a.label;
      b.setAttribute("aria-label", a.aria);
      b.disabled = !!a.disabled;
      b.addEventListener("click", (e) => { e.stopPropagation(); a.onClick(); });
      li.append(b);
    }
    if (onActivate) li.addEventListener("click", onActivate);
    return li;
  }

  function emptyItem(text) {
    const p = document.createElement("p");
    p.className = "queue-empty";
    p.textContent = text;
    return p;
  }

  // ---------- library (songs) ----------
  function renderSongs() {
    els.trackList.replaceChildren();
    els.empty.hidden = state.library.length > 0;
    for (const t of state.library) {
      els.trackList.append(trackRow(t, {
        onActivate: () => play(t.id, state.library.map((x) => x.id)),
        actions: [
          { label: "+", aria: "Add to playlist", onClick: () => openAddSheet(t.id) },
          { label: "×", aria: "Remove from library", onClick: () => removeTrack(t.id) },
        ],
      }));
    }
  }

  async function importFiles(files) {
    for (const file of files) {
      if (!file.type.startsWith("audio/") && !/\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i.test(file.name)) continue;
      const { title, artist } = parseName(file.name);
      const t = { id: uid(), title, artist, blob: file };
      await dbPut(TRACKS, t);
      state.library.push(t);
      state.byId.set(t.id, t);
    }
    refreshAll();
  }

  async function removeTrack(id) {
    await dbDelete(TRACKS, id);
    state.library = state.library.filter((t) => t.id !== id);
    state.byId.delete(id);

    // Drop the track from every playlist that holds it.
    for (const pl of state.playlists) {
      if (pl.trackIds.includes(id)) {
        pl.trackIds = pl.trackIds.filter((x) => x !== id);
        await dbPut(PLAYLISTS, pl);
      }
    }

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
    refreshAll();
  }

  // ---------- playlists ----------
  async function createPlaylist(name) {
    const clean = name.trim();
    if (!clean) return null;
    const pl = { id: uid(), name: clean, trackIds: [], createdAt: Date.now() };
    await dbPut(PLAYLISTS, pl);
    state.playlists.push(pl);
    state.playlists.sort((a, b) => a.createdAt - b.createdAt);
    return pl;
  }

  async function savePlaylist(pl) {
    await dbPut(PLAYLISTS, pl);
  }

  function renderPlaylists() {
    els.playlistList.replaceChildren();
    els.playlistsEmpty.hidden = state.playlists.length > 0;
    for (const pl of state.playlists) {
      els.playlistList.append(playlistRow(pl, () => openPlaylistSheet(pl.id)));
    }
  }

  function playlistRow(pl, onActivate) {
    const li = document.createElement("li");
    const cover = document.createElement("div");
    cover.className = "cover cover-md";
    cover.style.background = `linear-gradient(135deg, hsl(${hueFor(pl.name)} 55% 30%), hsl(${hueFor(pl.name)} 65% 50%))`;
    const meta = document.createElement("div");
    meta.className = "meta";
    const name = document.createElement("div");
    name.className = "title";
    name.textContent = pl.name;
    const count = document.createElement("div");
    count.className = "artist";
    count.textContent = plural(pl.trackIds.filter((id) => state.byId.has(id)).length, "song");
    meta.append(name, count);
    li.append(cover, meta);
    li.addEventListener("click", onActivate);
    return li;
  }

  function playablePlaylistIds(pl) {
    return pl.trackIds.filter((id) => state.byId.has(id));
  }

  function playPlaylist(pl, forceShuffle) {
    const ids = playablePlaylistIds(pl);
    if (!ids.length) return;
    if (forceShuffle) {
      const start = ids[Math.floor(Math.random() * ids.length)];
      play(start, ids, true);
    } else {
      play(ids[0], ids);
    }
  }

  function openPlaylistSheet(id) {
    state.openPlaylistId = id;
    els.plSheet.hidden = false;
    renderPlaylistSheet();
  }

  function renderPlaylistSheet() {
    const pl = playlistById(state.openPlaylistId);
    if (!pl) { els.plSheet.hidden = true; return; }
    els.plName.textContent = pl.name;
    const ids = playablePlaylistIds(pl);
    els.plCount.textContent = plural(ids.length, "song");
    els.plPlay.disabled = !ids.length;
    els.plShuffle.disabled = !ids.length;
    els.plTracks.replaceChildren();
    if (!pl.trackIds.length) {
      els.plTracks.append(emptyItem("This playlist is empty. Use + on a song in the Songs tab to add it."));
      return;
    }
    pl.trackIds.forEach((tid, i) => {
      const t = track(tid);
      if (!t) return;
      els.plTracks.append(trackRow(t, {
        onActivate: () => play(t.id, playablePlaylistIds(pl)),
        actions: [
          { label: "↑", aria: "Move up", disabled: i === 0, onClick: () => movePlaylistTrack(pl, i, -1) },
          { label: "↓", aria: "Move down", disabled: i === pl.trackIds.length - 1, onClick: () => movePlaylistTrack(pl, i, 1) },
          { label: "×", aria: "Remove from playlist", onClick: () => removeFromPlaylist(pl, i) },
        ],
      }));
    });
  }

  async function movePlaylistTrack(pl, index, dir) {
    const target = index + dir;
    if (target < 0 || target >= pl.trackIds.length) return;
    [pl.trackIds[index], pl.trackIds[target]] = [pl.trackIds[target], pl.trackIds[index]];
    await savePlaylist(pl);
    refreshAll();
  }

  async function removeFromPlaylist(pl, index) {
    pl.trackIds.splice(index, 1);
    await savePlaylist(pl);
    refreshAll();
  }

  async function addToPlaylist(pl, trackId) {
    if (!pl.trackIds.includes(trackId)) {
      pl.trackIds.push(trackId);
      await savePlaylist(pl);
    }
    refreshAll();
  }

  async function renamePlaylist(pl) {
    const name = window.prompt("Playlist name", pl.name);
    if (name && name.trim()) {
      pl.name = name.trim();
      await savePlaylist(pl);
      refreshAll();
    }
  }

  async function deletePlaylist(pl) {
    if (!window.confirm(`Delete "${pl.name}"? Your songs stay in the library.`)) return;
    await dbDelete(PLAYLISTS, pl.id);
    state.playlists = state.playlists.filter((p) => p.id !== pl.id);
    if (state.openPlaylistId === pl.id) {
      state.openPlaylistId = null;
      els.plSheet.hidden = true;
    }
    refreshAll();
  }

  // ---------- add-to-playlist sheet ----------
  function openAddSheet(trackId) {
    state.addTrackId = trackId;
    els.addSheet.hidden = false;
    renderAddSheet();
  }

  function renderAddSheet() {
    els.addList.replaceChildren();
    if (!state.playlists.length) {
      els.addList.append(emptyItem("No playlists yet. Create one above."));
      return;
    }
    for (const pl of state.playlists) {
      const already = pl.trackIds.includes(state.addTrackId);
      const row = playlistRow(pl, () => {
        if (already) return;
        addToPlaylist(pl, state.addTrackId);
        els.addSheet.hidden = true;
      });
      if (already) row.classList.add("muted-row");
      els.addList.append(row);
    }
  }

  async function newPlaylistFlow(thenAddTrack) {
    const name = window.prompt("Playlist name");
    const pl = await createPlaylist(name || "");
    if (!pl) return;
    if (thenAddTrack && state.addTrackId) {
      pl.trackIds.push(state.addTrackId);
      await savePlaylist(pl);
      els.addSheet.hidden = true;
    }
    refreshAll();
  }

  // ---------- search ----------
  function renderSearch() {
    const q = els.search.value.trim().toLowerCase();
    els.searchPlaylists.replaceChildren();
    els.searchSongs.replaceChildren();
    if (!q) {
      els.searchHint.hidden = false;
      els.searchNone.hidden = true;
      for (const el of [els.searchPlaylistsHead, els.searchPlaylists, els.searchSongsHead, els.searchSongs]) el.hidden = true;
      return;
    }
    const pls = state.playlists.filter((p) => p.name.toLowerCase().includes(q));
    const songs = state.library.filter((t) =>
      t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q));

    for (const pl of pls) els.searchPlaylists.append(playlistRow(pl, () => openPlaylistSheet(pl.id)));
    for (const t of songs) {
      els.searchSongs.append(trackRow(t, {
        onActivate: () => play(t.id, songs.map((x) => x.id)),
        actions: [{ label: "+", aria: "Add to playlist", onClick: () => openAddSheet(t.id) }],
      }));
    }

    els.searchHint.hidden = true;
    els.searchPlaylistsHead.hidden = !pls.length;
    els.searchPlaylists.hidden = !pls.length;
    els.searchSongsHead.hidden = !songs.length;
    els.searchSongs.hidden = !songs.length;
    els.searchNone.hidden = pls.length + songs.length > 0;
  }

  function showTab(name) {
    state.tab = name;
    els.viewSongs.hidden = name !== "songs";
    els.viewPlaylists.hidden = name !== "playlists";
    els.viewSearch.hidden = name !== "search";
    for (const t of els.tabs) {
      const on = t.dataset.tab === name;
      t.setAttribute("aria-selected", String(on));
      t.classList.toggle("on", on);
    }
    if (name === "search") els.search.focus({ preventScroll: true });
    refreshAll();
  }

  // ---------- playback ----------
  function buildOrder(ids, startId, shuffleOn = state.shuffle) {
    if (!shuffleOn) return ids.slice();
    const rest = ids.filter((x) => x !== startId);
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    return startId ? [startId, ...rest] : rest;
  }

  // Starts playback of `id`. With `context`, the queue becomes that list.
  // `forceShuffle` shuffles this queue without changing the global shuffle setting.
  function play(id, context, forceShuffle) {
    if (context) {
      state.context = context.slice();
      state.order = buildOrder(state.context, id, forceShuffle ?? state.shuffle);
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
    refreshAll();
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
    refreshAll();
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
    state.order = buildOrder(state.context, cur, on);
    state.index = state.order.indexOf(cur);
    savePrefs();
    updateChrome();
    refreshAll();
  }

  function cycleRepeat() {
    state.repeat = state.repeat === "off" ? "all" : state.repeat === "all" ? "one" : "off";
    savePrefs();
    updateChrome();
  }

  // Holding next/previous changes speed until released, as in the Android app.
  function attachHold(button, action, rate) {
    let pressing = null;
    const cancelHold = () => {
      if (state.holding === action) {
        state.holding = null;
        els.audio.playbackRate = 1;
      }
    };
    button.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      pressing = action;
      state.holding = null;
      clearTimeout(state.holdTimer);
      state.holdTimer = setTimeout(() => {
        state.holding = action;
        els.audio.playbackRate = rate;
      }, HOLD_DELAY);
    });
    button.addEventListener("pointerup", () => {
      clearTimeout(state.holdTimer);
      if (state.holding === action) {
        cancelHold();
      } else if (pressing === action) {
        action === "next" ? next() : previous();
      }
      pressing = null;
    });
    button.addEventListener("pointerleave", () => {
      clearTimeout(state.holdTimer);
      cancelHold();
      pressing = null;
    });
    button.addEventListener("pointercancel", () => {
      clearTimeout(state.holdTimer);
      cancelHold();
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

  function renderQueue() {
    els.queueList.replaceChildren();
    if (!state.order.length) {
      els.queueList.append(emptyItem("Nothing in the queue. Pick a track to start."));
      return;
    }
    state.order.forEach((id, i) => {
      const t = track(id);
      if (!t) return;
      const li = trackRow(t, { onActivate: () => { state.index = i; load(id, true); } });
      if (i === state.index) li.classList.add("current");
      els.queueList.append(li);
    });
  }

  // Re-renders everything that depends on the library, playlists or current track.
  function refreshAll() {
    if (state.tab === "songs") renderSongs();
    if (state.tab === "playlists") renderPlaylists();
    if (state.tab === "search") renderSearch();
    if (!els.queue.hidden) renderQueue();
    if (!els.plSheet.hidden) renderPlaylistSheet();
    if (!els.addSheet.hidden) renderAddSheet();
    els.empty.hidden = state.library.length > 0;
    updateChrome();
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

    for (const t of els.tabs) t.addEventListener("click", () => showTab(t.dataset.tab));

    els.newPlaylist.addEventListener("click", () => newPlaylistFlow(false));
    els.search.addEventListener("input", renderSearch);

    els.plClose.addEventListener("click", () => { els.plSheet.hidden = true; state.openPlaylistId = null; });
    els.plPlay.addEventListener("click", () => {
      const pl = playlistById(state.openPlaylistId);
      if (pl) playPlaylist(pl, false);
    });
    els.plShuffle.addEventListener("click", () => {
      const pl = playlistById(state.openPlaylistId);
      if (pl) playPlaylist(pl, true);
    });
    els.plRename.addEventListener("click", () => {
      const pl = playlistById(state.openPlaylistId);
      if (pl) renamePlaylist(pl);
    });
    els.plDelete.addEventListener("click", () => {
      const pl = playlistById(state.openPlaylistId);
      if (pl) deletePlaylist(pl);
    });

    els.addClose.addEventListener("click", () => { els.addSheet.hidden = true; });
    els.addNew.addEventListener("click", () => newPlaylistFlow(true));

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
      const [tracks, playlists] = await Promise.all([dbAll(TRACKS), dbAll(PLAYLISTS)]);
      state.library = tracks.sort((x, y) => x.title.localeCompare(y.title));
      state.library.forEach((t) => state.byId.set(t.id, t));
      state.playlists = playlists.sort((a, b) => a.createdAt - b.createdAt);
    } catch {
      // Storage blocked (private mode, for example): the app still works for this session.
    }
    els.audio.volume = state.volume;
    showTab("songs");
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
  }

  boot();
})();
