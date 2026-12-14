// Mochy Web Player — reads song details (title, artist, album, cover art) from the
// start of an audio file. Supports ID3v2 (MP3 and others), FLAC (Vorbis comments and
// pictures), and MP4/M4A (iTunes-style atoms). Only the tag bytes are read, so large
// files stay fast. Also derives an accent colour from the cover for the theme.
//
// Exposes window.MochyTags = { read(file), accentFromBlob(blob) }.

(() => {
  "use strict";

  const latin1 = new TextDecoder("iso-8859-1");
  const utf8 = new TextDecoder("utf-8");

  const str = (bytes, start, len) => latin1.decode(bytes.subarray(start, start + len));
  const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  function decodeText(bytes, enc) {
    if (enc === 1) {
      if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
      if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
      return new TextDecoder("utf-16le").decode(bytes);
    }
    if (enc === 2) return new TextDecoder("utf-16be").decode(bytes);
    if (enc === 0) return latin1.decode(bytes);
    return utf8.decode(bytes);
  }

  // Index of the first terminator for an encoding (one null byte, or two for UTF-16).
  function findTerminator(bytes, enc, start) {
    const wide = enc === 1 || enc === 2;
    const step = wide ? 2 : 1;
    for (let i = start; i + (wide ? 1 : 0) < bytes.length; i += step) {
      if (bytes[i] === 0 && (!wide || bytes[i + 1] === 0)) return i;
    }
    return bytes.length;
  }

  const clean = (s) => (s || "").replace(/\0+/g, "").trim();

  // ---------- ID3v2 ----------
  const syncsafe = (b) => (b[0] << 21) | (b[1] << 14) | (b[2] << 7) | b[3];

  // USLT: unsynchronised lyrics. Layout: encoding, language (3), descriptor, text.
  function uslt(body) {
    const enc = body[0];
    const end = findTerminator(body, enc, 4);
    const start = end + (enc === 1 || enc === 2 ? 2 : 1);
    return decodeText(body.subarray(start), enc).replace(/\0+$/, "");
  }

  // SYLT: synchronised lyrics. Only millisecond timestamps are used (format 2);
  // they become LRC lines so the same parser handles them.
  function sylt(body) {
    const enc = body[0];
    if (body[4] !== 2) return null; // timestamp format byte: 2 = milliseconds
    const wide = enc === 1 || enc === 2;
    const term = wide ? 2 : 1;
    let p = findTerminator(body, enc, 6) + term; // skip the descriptor
    const dv = view(body);
    const lines = [];
    while (p < body.length) {
      const end = findTerminator(body, enc, p);
      const text = clean(decodeText(body.subarray(p, end), enc));
      p = end + term;
      if (p + 4 > body.length) break;
      const ms = dv.getUint32(p);
      p += 4;
      const minutes = Math.floor(ms / 60000);
      const seconds = ((ms % 60000) / 1000).toFixed(2).padStart(5, "0");
      lines.push(`[${String(minutes).padStart(2, "0")}:${seconds}]${text}`);
    }
    return lines.length ? lines.join("\n") : null;
  }

  // Lyrics with timestamps are kept as synced; anything else is plain text.
  const lyricsKind = (text) => (/\[\d{1,3}:\d{2}/.test(text) ? "synced" : "plain");

  function readId3Frame(id, body, tags) {
    const textFrame = () => clean(decodeText(body.subarray(1), body[0]));
    if (id === "TIT2" || id === "TT2") tags.title ||= textFrame();
    else if (id === "TPE1" || id === "TP1") tags.artist ||= textFrame();
    else if (id === "TALB" || id === "TAL") tags.album ||= textFrame();
    else if (id === "SYLT") { const s = sylt(body); if (s) tags.synced ||= s; }
    else if (id === "USLT") { const u = uslt(body).trim(); if (u) tags.plain ||= u; }
    else if (id === "APIC") {
      const enc = body[0];
      let p = 1;
      const mimeEnd = body.indexOf(0, p);
      const mime = str(body, p, mimeEnd - p);
      p = mimeEnd + 1;
      const pictureType = body[p];
      p += 1;
      p = findTerminator(body, enc, p) + (enc === 1 || enc === 2 ? 2 : 1);
      const data = body.subarray(p);
      if (!data.length || mime.includes("-->")) return;
      if (pictureType === 3 || !tags.cover) {
        tags.cover = { mime: mime || "image/jpeg", data };
      }
    }
  }

  async function readId3(file) {
    const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (head.length < 10 || str(head, 0, 3) !== "ID3") return null;
    const major = head[3];
    const size = syncsafe(head.subarray(6, 10));
    const data = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
    const headerSize = major === 2 ? 6 : 10;
    const tags = {};
    let pos = 0;
    while (pos + headerSize <= data.length && data[pos] !== 0) {
      let id, frameSize;
      if (major === 2) {
        id = str(data, pos, 3);
        frameSize = (data[pos + 3] << 16) | (data[pos + 4] << 8) | data[pos + 5];
      } else {
        id = str(data, pos, 4);
        const sizeBytes = data.subarray(pos + 4, pos + 8);
        frameSize = major === 4 ? syncsafe(sizeBytes) : view(sizeBytes).getUint32(0);
      }
      pos += headerSize;
      if (frameSize <= 0 || pos + frameSize > data.length) break;
      readId3Frame(id, data.subarray(pos, pos + frameSize), tags);
      pos += frameSize;
    }
    return tags;
  }

  // ---------- FLAC ----------
  function readVorbisComments(body, tags) {
    const dv = view(body);
    let p = 0;
    p += 4 + dv.getUint32(p, true); // vendor string
    const count = dv.getUint32(p, true);
    p += 4;
    for (let i = 0; i < count && p + 4 <= body.length; i++) {
      const len = dv.getUint32(p, true);
      p += 4;
      const entry = utf8.decode(body.subarray(p, p + len));
      p += len;
      const eq = entry.indexOf("=");
      if (eq < 0) continue;
      const key = entry.slice(0, eq).toUpperCase();
      const value = clean(entry.slice(eq + 1));
      if (key === "TITLE") tags.title ||= value;
      else if (key === "ARTIST") tags.artist ||= value;
      else if (key === "ALBUM") tags.album ||= value;
      else if (key === "LYRICS" || key === "UNSYNCEDLYRICS") {
        const text = entry.slice(eq + 1).trim();
        if (text) tags[lyricsKind(text)] ||= text;
      }
    }
  }

  function readFlacPicture(body, tags) {
    const dv = view(body);
    const pictureType = dv.getUint32(0);
    let p = 4;
    const mimeLen = dv.getUint32(p); p += 4;
    const mime = str(body, p, mimeLen); p += mimeLen;
    const descLen = dv.getUint32(p); p += 4 + descLen;
    p += 16; // width, height, colour depth, colour count
    const dataLen = dv.getUint32(p); p += 4;
    const data = body.subarray(p, p + dataLen);
    if (data.length && (pictureType === 3 || !tags.cover)) {
      tags.cover = { mime: mime || "image/jpeg", data };
    }
  }

  async function readFlac(file) {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (str(head, 0, 4) !== "fLaC") return null;
    const tags = {};
    let pos = 4;
    let last = false;
    while (!last && pos + 4 <= file.size) {
      const h = new Uint8Array(await file.slice(pos, pos + 4).arrayBuffer());
      last = (h[0] & 0x80) !== 0;
      const type = h[0] & 0x7f;
      const len = (h[1] << 16) | (h[2] << 8) | h[3];
      pos += 4;
      if (type === 4 || type === 6) {
        const body = new Uint8Array(await file.slice(pos, pos + len).arrayBuffer());
        if (type === 4) readVorbisComments(body, tags);
        else readFlacPicture(body, tags);
      }
      pos += len;
    }
    return tags;
  }

  // ---------- MP4 / M4A ----------
  // Lists the child boxes between start and end of a byte array.
  function boxes(bytes, start, end) {
    const out = [];
    const dv = view(bytes);
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p);
      const type = str(bytes, p + 4, 4);
      let header = 8;
      if (size === 1) { size = Number(dv.getBigUint64(p + 8)); header = 16; }
      else if (size === 0) size = end - p;
      if (size < header || p + size > end) break;
      out.push({ type, body: p + header, end: p + size });
      p += size;
    }
    return out;
  }

  function findIlst(bytes, start, end) {
    for (const b of boxes(bytes, start, end)) {
      if (b.type === "ilst") return b;
      if (b.type === "moov" || b.type === "udta") {
        const r = findIlst(bytes, b.body, b.end);
        if (r) return r;
      } else if (b.type === "meta") {
        const r = findIlst(bytes, b.body + 4, b.end); // meta has 4 bytes of version/flags
        if (r) return r;
      }
    }
    return null;
  }

  async function findTopBox(file, name) {
    let p = 0;
    while (p + 8 <= file.size) {
      const h = new Uint8Array(await file.slice(p, p + 16).arrayBuffer());
      const dv = view(h);
      let size = dv.getUint32(0);
      const type = str(h, 4, 4);
      if (size === 1) size = Number(dv.getBigUint64(8));
      else if (size === 0) size = file.size - p;
      if (size < 8) return null;
      if (type === name) return { start: p, end: Math.min(p + size, file.size) };
      p += size;
    }
    return null;
  }

  async function readMp4(file) {
    const ftyp = new Uint8Array(await file.slice(4, 8).arrayBuffer());
    if (str(ftyp, 0, 4) !== "ftyp") return null;
    const moov = await findTopBox(file, "moov");
    if (!moov) return {};
    const bytes = new Uint8Array(await file.slice(moov.start, moov.end).arrayBuffer());
    const ilst = findIlst(bytes, 0, bytes.length);
    const tags = {};
    if (!ilst) return tags;
    for (const item of boxes(bytes, ilst.body, ilst.end)) {
      const data = boxes(bytes, item.body, item.end).find((b) => b.type === "data");
      if (!data) continue;
      const flags = view(bytes).getUint32(data.body);
      const value = bytes.subarray(data.body + 8, data.end);
      if (item.type === "©nam") tags.title ||= clean(utf8.decode(value));
      else if (item.type === "©ART") tags.artist ||= clean(utf8.decode(value));
      else if (item.type === "©alb") tags.album ||= clean(utf8.decode(value));
      else if (item.type === "©lyr") {
        const text = utf8.decode(value).replace(/\0+$/, "").trim();
        if (text) tags[lyricsKind(text)] ||= text;
      }
      else if (item.type === "covr" && value.length && !tags.cover) {
        tags.cover = { mime: flags === 14 ? "image/png" : "image/jpeg", data: value };
      }
    }
    return tags;
  }

  // ---------- public ----------
  // Returns { title?, artist?, album?, cover?: Blob } for whatever the file contains.
  async function read(file) {
    try {
      const tags = (await readId3(file)) || (await readFlac(file)) || (await readMp4(file)) || {};
      const out = { title: tags.title, artist: tags.artist, album: tags.album };
      const lyrics = tags.synced || tags.plain;
      if (lyrics) out.lyrics = lyrics;
      if (tags.cover) out.cover = new Blob([tags.cover.data], { type: tags.cover.mime });
      return out;
    } catch {
      return {};
    }
  }

  // ---------- accent colour from artwork ----------
  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return { h, s, l };
  }

  // Picks the most common saturated colour in the artwork, then keeps it readable on a dark UI.
  async function accentFromBlob(blob) {
    try {
      const bitmap = await createImageBitmap(blob);
      const size = 24;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0, size, size);
      bitmap.close?.();
      const px = ctx.getImageData(0, 0, size, size).data;

      const buckets = new Map();
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (let i = 0; i < px.length; i += 4) {
        const r = px[i], g = px[i + 1], b = px[i + 2];
        sr += r; sg += g; sb += b; n++;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        if (max < 50 || (max - min) < 40) continue; // skip dark, grey, and washed-out pixels
        const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
        const bucket = buckets.get(key) || { count: 0, r: 0, g: 0, b: 0 };
        bucket.count++; bucket.r += r; bucket.g += g; bucket.b += b;
        buckets.set(key, bucket);
      }

      let base;
      if (buckets.size) {
        const best = [...buckets.values()].sort((a, b) => b.count - a.count)[0];
        base = { r: best.r / best.count, g: best.g / best.count, b: best.b / best.count };
      } else {
        base = { r: sr / n, g: sg / n, b: sb / n };
      }

      const hsl = rgbToHsl(base.r, base.g, base.b);
      const s = Math.max(0.35, Math.min(0.85, hsl.s));
      const l = Math.max(0.38, Math.min(0.68, hsl.l));
      return {
        color: `hsl(${Math.round(hsl.h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`,
        ink: l > 0.58 ? "#1b1224" : "#ffffff",
      };
    } catch {
      return null;
    }
  }

  window.MochyTags = { read, accentFromBlob };
})();
