// Mochy Web Player — lyrics: parsing LRC (synced) and plain text, finding the current
// line, and looking lyrics up on LRCLIB (free, no key needed) when a song has none.
//
// Exposes window.MochyLyrics = { parseLrc, currentIndex, fetchLrclib }.

(() => {
  "use strict";

  // LRC lines look like "[01:23.45]words". One line can carry several timestamps.
  // Returns [{ time (seconds), text }] sorted by time, or null when there are none.
  function parseLrc(text) {
    const stampRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    const lines = [];
    for (const raw of (text || "").split(/\r?\n/)) {
      const stamps = [];
      let last = 0;
      stampRe.lastIndex = 0;
      let m;
      while ((m = stampRe.exec(raw))) {
        const frac = m[3] ? Number(m[3].padEnd(3, "0")) / 1000 : 0;
        stamps.push(Number(m[1]) * 60 + Number(m[2]) + frac);
        last = stampRe.lastIndex;
      }
      if (!stamps.length) continue;
      const content = raw.slice(last).trim();
      for (const time of stamps) lines.push({ time, text: content });
    }
    if (!lines.length) return null;
    lines.sort((a, b) => a.time - b.time);
    return lines;
  }

  // Index of the last line whose time has passed, or -1 before the first line.
  function currentIndex(lines, time) {
    let lo = 0, hi = lines.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= time) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  // Looks a song up on LRCLIB. Resolves to { lyrics } (synced LRC text when available,
  // otherwise plain text), or null when nothing is found. Throws on network failure.
  async function fetchLrclib({ title, artist, album, duration }) {
    const base = "https://lrclib.net/api";
    const pick = (item) => (item && (item.syncedLyrics || item.plainLyrics)) || null;

    const exact = new URLSearchParams({ track_name: title, artist_name: artist });
    if (album) exact.set("album_name", album);
    if (duration) exact.set("duration", String(Math.round(duration)));
    let res = await fetch(`${base}/get?${exact}`);
    if (res.ok) {
      const lyrics = pick(await res.json());
      if (lyrics) return { lyrics };
    } else if (res.status !== 404) {
      throw new Error(`LRCLIB responded ${res.status}`);
    }

    const search = new URLSearchParams({ track_name: title, artist_name: artist });
    res = await fetch(`${base}/search?${search}`);
    if (!res.ok) return null;
    const list = await res.json();
    const hit = list.find((x) => x.syncedLyrics) || list.find((x) => x.plainLyrics);
    const lyrics = pick(hit);
    return lyrics ? { lyrics } : null;
  }

  window.MochyLyrics = { parseLrc, currentIndex, fetchLrclib };
})();
