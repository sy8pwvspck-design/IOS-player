# Mochy Web Player

A web version of [Mochy Music](https://github.com/realidkroo/Mochy-Music), the open-source Android music player. This project rebuilds the app's core player for the browser, one phase at a time.

## Status

**Phase 1 (done):** core player and library

- Import audio files from your device (stored in this browser)
- Playback with play/pause, previous, next, seek, and volume
- Holding next or previous changes speed (2x / 0.5x) until released, as in the Android app
- Previous restarts the track after 3 seconds
- Shuffle and repeat (off, all, one)
- Queue sheet: see what's playing next, and tap to jump
- Lock-screen and media-key controls, where the browser supports them
- Works offline once loaded (app shell cached; audio stays on the device)

**Phase 2 (done):** playlists and search

- Create, rename, and delete playlists
- Add songs to playlists from the Songs tab (+), remove them, and reorder them (up/down)
- Play a playlist in order, or shuffled
- Search songs by title or artist, and playlists by name

**Not yet included:** album art and tag reading, drag-to-reorder, synced lyrics, audio effects (equalizer, reverb, crossfade), and the online sources (Spotify, Apple Music, JioSaavn, Navidrome, and others). These are planned for later phases.

## Running it

Serve the folder over HTTP (service workers and IndexedDB need it, so opening the file directly won't work fully). For example:

```
python3 -m http.server 8080
```

Then open http://localhost:8080. On a phone, host the folder on any static host (GitHub Pages, for example) and open it in the browser.

## Files

- `index.html`: layout (library, mini player, full player, queue)
- `styles.css`: theme, with light and dark modes
- `app.js`: playback, queue, library and playlist storage, search, and controls
- `sw.js`: offline caching of the app shell
- `manifest.webmanifest`: install-to-home-screen metadata

## License

GPL-3.0, the same license as Mochy Music. See `LICENSE`.
