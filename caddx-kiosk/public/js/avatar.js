// Hologram avatar: "materialize" entrance, idle breathing, talking motion.
// If assets/avatar-idle.mp4 and assets/avatar-talking.mp4 exist they are used
// (crossfaded by state). Otherwise the photo is animated with CSS.

export class Avatar {
  constructor(cfg) {
    this.el = document.getElementById("avatar");
    this.img = document.getElementById("avatarImg");
    this.idle = document.getElementById("avatarIdle");
    this.talk = document.getElementById("avatarTalk");
    this.cfg = cfg.avatarVideos || {};
    this.hasVideo = false;
    this.makeParticles();
  }

  async init() {
    const ok = async (url) => {
      if (!url) return false;
      try {
        const r = await fetch(url, { method: "HEAD", cache: "no-store" });
        return r.ok && (r.headers.get("content-type") || "").startsWith("video");
      } catch { return false; }
    };
    const [a, b] = await Promise.all([ok(this.cfg.idle), ok(this.cfg.talking)]);
    if (a && b) {
      for (const v of [this.idle, this.talk]) {
        v.muted = true;
        v.loop = true;
        v.playsInline = true;
        v.hidden = false;
        // Recover by itself if the screen pauses or stalls the video.
        v.addEventListener("pause", () => { if (this.wantPlaying(v)) setTimeout(() => this.kick(v), 300); });
        v.addEventListener("stalled", () => this.kick(v));
        v.addEventListener("error", () => setTimeout(() => this.reload(v), 1000));
      }
      this.idle.src = this.cfg.idle;
      this.talk.src = this.cfg.talking;
      this.talk.style.opacity = "0";
      // Show the video only once it really plays; until then the moving photo stays visible.
      this.idle.addEventListener("playing", () => this.el.classList.add("video-ok"));
      this.hasVideo = true;
      this.talking = false;
      this.kick(this.idle);
      this.startWatchdog();
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") this.kick(this.talking ? this.talk : this.idle);
      });
    }
  }

  wantPlaying(v) {
    return v === this.idle || (v === this.talk && this.talking);
  }

  kick(v) {
    if (!this.wantPlaying(v)) return;
    const p = v.play();
    if (p && p.catch) p.catch(() => {});
  }

  reload(v) {
    // Show the photo while the video reloads (never Android's grey placeholder).
    this.el.classList.add("video-loading");
    const t = v.currentTime;
    const ready = () => {
      v.removeEventListener("playing", ready);
      this.el.classList.remove("video-loading");
    };
    v.addEventListener("playing", ready);
    setTimeout(ready, 8000); // never leave the photo on forever
    v.load();
    try { v.currentTime = t; } catch {}
    this.kick(v);
  }

  /** Every 2 s: make sure the presenter video is really moving; restart / reload it if not. */
  startWatchdog() {
    const last = new Map();
    let stuck = 0, reloads = 0;
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const v = this.talking ? this.talk : this.idle;
      if (v.paused) this.kick(v);
      const prev = last.get(v);
      last.set(v, v.currentTime);
      if (prev !== undefined && Math.abs(v.currentTime - prev) < 0.01 && !v.seeking) {
        stuck++;
        if (stuck === 2) this.kick(v); // gentle nudge first
        if (stuck >= 5) { // ~10 s without moving: reload
          stuck = 0;
          reloads++;
          this.reload(v);
          // Video won't play on this screen: fall back to the moving photo, keep trying.
          if (reloads >= 3) this.el.classList.remove("video-ok");
        }
      } else {
        stuck = 0;
        if (v === this.idle && !v.paused) { reloads = 0; this.el.classList.add("video-ok"); }
      }
    }, 2000);
  }

  /** For diagnostics. */
  videoStatus() {
    if (!this.hasVideo) return "photo";
    const v = this.talking ? this.talk : this.idle;
    return (this.el.classList.contains("video-ok") ? "video" : "photo(video not playing)") + (v.paused ? " paused" : " playing") + " t=" + v.currentTime.toFixed(1);
  }

  materialize() {
    this.el.classList.remove("materialize");
    void this.el.offsetWidth; // restart animation
    this.el.classList.add("materialize");
  }

  setTalking(on) {
    if (!this.hasVideo) return;
    this.talking = on;
    if (on) {
      this.talk.play().catch(() => {});
      this.talk.style.opacity = "1";
    } else {
      this.talk.style.opacity = "0";
      setTimeout(() => { if (this.talk.style.opacity === "0") this.talk.pause(); }, 400);
    }
  }

  /** Show the HeyGen live video instead of the photo / local videos. */
  showLive(on) {
    if (on && !this.el.classList.contains("live")) this.materialize();
    this.el.classList.toggle("live", on);
  }

  pulse() {
    this.el.classList.add("pulse");
    clearTimeout(this.pulseT);
    this.pulseT = setTimeout(() => this.el.classList.remove("pulse"), 120);
  }

  makeParticles() {
    const box = document.getElementById("particles");
    for (let i = 0; i < 22; i++) {
      const p = document.createElement("i");
      p.style.left = 8 + Math.random() * 84 + "%";
      p.style.top = 40 + Math.random() * 55 + "%";
      p.style.animationDuration = 6 + Math.random() * 8 + "s";
      p.style.animationDelay = -Math.random() * 12 + "s";
      p.style.transform = `scale(${0.5 + Math.random()})`;
      box.appendChild(p);
    }
  }
}
