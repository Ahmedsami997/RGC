// HeyGen LiveAvatar engine: a real presenter video whose lips move exactly with
// the words. It plugs into the same speech interface as the browser/Android
// engines (listen / speak / stopSpeaking / barge-in events), so app.js does not
// need to know which one is active.
//
//  - Hearing: LiveAvatar transcribes the guest (user.transcription events).
//  - Talking: Claude's text is sent with session.repeat(text); the avatar says
//    exactly that, lip-synced.
//  - The session runs in "restricted mode" (no context), so LiveAvatar's own AI
//    never answers by itself. Claude is the only brain.

import { Emitter } from "./speech.js";

export class LiveAvatarEngine extends Emitter {
  constructor(cfg, videoEl) {
    super();
    this.cfg = cfg;
    this.video = videoEl;
    this.kind = "liveavatar";
    this.sttSupported = true;
    this.ttsSupported = true;
    this.session = null;
    this.sdk = null;
    this.ready = false;
    this.listening = false;
    this.speakingNow = false;
    this.awaiting = false; // repeat() sent, avatar not started yet
    this.pending = ""; // text waiting for the current sentence to finish
    this.bargeArmed = false;
    this.partial = "";
    this.watchdog = null;
    this.startToken = 0;
  }

  async loadSdk() {
    if (this.sdk) return this.sdk;
    const base = new URL(".", document.baseURI).href;
    this.sdk = await import(base + "vendor/liveavatar.mjs");
    return this.sdk;
  }

  /** Connects a new avatar session for this language. Resolves when video is playing. */
  async start(lang) {
    const my = ++this.startToken;
    await this.stop();
    const sdk = await this.loadSdk();
    const apiUrl = this.cfg.apiBase ? this.cfg.apiBase.replace(/\/+$/, "") + "/api/avatar-token" : "api/avatar-token";
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(this.cfg.kioskKey ? { "X-Caddx-Key": this.cfg.kioskKey } : {}) },
      body: JSON.stringify({ lang }),
    });
    if (!res.ok) {
      const info = await res.json().catch(() => ({}));
      const why = res.status === 404 ? "LIVEAVATAR_API_KEY is not set on the server"
        : res.status === 401 ? "kiosk key mismatch"
        : info.message || info.error || "server error";
      throw new Error(`avatar-token HTTP ${res.status}: ${why}`);
    }
    const { sessionToken } = await res.json();
    if (my !== this.startToken) throw new Error("superseded");

    const session = new sdk.LiveAvatarSession(sessionToken, { autoKeepAlive: true });
    this.session = session;
    this.wire(session, sdk);

    const streamReady = new Promise((resolve, reject) => {
      session.on(sdk.SessionEvent.SESSION_STREAM_READY, resolve);
      session.on(sdk.SessionEvent.SESSION_DISCONNECTED, () => reject(new Error("disconnected during start")));
    });
    await session.start();
    await streamReady;
    if (my !== this.startToken || this.session !== session) throw new Error("superseded");
    session.attach(this.video);
    this.video.muted = false;
    await this.video.play().catch(() => {});
    this.ready = true;
    return true;
  }

  wire(session, sdk) {
    const A = sdk.AgentEventsEnum;
    session.on(A.USER_SPEAK_STARTED, () => {
      this.partial = "";
      this.emit("stt-speech");
      if (this.bargeArmed && (this.speakingNow || this.awaiting)) this.emit("barge-in");
    });
    session.on(A.USER_TRANSCRIPTION_CHUNK, (ev) => {
      if (!this.listening || !ev?.text) return;
      this.partial = (this.partial + " " + ev.text).trim();
      this.emit("stt-partial", this.partial);
    });
    session.on(A.USER_TRANSCRIPTION, (ev) => {
      this.partial = "";
      const text = (ev?.text || "").trim();
      if (this.listening && text) this.emit("stt-final", text);
    });
    session.on(A.AVATAR_SPEAK_STARTED, () => {
      clearTimeout(this.watchdog);
      this.awaiting = false;
      this.speakingNow = true;
      this.emit("tts-start", {});
    });
    session.on(A.AVATAR_TRANSCRIPTION_CHUNK, () => this.emit("tts-word"));
    session.on(A.AVATAR_SPEAK_ENDED, () => {
      this.speakingNow = false;
      if (this.pending) this.flush();
      else if (!this.awaiting) this.emit("tts-idle");
    });
    session.on(sdk.SessionEvent.SESSION_DISCONNECTED, (reason) => {
      const wasReady = this.ready;
      this.reset();
      if (wasReady) this.emit("disconnected", reason);
    });
  }

  /* ---------- listening ---------- */
  listen() {
    this.listening = true;
    try { this.session?.startListening(); } catch {}
  }
  stopListening() {
    this.listening = false;
  }

  /* ---------- speaking ---------- */
  speak(text) {
    if (!text || !text.trim()) return;
    this.pending = (this.pending + " " + text).trim();
    if (!this.speakingNow && !this.awaiting) this.flush();
  }

  flush() {
    const text = this.pending;
    this.pending = "";
    if (!text || !this.session) return;
    try {
      this.session.repeat(text);
      this.awaiting = true;
      clearTimeout(this.watchdog);
      // If the avatar never starts talking, hand the text to the backup voice.
      this.watchdog = setTimeout(() => {
        if (!this.awaiting) return;
        this.awaiting = false;
        this.emit("speak-failed", text + (this.pending ? " " + this.pending : ""));
        this.pending = "";
      }, this.cfg.liveAvatar?.speakTimeoutMs ?? 9000);
    } catch (err) {
      console.warn("[liveavatar] repeat failed", err);
      this.emit("speak-failed", text);
    }
  }

  get isSpeaking() { return this.speakingNow || this.awaiting || Boolean(this.pending); }

  stopSpeaking() {
    const wasBusy = this.speakingNow || this.awaiting;
    this.pending = "";
    this.awaiting = false;
    this.speakingNow = false;
    clearTimeout(this.watchdog);
    if (wasBusy) { try { this.session?.interrupt(); } catch {} }
  }

  unlock() {}
  startBargeIn() { this.bargeArmed = this.cfg.liveAvatar?.bargeIn !== false; }
  stopBargeIn() { this.bargeArmed = false; }

  /* ---------- lifecycle ---------- */
  reset() {
    clearTimeout(this.watchdog);
    this.ready = false;
    this.listening = false;
    this.speakingNow = false;
    this.awaiting = false;
    this.pending = "";
    this.session = null;
  }

  async stop() {
    const s = this.session;
    this.reset();
    try { this.video.pause(); this.video.srcObject = null; } catch {}
    if (s) { try { await s.stop(); } catch {} }
  }
}
