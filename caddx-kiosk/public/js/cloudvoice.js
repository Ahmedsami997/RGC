// Cloud voice engine (ElevenLabs through the CaddX server).
// Works on any screen, including Android panels with no built-in speech:
//  - listening: records the guest from the moment they start talking until
//    they pause, then the server turns it into text (English or Arabic, auto).
//  - speaking: each sentence is turned into natural speech; the next sentence
//    is prepared while the current one plays, so there are no gaps.
// Same interface and events as the other engines in speech.js.

import { Emitter } from "./speech.js";

// Phrases speech recognisers typically "hear" in background noise. Only treated as noise
// when the sound was short; a clear "thank you" from a guest still counts.
const NOISE_PHRASES = /^(?:thank you\.?|thanks for watching\.?|you\.?|bye\.?|okay\.?|ok\.?|hmm+\.?|uh+\.?|um+\.?|so\.?|\.+|…|شكرا\.?|شكراً\.?)$/i;
function looksLikeNoise(text, voicedMs) {
  const t = text.trim();
  if (t.replace(/[^\p{L}\p{N}]/gu, "").length < 2) return true;
  return NOISE_PHRASES.test(t) && voicedMs < 700;
}

export class CloudSpeech extends Emitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.kind = "cloud";
    this.sttSupported = Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== "undefined";
    this.ttsSupported = true;
    this.listening = false;
    this.cur = null; // current listen session token
    this.queue = []; // [{ text, lang, audio: Promise<url> }]
    this.playing = null;
    this.audio = new Audio();
    this.audio.preload = "auto";
    this.bargeArmed = false;
    this.ctx = null;
    this.stream = null;
    this.analyser = null;
    this.buf = null;
  }

  api(path) {
    const base = this.cfg.apiBase ? this.cfg.apiBase.replace(/\/+$/, "") + "/" : "";
    return base + "api/" + path;
  }
  headers(extra = {}) {
    return { ...extra, ...(this.cfg.kioskKey ? { "X-Caddx-Key": this.cfg.kioskKey } : {}) };
  }

  /* ---------------- microphone (kept open while CaddX runs) ---------------- */
  async mic() {
    if (this.stream && this.stream.getAudioTracks().some((t) => t.readyState === "live")) return true;
    try {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
      } catch (first) {
        // Some kiosk microphones reject the extra options: try the plain microphone.
        if (first && (first.name === "NotAllowedError" || first.name === "SecurityError")) throw first;
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
    } catch (err) {
      const name = err && err.name;
      const code = name === "NotAllowedError" || name === "SecurityError" ? "not-allowed"
        : name === "NotReadableError" || name === "AbortError" ? "mic-busy"
        : "audio-capture";
      console.warn("[caddx] microphone error:", name, err && err.message);
      this.emit("stt-error", code);
      return false;
    }
    if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.ctx.createMediaStreamSource(this.stream).connect(this.analyser);
    this.buf = new Float32Array(this.analyser.fftSize);
    return true;
  }

  level() {
    this.analyser.getFloatTimeDomainData(this.buf);
    let sum = 0;
    for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i];
    return 20 * Math.log10(Math.sqrt(sum / this.buf.length) + 1e-8);
  }

  /* ---------------- listening ---------------- */
  async listen() {
    this.stopListening(true);
    const tok = {};
    this.cur = tok;
    this.listening = true;
    const sinceSpoke = performance.now() - (this.lastSpokeAt || 0);
    const quietGap = this.cfg.voice?.afterSpeakMs ?? 700;
    if (sinceSpoke < quietGap) await new Promise((r) => setTimeout(r, quietGap - sinceSpoke));
    if (this.cur !== tok) return;
    if (!(await this.mic()) || this.cur !== tok) return;

    const types = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
    const mimeType = types.find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
    let rec;
    try { rec = new MediaRecorder(this.stream, mimeType ? { mimeType } : undefined); } catch { rec = new MediaRecorder(this.stream); }
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.start(250);
    tok.rec = rec;

    const hist = [];
    const t0 = performance.now();
    let speechAt = 0, loudSince = 0, quietSince = 0, voicedMs = 0;
    const startDb = this.cfg.voice?.speechDb ?? 12; // above room noise = speech
    const minDb = this.cfg.voice?.minSpeechLevelDb ?? -46; // ignore very quiet sounds (far away / noise)
    const minVoicedMs = this.cfg.voice?.minVoicedMs ?? 450; // real speech lasts at least this long
    const silenceMs = this.cfg.voice?.endSilenceMs ?? 750; // pause that ends a sentence
    const noSpeechMs = this.cfg.voice?.noSpeechMs ?? 8000;
    const maxMs = 15000;

    const finish = (send) => {
      clearInterval(tok.timer);
      if (this.cur !== tok) return;
      this.listening = false;
      rec.onstop = async () => {
        if (this.cur !== tok) return;
        this.cur = null;
        if (!send || voicedMs < minVoicedMs) { this.emit("stt-end", { gotFinal: false }); return; } // a noise, not speech
        const blob = new Blob(chunks, { type: rec.mimeType || mimeType || "audio/webm" });
        this.emit("stt-partial", "…");
        try {
          const r = await fetch(this.api("stt"), { method: "POST", headers: this.headers({ "Content-Type": blob.type }), body: blob });
          const data = r.ok ? await r.json() : {};
          let text = (data.text || "").replace(/\(.*?\)|\[.*?\]/g, "").trim(); // drop "(music)" style tags
          // Noise is often "heard" as another language or as a stock phrase: ignore those.
          if (data.langDetected === "other") text = "";
          if (text && looksLikeNoise(text, voicedMs)) text = "";
          if (text) this.emit("stt-final", text);
          this.emit("stt-end", { gotFinal: Boolean(text) });
        } catch {
          this.emit("stt-error", "network");
          this.emit("stt-end", { gotFinal: false });
        }
      };
      try { rec.stop(); } catch { rec.onstop(); }
    };

    tok.timer = setInterval(() => {
      if (this.cur !== tok) { clearInterval(tok.timer); return; }
      const db = this.level();
      const now = performance.now();
      if (!speechAt) {
        hist.push(db);
        if (hist.length > 40) hist.shift();
        const floor = [...hist].sort((a, b) => a - b)[Math.floor(hist.length * 0.3)];
        if (now - t0 > 300 && db > floor + startDb && db > minDb) {
          if (!loudSince) loudSince = now;
          if (now - loudSince > 250) { speechAt = now; voicedMs = now - loudSince; this.floor = floor; this.emit("stt-speech"); }
        } else loudSince = 0;
        if (!speechAt && now - t0 > noSpeechMs) finish(false);
      } else {
        if (db < this.floor + startDb * 0.5) { if (!quietSince) quietSince = now; }
        else { quietSince = 0; if (db > minDb) voicedMs += 50; }
        if ((quietSince && now - quietSince > silenceMs) || now - speechAt > maxMs) finish(true);
      }
    }, 50);
  }

  stopListening() {
    const tok = this.cur;
    this.cur = null;
    this.listening = false;
    if (tok) {
      clearInterval(tok.timer);
      try { tok.rec && tok.rec.state !== "inactive" && tok.rec.stop(); } catch {}
    }
  }

  /* ---------------- speaking ---------------- */
  fetchAudio(text, lang) {
    const ctrl = new AbortController();
    const p = fetch(this.api("tts"), {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ text, lang }),
      signal: ctrl.signal,
    }).then((r) => {
      if (!r.ok) throw new Error("tts " + r.status);
      return r.blob();
    }).then((b) => URL.createObjectURL(b));
    p.ctrl = ctrl;
    p.catch(() => {});
    return p;
  }

  speak(text, lang) {
    if (!text || !text.trim()) return;
    this.queue.push({ text, lang, audio: this.fetchAudio(text, lang) }); // starts generating right away
    if (!this.playing) this.playNext();
  }

  get isSpeaking() { return Boolean(this.playing) || this.queue.length > 0; }

  async playNext() {
    const item = this.queue.shift();
    if (!item) { this.playing = null; this.lastSpokeAt = performance.now(); this.emit("tts-idle"); return; }
    this.playing = item;
    let url;
    try { url = await item.audio; } catch { url = null; }
    if (this.playing !== item) { if (url) URL.revokeObjectURL(url); return; } // stopped meanwhile
    if (!url) { this.playNext(); return; }
    const a = this.audio;
    const done = () => {
      clearInterval(item.pulse);
      clearInterval(item.guard);
      a.onended = a.onerror = null;
      URL.revokeObjectURL(url);
      if (this.playing === item) this.playNext();
    };
    a.onended = done;
    a.onerror = done;
    a.src = url;
    // Keep the audio engine awake (some screens/browsers stall audio without it).
    try {
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    } catch {}
    try {
      await a.play();
      this.emit("tts-start", item);
      item.pulse = setInterval(() => this.emit("tts-word"), 180);
      // Safety net: never wait forever for "ended" - move on when the audio has
      // finished or stopped progressing.
      let lastT = -1, still = 0;
      const started = performance.now();
      item.guard = setInterval(() => {
        if (this.playing !== item) { clearInterval(item.guard); return; }
        const dur = isFinite(a.duration) ? a.duration : 0;
        if (a.ended || (dur && a.currentTime >= dur - 0.05)) { done(); return; }
        if (Math.abs(a.currentTime - lastT) < 0.01) still++; else still = 0;
        lastT = a.currentTime;
        const tooLong = dur ? performance.now() - started > (dur + 3) * 1000 : performance.now() - started > 30000;
        if (still >= 4 || tooLong) { try { a.pause(); } catch {} done(); }
      }, 1000);
      this.watchBargeIn();
    } catch (err) {
      if (err && err.name === "NotAllowedError") this.emit("tts-blocked");
      done();
    }
  }

  stopSpeaking() {
    for (const q of this.queue) { try { q.audio.ctrl?.abort(); } catch {} }
    this.queue = [];
    const it = this.playing;
    this.playing = null;
    if (it) clearInterval(it.pulse);
    try { this.audio.pause(); this.audio.removeAttribute("src"); this.audio.load(); } catch {}
  }

  unlock() {
    try {
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.ctx.resume().catch(() => {});
      this.audio.muted = true;
      this.audio.play().catch(() => {}).finally(() => { this.audio.pause(); this.audio.muted = false; });
    } catch {}
  }

  /* ---------------- barge-in: guest talks over CaddX ---------------- */
  startBargeIn() { this.bargeArmed = true; if (this.playing) this.watchBargeIn(); }
  stopBargeIn() { this.bargeArmed = false; clearInterval(this.bargeTimer); this.bargeTimer = null; }

  async watchBargeIn() {
    if (!this.bargeArmed || this.bargeTimer) return;
    if (!(await this.mic())) return;
    const hist = [];
    const t0 = performance.now();
    let loudSince = 0;
    const need = this.cfg.voice?.bargeInDb ?? 14;
    this.bargeTimer = setInterval(() => {
      if (!this.playing || !this.bargeArmed) { clearInterval(this.bargeTimer); this.bargeTimer = null; return; }
      const db = this.level();
      hist.push(db);
      if (hist.length > 50) hist.shift();
      const floor = [...hist].sort((a, b) => a - b)[Math.floor(hist.length * 0.5)];
      const now = performance.now();
      if (now - t0 < 700) return;
      if (db > floor + need && db > -45) {
        if (!loudSince) loudSince = now;
        if (now - loudSince > 300) { this.stopBargeIn(); this.emit("barge-in"); }
      } else loudSince = 0;
    }, 50);
  }
}
