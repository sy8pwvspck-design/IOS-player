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
    lyricsOpen: $("lyrics-open"), lyricsSheet: $("lyrics-sheet"), lyricsClose: $("lyrics-close"),
    lyricsBody: $("lyrics-body"), lyricEarlier: $("lyric-earlier"), lyricLater: $("lyric-later"),
    lyricDelay: $("lyric-delay"), lyricsFind: $("lyrics-find"), lyricsFile: $("lyrics-file"),
    importOpen: $("import-open"), importSheet: $("import-sheet"), importClose: $("import-close"),
    importFile: $("import-file"), importPreview: $("import-preview"), importGo: $("import-go"),
    toast: $("toast"), ytPanel: $("yt-panel"), youtubeAdd: $("youtube-add"),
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
    importBatch: [],      // parsed playlists waiting to be confirmed: [{ name, entries, service, include }]
    lyricIndex: -1,       // line highlighted in the lyrics sheet
    mode: "audio",        // "audio" (files) | "youtube" (embedded YouTube player)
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
  // Cover art when the song has it, otherwise a gradient unique to the song.
  function coverGradient(t) {
    if (t.coverUrl) return `url("${t.coverUrl}") center / cover no-repeat`;
    return `linear-gradient(135deg, hsl(${hueFor(t.title)} 60% 35%), hsl(${hueFor(t.artist)} 70% 55%))`;
  }

  // Only the stored fields go to IndexedDB (object URLs are per session).
  function persistable(t) {
    const { id, title, artist, album, blob, cover, accent, tagsRead, duration,
      lyrics, lyricsSource, lyricsChecked, lyricDelay, kind, videoId } = t;
    return { id, title, artist, album, blob, cover, accent, tagsRead, duration,
      lyrics, lyricsSource, lyricsChecked, lyricDelay, kind, videoId };
  }

  // Sets the player's accent colour from the current song's artwork.
  function applyAccent(t) {
    const root = document.documentElement.style;
    if (t && t.accent) {
      root.setProperty("--accent", t.accent.color);
      root.setProperty("--accent-ink", t.accent.ink);
    } else {
      root.removeProperty("--accent");
      root.removeProperty("--accent-ink");
    }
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

  const AUDIO_FILE = /\.(mp3|m4a|aac|flac|ogg|oga|opus|wav|aif|aiff|alac)$/i;

  async function importFiles(files) {
    let added = 0;
    let skipped = 0;
    for (const file of files) {
      if (!AUDIO_FILE.test(file.name) && !(file.type || "").startsWith("audio/")) {
        skipped++;
        continue;
      }
      added++;
      const { title, artist } = parseName(file.name);
      const t = { id: uid(), title, artist, blob: file, tagsRead: false };
      await enrichTrack(t);
      await dbPut(TRACKS, persistable(t));
      state.library.push(t);
      state.byId.set(t.id, t);
    }
    await resolvePending();
    refreshAll();
    if (!added) {
      showToast("No audio files were chosen. Pick .mp3, .m4a, .flac or .wav files from the Files app.");
    } else if (skipped) {
      showToast(`Added ${added} song${added === 1 ? "" : "s"}. ${skipped} file${skipped === 1 ? " wasn't" : "s weren't"} audio and ${skipped === 1 ? "was" : "were"} skipped.`);
    } else {
      showToast(`Added ${added} song${added === 1 ? "" : "s"}.`);
    }
  }

  // Reads title, artist, album, and cover from the file, and derives the accent colour.
  async function enrichTrack(t) {
    const tags = await window.MochyTags.read(t.blob);
    if (tags.title) t.title = tags.title;
    if (tags.artist) t.artist = tags.artist;
    if (tags.album) t.album = tags.album;
    if (tags.cover) t.cover = tags.cover;
    if (tags.lyrics && !t.lyrics) { t.lyrics = tags.lyrics; t.lyricsSource = "tags"; }
    if (t.cover) {
      t.coverUrl = URL.createObjectURL(t.cover);
      t.accent = await window.MochyTags.accentFromBlob(t.cover);
    }
    t.tagsRead = true;
  }

  // Reads tags for songs imported before tag reading existed.
  async function scanTags() {
    let done = 0;
    for (const t of state.library) {
      if (t.tagsRead) continue;
      await enrichTrack(t);
      await dbPut(TRACKS, persistable(t));
      if (++done % 10 === 0) refreshAll();
    }
    if (done) {
      await resolvePending();
      refreshAll();
    }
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
    const waiting = pl.trackIds.filter((id) => pl.pending && pl.pending[id]).length;
    els.plCount.textContent = plural(ids.length, "song") + (waiting ? ` · ${waiting} waiting for ${waiting === 1 ? "file" : "files"}` : "");
    els.plPlay.disabled = !ids.length;
    els.plShuffle.disabled = !ids.length;
    els.plTracks.replaceChildren();
    if (!pl.trackIds.length) {
      els.plTracks.append(emptyItem("This playlist is empty. Use + on a song in the Songs tab to add it."));
      return;
    }
    pl.trackIds.forEach((tid, i) => {
      const t = track(tid);
      const p = pl.pending && pl.pending[tid];
      if (!t && !p) return;
      const actions = [
        { label: "↑", aria: "Move up", disabled: i === 0, onClick: () => movePlaylistTrack(pl, i, -1) },
        { label: "↓", aria: "Move down", disabled: i === pl.trackIds.length - 1, onClick: () => movePlaylistTrack(pl, i, 1) },
        { label: "×", aria: "Remove from playlist", onClick: () => removeFromPlaylist(pl, i) },
      ];
      if (t) {
        els.plTracks.append(trackRow(t, { onActivate: () => play(t.id, playablePlaylistIds(pl)), actions }));
      } else {
        const row = trackRow({
          id: tid, title: p.title,
          artist: `${p.artist || "Unknown artist"} · waiting for file`,
        }, { actions });
        row.classList.add("pending");
        els.plTracks.append(row);
      }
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
    const [id] = pl.trackIds.splice(index, 1);
    if (pl.pending) delete pl.pending[id];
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

  // ---------- import from music apps (exported files) ----------
  // Spotify: Exportify CSV, or the JSON playlists in a Spotify data download.
  // Apple Music: the tab-separated text from "Export Playlist", or Library.xml.
  // Songs that aren't in the library yet are kept as "waiting" entries in the
  // playlist, in their original order, and filled in when a matching file is added.

  function openImportSheet() {
    state.importBatch = [];
    els.importPreview.replaceChildren();
    els.importGo.disabled = true;
    els.importFile.value = "";
    els.importSheet.hidden = false;
  }

  async function readText(file) {
    const buf = await file.arrayBuffer();
    const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(buf);
    return new TextDecoder("utf-8").decode(buf);
  }

  // Returns an array of { name, entries: [{ title, artist }], service }.
  async function parseImportFile(file) {
    const text = (await readText(file)).replace(/^﻿/, "");
    const head = text.trimStart();
    const name = file.name.replace(/\.[^.]+$/, "");
    if (head.startsWith("<?xml") || head.startsWith("<plist")) return parsePlist(text);
    if (head.startsWith("{") || head.startsWith("[")) return parseSpotifyJson(text);
    const firstLine = head.split(/\r?\n/)[0];
    if (firstLine.includes("\t")) return [parseAppleText(text, name)];
    if (firstLine.includes(",")) return [parseSpotifyCsv(text, name)];
    throw new Error(`Couldn't recognise ${file.name}. Use a Spotify or Apple Music export.`);
  }

  function parseSpotifyJson(text) {
    const data = JSON.parse(text);
    const lists = Array.isArray(data) ? data : (data.playlists || []);
    const out = [];
    for (const pl of lists) {
      const entries = [];
      for (const it of pl.items || []) {
        const tr = it && it.track;
        if (tr && tr.trackName) entries.push({ title: tr.trackName, artist: tr.artistName || "" });
      }
      out.push({ name: pl.name || "Spotify playlist", entries, service: "Spotify" });
    }
    if (!out.length) throw new Error("No playlists found in that Spotify file.");
    return out;
  }

  // Minimal CSV parser that handles quoted fields and line breaks inside quotes.
  function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else { quoted = false; }
        } else {
          field += c;
        }
      } else if (c === '"') {
        quoted = true;
      } else if (c === ",") {
        row.push(field); field = "";
      } else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(field); rows.push(row); row = []; field = "";
      } else {
        field += c;
      }
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.some((cell) => cell.trim()));
  }

  function parseSpotifyCsv(text, name) {
    const rows = parseCsv(text);
    const header = (rows.shift() || []).map((h) => h.trim().toLowerCase());
    const ti = header.indexOf("track name");
    const ai = header.findIndex((h) => h.startsWith("artist name"));
    if (ti < 0) throw new Error(`"${name}" doesn't look like a Spotify CSV export.`);
    const entries = rows
      .filter((r) => r[ti])
      .map((r) => ({ title: r[ti].trim(), artist: (r[ai] || "").split(/[;,]/)[0].trim() }));
    return { name, entries, service: "Spotify" };
  }

  function parseAppleText(text, name) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const header = (lines.shift() || "").split("\t").map((h) => h.trim().toLowerCase());
    const ni = header.indexOf("name");
    const ai = header.indexOf("artist");
    if (ni < 0) throw new Error(`"${name}" doesn't look like an Apple Music export.`);
    const entries = lines
      .map((l) => l.split("\t"))
      .filter((c) => c[ni] && c[ni].trim())
      .map((c) => ({ title: c[ni].trim(), artist: (c[ai] || "").trim() }));
    return { name, entries, service: "Apple Music" };
  }

  // Converts a plist node (as in Library.xml) into plain JS values.
  function plistValue(node) {
    switch (node.tagName) {
      case "dict": {
        const o = {};
        let key = null;
        for (const c of node.children) {
          if (c.tagName === "key") key = c.textContent;
          else if (key !== null) o[key] = plistValue(c);
        }
        return o;
      }
      case "array": return Array.from(node.children, plistValue);
      case "true": return true;
      case "false": return false;
      default: return node.textContent;
    }
  }

  function parsePlist(text) {
    const doc = new DOMParser().parseFromString(text, "text/xml");
    const root = doc.querySelector("plist > dict");
    if (!root) throw new Error("That XML file isn't an Apple Music library.");
    const lib = plistValue(root);
    const tracks = lib.Tracks || {};
    const out = [];
    for (const pl of lib.Playlists || []) {
      if (pl.Master || pl.Folder || !Array.isArray(pl["Playlist Items"])) continue;
      const entries = [];
      for (const item of pl["Playlist Items"]) {
        const tr = tracks[String(item["Track ID"])];
        if (tr && tr.Name) entries.push({ title: tr.Name, artist: tr.Artist || "" });
      }
      out.push({ name: pl.Name || "Playlist", entries, service: "Apple Music" });
    }
    if (!out.length) throw new Error("No playlists found in that library file.");
    return out;
  }

  // Normalises titles and artists so "Song (Remastered)" matches "Song",
  // accents and punctuation are ignored, and non-Latin text still works.
  function normText(s) {
    return (s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
      .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
      .replace(/\b(feat|ft|featuring)\b.*$/, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  }

  function buildIndex(tracks) {
    const map = new Map();
    for (const t of tracks) {
      const key = normText(t.title);
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({ track: t, artist: normText(t.artist) });
    }
    return map;
  }

  function findMatch(entry, index) {
    const cands = index.get(normText(entry.title));
    if (!cands) return null;
    const want = normText(entry.artist);
    const unknown = "unknown artist";
    if (!want && cands.length === 1) return cands[0].track;
    const byArtist = cands.find((c) => c.artist !== unknown && want &&
      (c.artist === want || c.artist.includes(want) || want.includes(c.artist)));
    if (byArtist) return byArtist.track;
    const anon = cands.filter((c) => c.artist === unknown);
    return anon.length === 1 ? anon[0].track : null;
  }

  // Fills in "waiting" entries from playlists when their songs are now in the library.
  async function resolvePending() {
    const index = buildIndex(state.library);
    for (const pl of state.playlists) {
      if (!pl.pending) continue;
      let changed = false;
      pl.trackIds = pl.trackIds.map((id) => {
        const p = pl.pending[id];
        if (!p) return id;
        const hit = findMatch(p, index);
        if (!hit) return id;
        delete pl.pending[id];
        changed = true;
        return hit.id;
      });
      if (changed) await savePlaylist(pl);
    }
  }

  function uniqueName(name) {
    const taken = new Set(state.playlists.map((p) => p.name));
    if (!taken.has(name)) return name;
    let n = 2;
    while (taken.has(`${name} (${n})`)) n++;
    return `${name} (${n})`;
  }

  function renderImportPreview() {
    els.importPreview.replaceChildren();
    const index = buildIndex(state.library);
    state.importBatch.forEach((item) => {
      const matched = item.entries.filter((e) => findMatch(e, index)).length;
      const row = document.createElement("label");
      row.className = "import-row";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = item.include;
      cb.addEventListener("change", () => {
        item.include = cb.checked;
        els.importGo.disabled = !state.importBatch.some((x) => x.include);
      });
      const meta = document.createElement("div");
      meta.className = "meta";
      const title = document.createElement("div");
      title.className = "title";
      title.textContent = item.name;
      const sub = document.createElement("div");
      sub.className = "artist";
      sub.textContent = `${item.service} · ${matched} of ${item.entries.length} songs in your library`;
      meta.append(title, sub);
      row.append(cb, meta);
      els.importPreview.append(row);
    });
    els.importGo.disabled = !state.importBatch.some((x) => x.include);
  }

  async function commitImport() {
    const index = buildIndex(state.library);
    let made = 0, matched = 0, waiting = 0;
    for (const item of state.importBatch) {
      if (!item.include) continue;
      const pl = { id: uid(), name: uniqueName(item.name), trackIds: [], pending: {}, createdAt: Date.now() + made };
      for (const e of item.entries) {
        const hit = findMatch(e, index);
        if (hit) {
          pl.trackIds.push(hit.id);
          matched++;
        } else {
          const pid = `pending:${uid()}`;
          pl.trackIds.push(pid);
          pl.pending[pid] = { title: e.title, artist: e.artist };
          waiting++;
        }
      }
      await savePlaylist(pl);
      state.playlists.push(pl);
      made++;
    }
    state.playlists.sort((a, b) => a.createdAt - b.createdAt);
    state.importBatch = [];
    els.importSheet.hidden = true;
    refreshAll();
    showToast(`Imported ${made} playlist${made === 1 ? "" : "s"}: ${matched} songs matched` +
      (waiting ? `, ${waiting} waiting for ${waiting === 1 ? "file" : "files"}.` : "."));
  }

  let toastTimer = null;
  function showToast(text) {
    els.toast.textContent = text;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 4500);
  }

  // ---------- lyrics ----------
  // Lyrics come from the file's tags, an imported .lrc file, or LRCLIB. They are
  // kept with the song, so they work offline once found.

  function syncedLines(t) {
    if (!t || !t.lyrics) return null;
    if (t._lyricsSource !== t.lyrics) {
      t._lines = window.MochyLyrics.parseLrc(t.lyrics);
      t._lyricsSource = t.lyrics;
    }
    return t._lines;
  }

  function renderLyrics() {
    const t = current();
    els.lyricsBody.replaceChildren();
    state.lyricIndex = -1;
    els.lyricDelay.textContent = `Delay ${((t && t.lyricDelay) || 0).toFixed(1)}s`;

    if (!t) {
      els.lyricsBody.append(lyricsEmpty("Play a song to see its lyrics."));
      return;
    }
    const lines = syncedLines(t);
    if (lines) {
      lines.forEach((line) => {
        const p = document.createElement("p");
        p.className = "lyric-line";
        p.textContent = line.text || "♪";
        p.addEventListener("click", () => {
          media.currentTime = Math.max(0, line.time + (t.lyricDelay || 0));
        });
        els.lyricsBody.append(p);
      });
      highlightLyric(true);
    } else if (t.lyrics) {
      const wrap = document.createElement("div");
      wrap.className = "lyrics-plain";
      for (const para of t.lyrics.split(/\n\s*\n/)) {
        if (!para.trim()) continue;
        const p = document.createElement("p");
        p.textContent = para.trim();
        wrap.append(p);
      }
      els.lyricsBody.append(wrap);
    } else {
      const note = navigator.onLine
        ? "No lyrics for this song yet. Try Find online, or import an .lrc file."
        : "No lyrics saved for this song. Connect to find them online, or import an .lrc file.";
      els.lyricsBody.append(lyricsEmpty(note));
    }
  }

  function lyricsEmpty(text) {
    const p = document.createElement("p");
    p.className = "lyrics-empty";
    p.textContent = text;
    return p;
  }

  // Marks the line for the current playback position, and keeps it in view.
  function highlightLyric(force = false) {
    if (els.lyricsSheet.hidden) return;
    const t = current();
    const lines = syncedLines(t);
    if (!lines) return;
    const idx = window.MochyLyrics.currentIndex(lines, media.currentTime - (t.lyricDelay || 0));
    if (idx === state.lyricIndex && !force) return;
    const nodes = els.lyricsBody.querySelectorAll(".lyric-line");
    if (nodes[state.lyricIndex]) nodes[state.lyricIndex].classList.remove("current");
    state.lyricIndex = idx;
    const node = nodes[idx];
    if (node) {
      node.classList.add("current");
      node.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }

  async function setLyricDelay(delta) {
    const t = current();
    if (!t) return;
    t.lyricDelay = Math.round(((t.lyricDelay || 0) + delta) * 10) / 10;
    els.lyricDelay.textContent = `Delay ${t.lyricDelay.toFixed(1)}s`;
    highlightLyric(true);
    await dbPut(TRACKS, persistable(t));
  }

  async function importLyricsFile(file) {
    const t = current();
    if (!t) return;
    const text = (await readText(file)).replace(/^﻿/, "").trim();
    if (!text) { showToast("That file is empty."); return; }
    t.lyrics = text;
    t.lyricsSource = "file";
    t.lyricsChecked = true;
    await dbPut(TRACKS, persistable(t));
    renderLyrics();
    showToast(syncedLines(t) ? "Synced lyrics imported." : "Lyrics imported (no timings found).");
  }

  // Looks the current song up on LRCLIB. `quiet` runs it automatically, without messages.
  async function findLyricsOnline(t, { quiet = false } = {}) {
    if (!navigator.onLine) {
      if (!quiet) showToast("You're offline. Connect to look up lyrics.");
      return;
    }
    if (!quiet) showToast("Looking up lyrics…");
    try {
      const result = await window.MochyLyrics.fetchLrclib({
        title: t.title, artist: t.artist, album: t.album, duration: t.duration,
      });
      if (result && result.lyrics) {
        t.lyrics = result.lyrics;
        t.lyricsSource = "lrclib";
      }
      t.lyricsChecked = true;
      await dbPut(TRACKS, persistable(t));
      if (current() === t && !els.lyricsSheet.hidden) renderLyrics();
      if (!quiet) showToast(result && result.lyrics ? "Lyrics found." : "No lyrics found for this song.");
    } catch {
      if (!quiet) showToast("Couldn't reach the lyrics service. Try again later.");
    }
  }

  function maybeFetchLyrics(t) {
    if (t.kind === "youtube" || t.lyrics || t.lyricsChecked) return;
    findLyricsOnline(t, { quiet: true });
  }

  function openLyrics() {
    if (!current()) { showToast("Play a song to see its lyrics."); return; }
    els.lyricsSheet.hidden = false;
    renderLyrics();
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

  // ---------- media: audio files and the YouTube player behind one interface ----------
  // The rest of the app talks to `media`, which routes to whichever is playing. The YouTube
  // player reports through the <audio> element's events (play, pause, timeupdate, ended, error),
  // so the same handlers work for both.
  const yt = { player: null, ready: false, loading: null, state: -1, videoId: null, timer: null, durationShared: false };
  const isYt = () => state.mode === "youtube";
  const ytCall = (fn, ...args) => (yt.ready && yt.player && typeof yt.player[fn] === "function" ? yt.player[fn](...args) : undefined);

  const media = {
    get paused() { return isYt() ? !(yt.state === 1 || yt.state === 3) : els.audio.paused; },
    get currentTime() { return isYt() ? Number(ytCall("getCurrentTime")) || 0 : els.audio.currentTime; },
    set currentTime(v) { if (isYt()) ytCall("seekTo", v, true); else els.audio.currentTime = v; },
    get duration() { return isYt() ? Number(ytCall("getDuration")) || NaN : els.audio.duration; },
    get src() { return isYt() ? `youtube:${yt.videoId}` : els.audio.src; },
    set src(v) { els.audio.src = v; },
    set playbackRate(r) { if (isYt()) ytCall("setPlaybackRate", r); else els.audio.playbackRate = r; },
    set volume(v) { if (isYt()) ytCall("setVolume", Math.round(v * 100)); else els.audio.volume = v; },
    play() { if (isYt()) { ytCall("playVideo"); return Promise.resolve(); } return els.audio.play(); },
    pause() { if (isYt()) ytCall("pauseVideo"); else els.audio.pause(); },
    removeAttribute(name) { els.audio.removeAttribute(name); },
    load() { els.audio.load(); },
  };

  // Accepts a YouTube link (watch, youtu.be, shorts, live, embed) or a bare 11-character ID.
  function youtubeId(input) {
    const s = (input || "").trim();
    const m = s.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
    return /^[A-Za-z0-9_-]{11}$/.test(s) ? s : null;
  }

  function loadYtApi() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (!yt.loading) {
      yt.loading = new Promise((resolve, reject) => {
        const prev = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = () => { if (prev) prev(); resolve(); };
        const s = document.createElement("script");
        s.src = "https://www.youtube.com/iframe_api";
        s.onerror = () => { yt.loading = null; reject(new Error("YouTube player couldn't load")); };
        document.head.append(s);
      });
    }
    return yt.loading;
  }

  function ensureYtPlayer() {
    if (yt.player) return Promise.resolve(yt.player);
    return loadYtApi().then(() => new Promise((resolve) => {
      yt.player = new window.YT.Player("yt-host", {
        width: "100%",
        height: "100%",
        playerVars: { playsinline: 1, controls: 0, rel: 0, modestbranding: 1, iv_load_policy: 3 },
        events: {
          onReady: () => { yt.ready = true; resolve(yt.player); },
          onStateChange: (e) => ytStateChanged(e.data),
          onError: () => els.audio.dispatchEvent(new Event("error")),
        },
      });
    }));
  }

  function ytStateChanged(s) {
    const prev = yt.state;
    yt.state = s;
    if (s === 1 && prev !== 1) els.audio.dispatchEvent(new Event("play"));
    if (s === 2 && prev !== 2) els.audio.dispatchEvent(new Event("pause"));
    if (s === 0) els.audio.dispatchEvent(new Event("ended"));
  }

  // The YouTube player doesn't fire time events, so poll it and report like an <audio> element.
  function startYtTicker() {
    stopYtTicker();
    yt.timer = setInterval(() => {
      if (!isYt()) return;
      const d = media.duration;
      if (isFinite(d) && d > 0 && !yt.durationShared) {
        yt.durationShared = true;
        els.audio.dispatchEvent(new Event("loadedmetadata"));
      }
      els.audio.dispatchEvent(new Event("timeupdate"));
    }, 250);
  }

  function stopYtTicker() {
    clearInterval(yt.timer);
    yt.timer = null;
  }

  async function loadYoutube(t, autoplay) {
    els.audio.pause();
    els.audio.removeAttribute("src");
    els.audio.load();
    state.mode = "youtube";
    yt.videoId = t.videoId;
    yt.durationShared = false;
    yt.state = -1;
    els.ytPanel.hidden = false;
    els.cover.hidden = true;
    try {
      const player = await ensureYtPlayer();
      if (autoplay) player.loadVideoById(t.videoId);
      else player.cueVideoById(t.videoId);
      player.setVolume(Math.round(state.volume * 100));
      startYtTicker();
    } catch {
      showToast("Couldn't load the YouTube player. Check your connection.");
      els.audio.dispatchEvent(new Event("error"));
    }
  }

  // Leaves YouTube mode, so the audio element can play files again.
  function ytStop() {
    stopYtTicker();
    ytCall("stopVideo");
    state.mode = "audio";
    yt.videoId = null;
    yt.state = -1;
    els.ytPanel.hidden = true;
    els.cover.hidden = false;
  }

  async function addYoutubeLink() {
    const input = window.prompt("Paste a YouTube link");
    if (!input) return;
    const id = youtubeId(input);
    if (!id) {
      showToast("That doesn't look like a YouTube link.");
      return;
    }
    let title = "YouTube video";
    let artist = "YouTube";
    try {
      const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}&format=json`);
      if (res.ok) {
        const d = await res.json();
        title = d.title || title;
        artist = d.author_name || artist;
      }
    } catch { /* offline: keep the defaults */ }
    const t = { id: uid(), kind: "youtube", videoId: id, title, artist, blob: null, tagsRead: true };
    t.coverUrl = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    await dbPut(TRACKS, persistable(t));
    state.library.push(t);
    state.byId.set(t.id, t);
    refreshAll();
    showToast(`Added "${title}".`);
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
    if (state.objectUrl) {
      URL.revokeObjectURL(state.objectUrl);
      state.objectUrl = null;
    }
    if (t.kind === "youtube") {
      loadYoutube(t, autoplay);
    } else {
      if (isYt()) ytStop();
      state.objectUrl = URL.createObjectURL(t.blob);
      media.src = state.objectUrl;
      media.playbackRate = 1;
      media.volume = state.volume;
      if (autoplay) media.play().catch(() => {});
    }
    els.seek.value = 0;
    els.timeNow.textContent = "0:00";
    applyAccent(t);
    updateChrome();
    refreshAll();
    updateMediaSession();
    if (!els.lyricsSheet.hidden) renderLyrics();
    maybeFetchLyrics(t);
  }

  function stop() {
    if (isYt()) ytStop();
    media.pause();
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
    els.audio.removeAttribute("src");
    els.audio.load();
    state.index = -1;
    state.order = [];
    state.context = [];
    applyAccent(null);
    updateChrome();
    refreshAll();
  }

  function next(fromEnd = false) {
    if (state.repeat === "one" && fromEnd) {
      media.currentTime = 0;
      media.play().catch(() => {});
      return;
    }
    if (state.index + 1 < state.order.length) {
      state.index += 1;
      load(currentId(), true);
    } else if (state.repeat === "all" && state.order.length) {
      state.index = 0;
      load(currentId(), true);
    } else if (fromEnd) {
      media.pause();
      media.currentTime = 0;
      updateChrome();
    }
  }

  function previous() {
    if (media.currentTime > RESTART_THRESHOLD || state.index <= 0) {
      media.currentTime = 0;
      return;
    }
    state.index -= 1;
    load(currentId(), true);
  }

  function togglePlay() {
    if (!media.src) return;
    if (media.paused) media.play().catch(() => {});
    else media.pause();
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
        media.playbackRate = 1;
      }
    };
    button.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      pressing = action;
      state.holding = null;
      clearTimeout(state.holdTimer);
      state.holdTimer = setTimeout(() => {
        state.holding = action;
        media.playbackRate = rate;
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
    const playing = !media.paused && !!media.src;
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
      const glow = t.accent ? t.accent.color : `hsl(${hueFor(t.title)} 70% 45%)`;
      els.playerBg.style.background = `radial-gradient(circle at 30% 20%, ${glow}, transparent 60%)`;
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
    ms.setActionHandler("play", () => media.play().catch(() => {}));
    ms.setActionHandler("pause", () => media.pause());
    ms.setActionHandler("previoustrack", previous);
    ms.setActionHandler("nexttrack", () => next());
    ms.setActionHandler("seekto", (d) => { if (d.seekTime != null) media.currentTime = d.seekTime; });
  }

  // ---------- wiring ----------
  function bind() {
    els.fileInput.addEventListener("change", async () => {
      const files = Array.from(els.fileInput.files || []);
      els.fileInput.value = "";
      if (files.length) await importFiles(files);
    });

    for (const t of els.tabs) t.addEventListener("click", () => showTab(t.dataset.tab));

    els.youtubeAdd.addEventListener("click", addYoutubeLink);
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

    els.importOpen.addEventListener("click", openImportSheet);
    els.importClose.addEventListener("click", () => { els.importSheet.hidden = true; state.importBatch = []; });
    els.importFile.addEventListener("change", async () => {
      const files = Array.from(els.importFile.files || []);
      els.importFile.value = "";
      for (const f of files) {
        try {
          const parsed = await parseImportFile(f);
          state.importBatch = state.importBatch.concat(parsed.map((p) => ({ ...p, include: true })));
        } catch (err) {
          showToast(err.message || `Couldn't read ${f.name}`);
        }
      }
      renderImportPreview();
    });
    els.importGo.addEventListener("click", commitImport);

    els.lyricsOpen.addEventListener("click", openLyrics);
    els.lyricsClose.addEventListener("click", () => { els.lyricsSheet.hidden = true; });
    els.lyricEarlier.addEventListener("click", () => setLyricDelay(-0.5));
    els.lyricLater.addEventListener("click", () => setLyricDelay(0.5));
    els.lyricsFind.addEventListener("click", () => {
      const t = current();
      if (t) findLyricsOnline(t);
    });
    els.lyricsFile.addEventListener("change", async () => {
      const file = els.lyricsFile.files && els.lyricsFile.files[0];
      els.lyricsFile.value = "";
      if (file) await importLyricsFile(file);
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
      media.volume = state.volume;
      savePrefs();
    });

    els.seek.addEventListener("pointerdown", () => { state.seeking = true; });
    els.seek.addEventListener("input", () => {
      const d = media.duration;
      if (isFinite(d)) els.timeNow.textContent = fmt((Number(els.seek.value) / 1000) * d);
    });
    els.seek.addEventListener("change", () => {
      const d = media.duration;
      if (isFinite(d)) media.currentTime = (Number(els.seek.value) / 1000) * d;
      state.seeking = false;
    });

    const a = els.audio;
    a.addEventListener("play", updateChrome);
    a.addEventListener("pause", updateChrome);
    a.addEventListener("ended", () => next(true));
    a.addEventListener("loadedmetadata", () => {
      els.timeTotal.textContent = fmt(media.duration);
      const t = current();
      if (t && isFinite(media.duration)) t.duration = media.duration;
    });
    a.addEventListener("timeupdate", () => {
      const d = media.duration;
      if (!state.seeking && isFinite(d)) {
        els.seek.value = String(Math.round((media.currentTime / d) * 1000));
        els.timeNow.textContent = fmt(media.currentTime);
      }
      highlightLyric();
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
      state.library.forEach((t) => {
        state.byId.set(t.id, t);
        if (t.cover) t.coverUrl = URL.createObjectURL(t.cover);
        else if (t.kind === "youtube") t.coverUrl = `https://i.ytimg.com/vi/${t.videoId}/hqdefault.jpg`;
      });
      state.playlists = playlists.sort((a, b) => a.createdAt - b.createdAt);
      state.playlists.forEach((p) => { p.pending = p.pending || {}; });
    } catch {
      // Storage blocked (private mode, for example): the app still works for this session.
    }
    media.volume = state.volume;
    showTab("songs");
    scanTags();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
  }

  boot();
})();
