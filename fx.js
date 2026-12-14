// Mochy Web Player — audio effects: a five-band equaliser and a reverb, built on the Web
// Audio API. The <audio> element is routed through: EQ bands -> reverb (dry/wet) -> output.
//
// Exposes window.MochyFx = { attach(audioEl), setBand(i, db), setReverb(mix), bands, presets, state }.

(() => {
  "use strict";

  const FREQS = [60, 230, 910, 3600, 14000];
  const BAND_LABELS = ["60 Hz", "230 Hz", "910 Hz", "3.6 kHz", "14 kHz"];
  const PRESETS = {
    Flat: [0, 0, 0, 0, 0],
    "Bass boost": [6, 4, 1, 0, 0],
    "Treble boost": [0, 0, 1, 4, 6],
    Vocal: [-2, 0, 3, 3, 0],
    Loudness: [4, 2, -1, 2, 4],
  };

  const fx = {
    ctx: null,
    source: null,
    bands: FREQS.map(() => null),
    dry: null,
    wet: null,
    convolver: null,
    out: null,
    state: { gains: [0, 0, 0, 0, 0], reverb: 0 },
    labels: BAND_LABELS,
    presets: PRESETS,
    frequencies: FREQS,
  };

  // Stereo impulse with an exponential decay: a simple, cheap room.
  function impulse(ctx, seconds = 2.2) {
    const rate = ctx.sampleRate;
    const length = Math.floor(rate * seconds);
    const buf = ctx.createBuffer(2, length, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, 3);
      }
    }
    return buf;
  }

  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem("mochy-web-fx") || "null");
      if (saved && Array.isArray(saved.gains) && saved.gains.length === FREQS.length) {
        fx.state.gains = saved.gains.map((g) => Math.max(-12, Math.min(12, Number(g) || 0)));
      }
      if (typeof saved?.reverb === "number") fx.state.reverb = Math.max(0, Math.min(1, saved.reverb));
    } catch { /* storage unavailable: keep defaults */ }
  }

  function save() {
    try { localStorage.setItem("mochy-web-fx", JSON.stringify(fx.state)); } catch { /* ignore */ }
  }

  // Connects the audio element once. Safe to call repeatedly.
  function attach(audioEl) {
    if (fx.ctx || !(window.AudioContext || window.webkitAudioContext)) return false;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    fx.ctx = new Ctx();
    fx.source = fx.ctx.createMediaElementSource(audioEl);

    let node = fx.source;
    FREQS.forEach((f, i) => {
      const band = fx.ctx.createBiquadFilter();
      band.type = "peaking";
      band.frequency.value = f;
      band.Q.value = 1.0;
      band.gain.value = fx.state.gains[i];
      node.connect(band);
      node = band;
      fx.bands[i] = band;
    });

    const out = fx.ctx.createGain();
    fx.dry = fx.ctx.createGain();
    fx.wet = fx.ctx.createGain();
    fx.convolver = fx.ctx.createConvolver();
    fx.convolver.buffer = impulse(fx.ctx);
    node.connect(fx.dry);
    node.connect(fx.convolver);
    fx.convolver.connect(fx.wet);
    fx.dry.connect(out);
    fx.wet.connect(out);
    out.connect(fx.ctx.destination);
    fx.out = out;
    applyReverb();
    return true;
  }

  function applyReverb() {
    if (!fx.dry) return;
    const mix = fx.state.reverb;
    fx.dry.gain.value = 1 - mix * 0.5;
    fx.wet.gain.value = mix;
  }

  // Browsers start audio contexts suspended until a tap, so call this from the play action.
  function resume() {
    if (fx.ctx && fx.ctx.state === "suspended") fx.ctx.resume().catch(() => {});
  }

  function setBand(i, db) {
    const v = Math.max(-12, Math.min(12, Number(db) || 0));
    fx.state.gains[i] = v;
    if (fx.bands[i]) fx.bands[i].gain.value = v;
    save();
  }

  function setReverb(mix) {
    fx.state.reverb = Math.max(0, Math.min(1, Number(mix) || 0));
    applyReverb();
    save();
  }

  load();
  window.MochyFx = {
    attach, resume, setBand, setReverb, context: () => fx.ctx,
    labels: fx.labels, presets: fx.presets, frequencies: fx.frequencies, state: fx.state,
  };
})();
