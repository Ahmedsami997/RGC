// Speech layer: speech-to-text (listening), text-to-speech (talking) and
// barge-in (the guest interrupts CaddX by speaking).
//
// Two engines with the same interface:
//  - NativeSpeech: used inside the CaddX Android app (window.CaddxNative bridge)
//  - WebSpeech:    used in Chrome / Edge (Windows kiosk, Android Chrome)

const LANG_TAGS = { en: "en-US", ar: "ar-BH" };
export const isArabic = (s) => /[؀-ۿ]/.test(s || "");

export class Emitter {
  constructor() { this.handlers = {}; }
  on(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); return this; }
  off(type, fn) { this.handlers[type] = (this.handlers[type] || []).filter((h) => h !== fn); return this; }
  emit(type, data) { (this.handlers[type] || []).forEach((fn) => { try { fn(data); } catch (e) { console.error(e); } }); }
}

/* ======================================================================= */
/*  Web engine (Chrome / Edge)                                             */
/* ======================================================================= */
class WebSpeech extends Emitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.kind = "web";
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    this.sttSupported = Boolean(SR);
    this.ttsSupported = "speechSynthesis" in window;
    this.SR = SR;
    this.rec = null;
    this.listening = false;
    this.queue = [];
    this.speakingItem = null;
    this.voices = [];
    this.monitor = null;
    if (this.ttsSupported) {
      const load = () => { this.voices = speechSynthesis.getVoices(); };
      load();
      speechSynthesis.addEventListener?.("voiceschanged", load);
      // Chrome can silently pause long speech; keep it alive.
      setInterval(() => {
        if (speechSynthesis.speaking && !speechSynthesis.paused) return;
        if (speechSynthesis.paused && this.speakingItem) speechSynthesis.resume();
      }, 5000);
    }
  }

  /* ---------- listening ---------- */
  listen(lang) {
    if (!this.sttSupported) { this.emit("stt-error", "not-supported"); return; }
    this.stopListening(true);
    const rec = new this.SR();
    rec.lang = LANG_TAGS[lang] || lang;
    rec.continuous = false; // one utterance per session: most reliable on Android + Windows
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    let finalText = "";
    let gotFinal = false;
    rec.onresult = (ev) => {
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        if (r.isFinal) finalText += r[0].transcript;
        else interim += r[0].transcript;
      }
      if (interim) this.emit("stt-partial", (finalText + " " + interim).trim());
      if (finalText.trim() && !gotFinal) {
        gotFinal = true;
        this.emit("stt-final", finalText.trim());
        try { rec.stop(); } catch {}
      }
    };
    rec.onspeechstart = () => this.emit("stt-speech");
    rec.onerror = (ev) => {
      if (ev.error === "aborted") return;
      this.emit("stt-error", ev.error || "unknown");
    };
    rec.onend = () => {
      if (this.rec !== rec) return;
      this.rec = null;
      this.listening = false;
      this.emit("stt-end", { gotFinal });
    };
    this.rec = rec;
    this.listening = true;
    try {
      rec.start();
    } catch (e) {
      // "already started" race: retry once shortly after
      this.rec = null;
      this.listening = false;
      setTimeout(() => this.emit("stt-end", { gotFinal: false }), 300);
    }
  }

  stopListening(silent = false) {
    const rec = this.rec;
    if (!rec) return;
    if (silent) this.rec = null; // ignore its onend
    this.listening = false;
    try { rec.abort(); } catch {}
  }

  /* ---------- speaking ---------- */
  pickVoice(lang) {
    const voices = this.voices.length ? this.voices : (this.ttsSupported ? speechSynthesis.getVoices() : []);
    const wanted = (this.cfg.voice && this.cfg.voice[lang]) || [];
    for (const name of wanted) {
      const v = voices.find((x) => x.name === name);
      if (v) return v;
    }
    const prefix = lang === "ar" ? "ar" : "en";
    const pool = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith(prefix));
    if (!pool.length) return null;
    const maleHints = lang === "ar"
      ? ["Ali", "Hamed", "Shakir", "Fahed", "Omar", "Taim", "Bassel", "Hamdan", "Male"]
      : ["Andrew", "Guy", "Ryan", "Christopher", "Eric", "Brian", "Davis", "Roger", "Thomas", "Male", "Daniel"];
    const regionPref = lang === "ar" ? ["ar-BH", "ar-AE", "ar-SA", "ar-KW", "ar-QA"] : ["en-GB", "en-US"];
    const score = (v) => {
      let s = 0;
      if (/natural|neural|online/i.test(v.name)) s += 50; // Edge cloud voices = most human
      if (/google/i.test(v.name)) s += 20;
      if (maleHints.some((h) => v.name.includes(h))) s += 15;
      const r = regionPref.findIndex((p) => v.lang.toLowerCase() === p.toLowerCase());
      if (r >= 0) s += 10 - r;
      if (v.localService === false) s += 3;
      return s;
    };
    return pool.sort((a, b) => score(b) - score(a))[0];
  }

  /** Add a sentence to the speaking queue. */
  speak(text, lang) {
    if (!this.ttsSupported || !text.trim()) return;
    this.queue.push({ text, lang });
    if (!this.speakingItem) this._next();
  }

  get isSpeaking() { return Boolean(this.speakingItem) || this.queue.length > 0; }

  _next() {
    const item = this.queue.shift();
    if (!item) {
      this.speakingItem = null;
      this.emit("tts-idle");
      return;
    }
    this.speakingItem = item;
    const u = new SpeechSynthesisUtterance(item.text);
    const voice = this.pickVoice(item.lang);
    if (voice) { u.voice = voice; u.lang = voice.lang; } else { u.lang = LANG_TAGS[item.lang]; }
    u.rate = this.cfg.voice?.rate ?? 1;
    u.pitch = this.cfg.voice?.pitch ?? 1;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(watchdog);
      if (this.speakingItem === item) this._next();
    };
    // Watchdog: some Android builds never fire "end".
    const watchdog = setTimeout(done, 4000 + item.text.length * 110);
    u.onstart = () => this.emit("tts-start", item);
    u.onboundary = () => this.emit("tts-word");
    u.onend = done;
    u.onerror = (ev) => {
      if (ev.error === "not-allowed") this.emit("tts-blocked");
      if (ev.error !== "interrupted" && ev.error !== "canceled") console.warn("TTS error", ev.error);
      done();
    };
    item.utterance = u; // keep a reference (Chrome GC bug drops "end" events otherwise)
    speechSynthesis.speak(u);
  }

  stopSpeaking() {
    this.queue = [];
    this.speakingItem = null;
    if (this.ttsSupported) speechSynthesis.cancel();
  }

  /** "Unlock" audio on the first touch (browsers require a user gesture). */
  unlock() {
    if (!this.ttsSupported) return;
    const u = new SpeechSynthesisUtterance(" ");
    u.volume = 0;
    speechSynthesis.speak(u);
  }

  /* ---------- barge-in (guest talks over CaddX) ---------- */
  async startBargeIn() {
    if (this.monitor) return;
    const token = {};
    this.monitor = token;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      });
    } catch {
      if (this.monitor === token) this.monitor = null;
      return; // barge-in unavailable; the mic button still interrupts
    }
    if (this.monitor !== token) { stream.getTracks().forEach((t) => t.stop()); return; }
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const history = [];
    const started = performance.now();
    let loudSince = 0;
    const threshold = this.cfg.voice?.bargeInDb ?? 14;
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-8);
      history.push(db);
      if (history.length > 50) history.shift(); // ~2.5 s
      const sorted = [...history].sort((a, b) => a - b);
      const floor = sorted[Math.floor(sorted.length * 0.5)];
      const now = performance.now();
      if (now - started < 700) return; // warm-up
      if (db > floor + threshold && db > -50) {
        if (!loudSince) loudSince = now;
        if (now - loudSince > 280) {
          this.stopBargeIn();
          this.emit("barge-in");
        }
      } else {
        loudSince = 0;
      }
    }, 50);
    token.cleanup = () => {
      clearInterval(timer);
      stream.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});
    };
  }

  stopBargeIn() {
    const m = this.monitor;
    this.monitor = null;
    if (m && m.cleanup) m.cleanup();
  }
}

/* ======================================================================= */
/*  Native engine (CaddX Android app)                                      */
/* ======================================================================= */
class NativeSpeech extends Emitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.kind = "native";
    this.native = window.CaddxNative;
    this.sttSupported = true;
    this.ttsSupported = true;
    this.listening = false;
    // Sentences waiting in (or being spoken by) the native voice, by id -> text.
    // Tracking ids means a late "done" from an interrupted sentence can't end the
    // next answer early (which used to reopen the mic while CaddX was still talking).
    this.pending = new Map();
    this.seq = 0;
    this.watchdog = null;
    this.lastHeard = "";
    window.CaddxBridge = {
      dispatch: (json) => {
        let ev;
        try { ev = typeof json === "string" ? JSON.parse(json) : json; } catch { return; }
        switch (ev.type) {
          case "stt-partial": this.emit("stt-partial", ev.text); break;
          case "stt-final": this.lastHeard = ev.text || ""; this.emit("stt-final", ev.text); break;
          case "stt-speech": this.emit("stt-speech"); break;
          case "stt-error": this.emit("stt-error", ev.code); break;
          case "stt-end": this.listening = false; this.emit("stt-end", { gotFinal: Boolean(ev.gotFinal) }); break;
          case "tts-start": {
            const id = ev.id == null ? null : String(ev.id);
            if (id && !this.pending.has(id)) break; // a sentence we already gave up on
            // Give this sentence enough time to be spoken in full, then assume the engine hung.
            this._arm(8000 + (id ? this.pending.get(id).length : 200) * 120);
            this.emit("tts-start", {});
            break;
          }
          case "tts-word": this._arm(8000); this.emit("tts-word"); break;
          case "tts-done": this._done(ev.id == null ? null : String(ev.id)); break;
          case "tts-error": if (ev.code === "lang-missing") this.emit("tts-lang-missing", ev.lang || ""); break;
          case "barge-in": this.emit("barge-in"); break;
          case "audio-start": case "audio-done":
          case "rec-level": case "rec-speech": case "rec-done": case "rec-none": case "rec-error":
            // native sound/recording events for the cloud voice engine (cloudvoice.js)
            if (typeof window.__caddxNativeAudio === "function") window.__caddxNativeAudio(ev);
            break;
          case "tts-available": this.ttsSupported = true; this.emit("tts-available"); break;
          case "tts-unavailable":
            this.ttsSupported = false;
            this._clear();
            this.emit("tts-unavailable");
            this.emit("tts-idle");
            break;
          // The app went to the background (screen standby, another app on top):
          // the native side stopped listening and speaking.
          case "app-pause": this.listening = false; this._clear(); this.emit("paused"); break;
          case "app-resume": this.emit("resumed"); break;
        }
      },
    };
  }

  /** What the app reports about itself (old app versions report less). */
  info() {
    try { return JSON.parse(this.native.info?.() || "{}"); } catch { return {}; }
  }

  /**
   * Pick up a voice status the app sent before this page was ready (for example
   * after a reload), so a missing voice engine is never silent. Call once the
   * page has its event handlers.
   */
  syncStatus() {
    const i = this.info();
    if (i.ttsState === "failed") {
      this.ttsSupported = false;
      this.emit("tts-unavailable");
    }
  }

  /** Can the screen recognise speech in this language? (Vosk offline = English only.) */
  canListen(lang) {
    const i = this.info();
    if (Array.isArray(i.sttLangs)) return i.sttLangs.includes(lang);
    if (i.stt === false) return lang === "en"; // app v6: offline Vosk, English model only
    return true;
  }

  _arm(ms) {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      if (!this.pending.size) return;
      // The voice engine stopped reporting (stalled, or its service died). Don't
      // leave CaddX stuck on "Speaking" with the microphone off.
      console.warn("[caddx] voice engine stopped responding; moving on");
      this._clear();
      try { this.native.stopSpeaking(); } catch {}
      this.emit("tts-stuck");
      this.emit("tts-idle");
    }, ms);
  }

  _done(id) {
    if (id != null) {
      if (!this.pending.has(id)) return; // stale: from a sentence that was stopped
      this.pending.delete(id);
    } else {
      // Very old app versions don't send an id: count it against the oldest sentence.
      const first = this.pending.keys().next();
      if (first.done) return;
      this.pending.delete(first.value);
    }
    if (this.pending.size) this._arm(20000); // time to prepare and start the next sentence
    else { clearTimeout(this.watchdog); this.emit("tts-idle"); }
  }

  _clear() {
    this.pending.clear();
    clearTimeout(this.watchdog);
  }

  listen(lang) { this.listening = true; this.native.startListening(LANG_TAGS[lang] || lang); }
  stopListening() { this.listening = false; this.native.stopListening(); }
  speak(text, lang) {
    if (!text.trim()) return;
    const id = String(++this.seq);
    const wasIdle = this.pending.size === 0;
    this.pending.set(id, text);
    if (wasIdle) this._arm(25000); // offline voices can take a while to prepare the first sentence
    this.native.speak(id, text, LANG_TAGS[lang] || lang);
  }
  get isSpeaking() { return this.pending.size > 0; }
  stopSpeaking() { this._clear(); this.native.stopSpeaking(); }
  unlock() {}
  startBargeIn() { this.native.setBargeIn(true); }
  stopBargeIn() { this.native.setBargeIn(false); }
}

export function createSpeech(cfg) {
  if (window.CaddxNative && typeof window.CaddxNative.startListening === "function") return new NativeSpeech(cfg);
  return new WebSpeech(cfg);
}

/* ======================================================================= */
/*  Router: one stable "speech" object for the app. It forwards calls and  */
/*  events to whichever engine is active (browser/Android or LiveAvatar).  */
/* ======================================================================= */
const EVENTS = ["stt-partial", "stt-final", "stt-speech", "stt-error", "stt-end", "tts-start", "tts-word", "tts-idle", "tts-blocked", "tts-unavailable", "tts-available", "tts-stuck", "tts-lang-missing", "barge-in", "paused", "resumed"];

export class SpeechRouter extends Emitter {
  constructor(base) {
    super();
    this.base = base;
    this.active = base;
    this.attached = new Set();
    this.attach(base);
  }
  attach(engine) {
    if (this.attached.has(engine)) return;
    this.attached.add(engine);
    for (const type of EVENTS) engine.on(type, (d) => { if (this.active === engine) this.emit(type, d); });
  }
  /** Switch engines (quietly stops the old one). */
  use(engine) {
    if (!engine || engine === this.active) return;
    this.attach(engine);
    const old = this.active;
    this.active = engine;
    try { old.stopBargeIn(); old.stopSpeaking(); old.stopListening(true); } catch {}
  }
  get kind() { return this.active.kind; }
  get sttSupported() { return this.active.sttSupported; }
  get ttsSupported() { return this.active.ttsSupported; }
  get isSpeaking() { return this.active.isSpeaking; }
  canListen(lang) { return typeof this.active.canListen === "function" ? this.active.canListen(lang) : true; }
  listen(lang, opts) { this.active.listen(lang, opts); }
  stopListening(silent) { this.active.stopListening(silent); }
  speak(text, lang) { this.active.speak(text, lang); }
  stopSpeaking() { this.active.stopSpeaking(); }
  unlock() { this.base.unlock(); }
  startBargeIn() { this.active.startBargeIn(); }
  stopBargeIn() { this.active.stopBargeIn(); }
}

/* ======================================================================= */
/*  Voice activity wake-up: for screens with no speech recognition        */
/*  service. Detects that someone is talking (not the exact words), using */
/*  only the microphone, so it works on any screen.                       */
/* ======================================================================= */
export class VoiceWake {
  constructor(cfg) {
    this.cfg = cfg;
    this.running = null;
  }
  get supported() { return Boolean(navigator.mediaDevices?.getUserMedia) && Boolean(window.AudioContext || window.webkitAudioContext); }

  /** Resolves true when listening (or already listening), false if the microphone is unavailable. */
  async start(onVoice) {
    if (this.running) return true;
    if (!this.supported) return false;
    const token = {};
    this.running = token;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (err) {
      if (this.running === token) this.running = null;
      return false;
    }
    if (this.running !== token) { stream.getTracks().forEach((t) => t.stop()); return true; }
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const hist = [];
    const t0 = performance.now();
    let loudSince = 0;
    const needDb = this.cfg.wake?.voiceDb ?? 12; // louder than the room by this much
    const needMs = this.cfg.wake?.voiceMs ?? 350; // for this long
    const timer = setInterval(() => {
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-8);
      hist.push(db);
      if (hist.length > 100) hist.shift(); // ~5 s of room noise
      const floor = [...hist].sort((a, b) => a - b)[Math.floor(hist.length * 0.3)];
      const now = performance.now();
      if (now - t0 < 1000) return; // learn the room noise first
      if (db > floor + needDb && db > -48) {
        if (!loudSince) loudSince = now;
        if (now - loudSince >= needMs) { loudSince = 0; onVoice(); }
      } else loudSince = 0;
    }, 50);
    token.cleanup = () => {
      clearInterval(timer);
      stream.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});
    };
    return true;
  }

  stop() {
    const r = this.running;
    this.running = null;
    if (r && r.cleanup) r.cleanup();
  }
}
