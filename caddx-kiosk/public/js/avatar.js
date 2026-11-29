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
      this.idle.src = this.cfg.idle;
      this.talk.src = this.cfg.talking;
      this.idle.hidden = false;
      this.talk.hidden = false;
      this.talk.style.opacity = "0";
      await this.idle.play().catch(() => {});
      this.img.style.visibility = "hidden";
      this.hasVideo = true;
    }
  }

  materialize() {
    this.el.classList.remove("materialize");
    void this.el.offsetWidth; // restart animation
    this.el.classList.add("materialize");
  }

  setTalking(on) {
    if (!this.hasVideo) return;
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
