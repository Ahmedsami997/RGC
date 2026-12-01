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

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(",")[1] || "");
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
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
    this.seq = 0;
    // Inside the CaddX Android app (v5+): play and record with Android's own audio.
    const n = window.CaddxNative;
    this.native = n && typeof n.playAudio === "function" && typeof n.startRecording === "function" ? n : null;
    this.nativeWait = new Map();
    if (this.native) window.__caddxNativeAudio = (ev) => this.onNative(ev);
  }

  onNative(ev) {
    switch (ev.type) {
      case "audio-start": { const w = this.nativeWait.get(ev.id); if (w) w.start(); break; }
      case "audio-done": { const w = this.nativeWait.get(ev.id); if (w) w.done(); break; }
      case "rec-level": this.lastDb = ev.db; break;
      case "rec-speech": if (ev.id === this.recId) this.emit("stt-speech"); break;
      case "rec-none":
        if (ev.id !== this.recId) break;
        this.recId = null; this.listening = false;
        this.emit("stt-end", { gotFinal: false });
        break;
      case "rec-error":
        if (ev.id !== this.recId) break;
        this.recId = null; this.listening = false;
        this.emit("stt-error", ev.code || "audio-capture");
        this.emit("stt-end", { gotFinal: false });
        break;
      case "rec-done": {
        if (ev.id !== this.recId) break;
        this.recId = null; this.listening = false;
        const bin = atob(ev.wav || "");
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        this.transcribe(new Blob([bytes], { type: "audio/wav" }), ev.timed ? 200 : 1000);
        break;
      }
    }
  }

  /** Sends a recording to the speech service and emits stt-final / stt-end. */
  async transcribe(blob, voicedMs) {
    this.emit("stt-partial", "…");
    try {
      const r = await fetch(this.api("stt"), { method: "POST", headers: this.headers({ "Content-Type": blob.type }), body: blob });
      if (!r.ok) {
        const html = (r.headers.get("content-type") || "").includes("text/html");
        let detail = "";
        if (!html) { try { const j = await r.json(); detail = j.status ? " (ElevenLabs " + j.status + (j.reason ? " – " + j.reason : "") + ")" : ""; } catch {} }
        this.emit("stt-error", "service-" + (html ? "blocked by the Vercel Security Checkpoint (turn off Attack Challenge Mode / Bot Protection in Vercel → Firewall)" : r.status + detail));
        this.emit("stt-end", { gotFinal: false });
        return;
      }
      const data = await r.json();
      let text = (data.text || "").replace(/\(.*?\)|\[.*?\]/g, "").trim();
      this.lastHeard = text;
      if (data.langDetected === "other" && !/[A-Za-z\u0600-\u06FF]/.test(text)) text = "";
      if (text && looksLikeNoise(text, voicedMs)) text = "";
      if (text) this.emit("stt-final", text);
      this.emit("stt-end", { gotFinal: Boolean(text) });
    } catch {
      this.emit("stt-error", "network");
      this.emit("stt-end", { gotFinal: false });
    }
  }

  api(path) {
    const base = this.cfg.apiBase ? this.cfg.apiBase.replace(/\/+$/, "") + "/" : "";
    return base + "api/" + path;
  }
  headers(extra = {}) {
    return { ...extra, ...(this.cfg.kioskKey ? { "X-Caddx-Key": this.cfg.kioskKey } : {}) };
  }

  /** Closes the microphone (re-opened automatically on the next listen). */
  releaseMic() {
    if (!this.stream) return;
    try { this.stream.getTracks().forEach((t) => t.stop()); } catch {}
    this.stream = null;
    this.analyser = null;
  }

  /* ---------------- microphone (opened when listening) ---------------- */
  async mic() {
    if (this.stream && this.stream.getAudioTracks().some((t) => t.readyState === "live")) {
      if (this.ctx && this.ctx.state !== "running") this.ctx.resume().catch(() => {});
      return true;
    }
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
  /**
   * Records one utterance (from the moment someone starts talking until they pause)
   * and turns it into text. opts.wake = waiting-screen mode: more sensitive, so a
   * short "Hi CaddX" from a little further away is still caught.
   */
  async listen(lang, opts = {}) {
    this.stopListening(true);
    const tok = {};
    this.cur = tok;
    this.listening = true;
    const fail = (code) => {
      if (this.cur !== tok) return;
      this.cur = null;
      this.listening = false;
      if (code) this.emit("stt-error", code);
      this.emit("stt-end", { gotFinal: false });
    };
    try {
      const sinceSpoke = performance.now() - (this.lastSpokeAt || 0);
      const quietGap = this.cfg.voice?.afterSpeakMs ?? 700;
      if (sinceSpoke < quietGap) await new Promise((r) => setTimeout(r, quietGap - sinceSpoke));
      if (this.cur !== tok) return;
      if (this.native) {
        // Android records with its own microphone API and detects speech itself.
        this.cur = null;
        this.recId = "r" + (++this.seq);
        this.native.startRecording(this.recId, Boolean(opts.wake));
        return;
      }
      if (!(await this.mic()) || this.cur !== tok) { if (this.cur === tok) { this.cur = null; this.listening = false; } return; }

      const types = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
      const mimeType = types.find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
      let rec;
      try { rec = new MediaRecorder(this.stream, mimeType ? { mimeType } : undefined); } catch { rec = new MediaRecorder(this.stream); }
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      rec.start(250);
      tok.rec = rec;

      const v = this.cfg.voice || {};
      const wake = Boolean(opts.wake);
      const startDb = wake ? (v.wakeSpeechDb ?? 7) : (v.speechDb ?? 7); // louder than the room by
      const minDb = wake ? (v.wakeMinLevelDb ?? -62) : (v.minSpeechLevelDb ?? -62); // absolute minimum level
      const startMs = wake ? 150 : 150; // voice must last this long to count as speech starting
      const minVoicedMs = wake ? (v.wakeMinVoicedMs ?? 200) : (v.minVoicedMs ?? 200);
      // Backup "timed" listening: if the loudness detection doesn't catch the guest (some kiosk
      // microphones report very low or flat levels), send what was recorded after a few
      // seconds anyway and let the speech service decide whether there were words.
      const timedMs = wake ? (v.wakeTimedMs ?? 6000) : (v.timedMs ?? 6000);
      let peak = -200, low = 0;
      const silenceMs = v.endSilenceMs ?? 750; // pause that ends a sentence
      const noSpeechMs = wake ? 20000 : (v.noSpeechMs ?? 8000);
      const maxMs = 15000;
      const t0 = performance.now();
      let speechAt = 0, loudSince = 0, lastLoud = 0, quietSince = 0, voicedMs = 0;
      // Room-noise history is kept between listening rounds, so the screen is never "deaf"
      // while it re-learns the room (e.g. if someone starts talking right away).
      const hist = this.noiseHist || (this.noiseHist = []);
      const floorNow = () => hist.length ? [...hist].sort((a, b) => a - b)[Math.floor(hist.length * 0.3)] : -70;

      const finish = (send) => {
        clearInterval(tok.timer);
        if (this.cur !== tok) return;
        this.listening = false;
        rec.onstop = async () => {
          if (this.cur !== tok) return;
          this.cur = null;
          if (!send || (voicedMs < minVoicedMs && !tok.timed)) { this.emit("stt-end", { gotFinal: false }); return; } // a noise, not speech
          const blob = new Blob(chunks, { type: rec.mimeType || mimeType || "audio/webm" });
          this.emit("stt-partial", "…");
          try {
            const r = await fetch(this.api("stt"), { method: "POST", headers: this.headers({ "Content-Type": blob.type }), body: blob });
            if (!r.ok) {
              if ((r.headers.get("content-type") || "").includes("text/html")) {
                this.emit("stt-error", "service-blocked by the Vercel Security Checkpoint (turn off Attack Challenge Mode / Bot Protection in Vercel → Firewall)");
                this.emit("stt-end", { gotFinal: false });
                return;
              }
              // Voice service problem (key, credits, server): say so instead of failing silently.
              let detail = "";
              try { const j = await r.json(); detail = j.status ? " (ElevenLabs " + j.status + (j.reason ? " – " + j.reason : "") + ")" : ""; } catch {}
              this.emit("stt-error", "service-" + r.status + detail);
              this.emit("stt-end", { gotFinal: false });
              return;
            }
            const data = await r.json();
            let text = (data.text || "").replace(/\(.*?\)|\[.*?\]/g, "").trim(); // drop "(music)" style tags
            this.lastHeard = text;
            // Noise is often "heard" as a foreign phrase: drop text without Latin/Arabic letters,
            // or a stock noise phrase from a very short sound.
            if (data.langDetected === "other" && !/[A-Za-z\u0600-\u06FF]/.test(text)) text = "";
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
        if (this.ctx && this.ctx.state !== "running") this.ctx.resume().catch(() => {}); // screen may suspend audio
        const db = this.level();
        this.lastDb = db; // for the live microphone meter
        const now = performance.now();
        peak = Math.max(peak, db);
        if (!low || db < low) low = db;
        if (!speechAt) {
          const floor = floorNow();
          const loud = db > floor + startDb && db > minDb;
          if (loud) {
            if (!loudSince) loudSince = now;
            lastLoud = now;
            if (now - loudSince >= startMs) { speechAt = now; voicedMs = now - loudSince; this.floor = floor; this.emit("stt-speech"); }
          } else {
            // short dips (the gaps between syllables of "Hi Cadd-X") don't reset the start
            if (loudSince && now - lastLoud > 150) loudSince = 0;
            hist.push(db);
            if (hist.length > 60) hist.shift();
          }
          if (!speechAt && now - t0 > timedMs) {
            const flat = peak - low < 1.5 || peak < -150; // the screen gives no usable mic levels
            this.micFlat = flat;
            const somethingHeard = peak > floorNow() + 4;
            // Conversation (after a tap / an answer): always check what was said.
            // Waiting screen: only when there was some sound, or when levels are unusable.
            if (!wake || flat || somethingHeard) { tok.timed = true; voicedMs = Math.max(voicedMs, minVoicedMs); finish(true); return; }
          }
          if (!speechAt && now - t0 > noSpeechMs) finish(false);
        } else {
          const quietLevel = Math.max(this.floor + startDb * 0.5, minDb);
          if (db < quietLevel) { if (!quietSince) quietSince = now; }
          else { quietSince = 0; voicedMs += 50; }
          if ((quietSince && now - quietSince > silenceMs) || now - speechAt > maxMs) finish(true);
        }
      }, 50);
    } catch (err) {
      console.warn("[caddx] listening failed:", err);
      fail("audio-capture");
    }
  }

  stopListening() {
    if (this.native && this.recId) { this.recId = null; try { this.native.stopRecording(); } catch {} }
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
      if (!r.ok) {
        const html = (r.headers.get("content-type") || "").includes("text/html");
        if (html) this.emit("tts-error", "blocked by the Vercel Security Checkpoint (turn off Attack Challenge Mode / Bot Protection in Vercel → Firewall)");
        else r.json().then((j) => this.emit("tts-error", r.status + (j.status ? " (ElevenLabs " + j.status + (j.reason ? " – " + j.reason : "") + ")" : ""))).catch(() => this.emit("tts-error", String(r.status)));
        throw new Error("tts " + r.status);
      }
      return r.blob();
    });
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
    // Android puts audio into quiet "phone call" mode while a microphone is open: close it
    // while CaddX speaks (barge-in is off by default, so nothing needs to listen now).
    if (!this.bargeArmed && !this.listening) this.releaseMic();
    let blob;
    try { blob = await item.audio; } catch { blob = null; }
    if (this.playing !== item) return; // stopped meanwhile
    if (!blob) { this.playNext(); return; }
    if (this.native) { this.playNative(item, blob); return; }
    const url = URL.createObjectURL(blob);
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

  /** Inside the CaddX Android app: Android plays the voice itself (reliable on kiosk panels). */
  async playNative(item, blob) {
    const id = "a" + (++this.seq);
    let b64;
    try { b64 = await blobToBase64(blob); } catch { b64 = null; }
    if (this.playing !== item) return;
    if (!b64) { this.playNext(); return; }
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearInterval(item.pulse);
      clearTimeout(item.guard);
      this.nativeWait.delete(id);
      if (this.playing === item) this.playNext();
    };
    this.nativeWait.set(id, {
      start: () => { this.emit("tts-start", item); item.pulse = setInterval(() => this.emit("tts-word"), 180); },
      done,
    });
    item.guard = setTimeout(done, 30000); // never wait forever
    this.native.playAudio(id, b64);
  }

  stopSpeaking() {
    if (this.native) { try { this.native.stopAudio(); } catch {} }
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
