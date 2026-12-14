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

**Phase 3 (done):** import from music apps (from exported files)

- **Spotify:** Exportify CSV exports, or the JSON playlists in a Spotify data download
- **Apple Music:** the text export from the Music app (Export Playlist), or Library.xml
- Preview the playlists in a file, choose which to import, and see how many songs match your library
- Songs you don't have yet are kept in the playlist as "waiting for file" and fill in automatically when you add those files later

Matching ignores case, accents, punctuation, and bracketed text such as "(Remastered)". It works best when your files are named "Artist - Title". Song details (planned earlier) now improve matching too.

**Phase 4 (done):** song details

- Reads title, artist, and album from inside MP3 (ID3), FLAC, and M4A/AAC files
- Shows each song's cover art, with a colour taken from the artwork that tints the player
- Reads tags for songs added earlier when the app opens

**Phase 5 (done):** lyrics

- Synced lyrics: the current line is highlighted as the song plays, and tapping a line jumps to it
- Plain lyrics when a song has no timings
- Lyrics are read from the song file (ID3 SYLT/USLT, FLAC, and M4A tags), from an imported .lrc file, or looked up on LRCLIB when a song has none
- Lyric timing can be adjusted earlier or later (0.5 s steps), saved per song
- Lyrics are saved with the song, so they work offline once found

**Phase 6 (done):** YouTube player

- Add a YouTube link with **+ YouTube** (watch, youtu.be, shorts, and live links work)
- Videos play inside the player through YouTube's official embed player, on the page
- Titles and thumbnails come from YouTube's public oEmbed data
- Only the video plays: no audio extraction or downloads. YouTube's own ads and restrictions apply, and background play depends on the browser

**Not yet included:** drag-to-reorder, word-by-word lyrics, audio effects (equalizer, reverb, crossfade), and live connections to Spotify and Apple Music. These are planned for later phases.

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
