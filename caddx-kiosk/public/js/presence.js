// Camera presence detection: notices when a guest stands in front of the screen.
// Uses MediaPipe face detection (bundled locally, no CDN). If that cannot load,
// it falls back to simple motion detection so the kiosk keeps working.

export class Presence {
  constructor(cfg, videoEl) {
    this.cfg = cfg;
    this.video = videoEl;
    this.detector = null;
    this.mode = "off";
    this.present = false;
    this.firstSeen = 0;
    this.lastSeen = 0;
    this.handlers = { arrive: [], leave: [], seen: [] };
    this.prevFrame = null;
    this.canvas = document.createElement("canvas");
    this.canvas.width = 64;
    this.canvas.height = 48;
    this.ctx2d = this.canvas.getContext("2d", { willReadFrequently: true });
  }

  on(type, fn) { this.handlers[type].push(fn); return this; }
  emit(type, d) { this.handlers[type].forEach((fn) => fn(d)); }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("camera-unsupported");
    const stream = await navigator.mediaDevices.getUserMedia({
      video: this.cfg.lite
        ? { facingMode: "user", width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 10, max: 15 } }
        : { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 30 } },
      audio: false,
    });
    this.stream = stream;
    this.video.srcObject = stream;
    await this.video.play().catch(() => {});
    // If the camera is unplugged / fails, try again later.
    stream.getVideoTracks()[0]?.addEventListener("ended", () => setTimeout(() => this.restart(), 3000));

    try {
      const base = new URL(".", document.baseURI).href;
      const vision = await import(base + "vendor/mediapipe/vision_bundle.mjs");
      const fileset = await vision.FilesetResolver.forVisionTasks(base + "vendor/mediapipe/wasm");
      const make = (delegate) =>
        vision.FaceDetector.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: base + "models/blaze_face_short_range.tflite", delegate },
          runningMode: "VIDEO",
          minDetectionConfidence: 0.6,
        });
      // On light mode keep the GPU free for the live avatar video.
      if (this.cfg.lite) this.detector = await make("CPU");
      else { try { this.detector = await make("GPU"); } catch { this.detector = await make("CPU"); } }
      this.mode = "face";
    } catch (err) {
      console.warn("[presence] face detection unavailable, using motion detection:", err);
      this.mode = "motion";
    }
    this.loop();
    return this.mode;
  }

  async restart() {
    try {
      this.stream?.getTracks().forEach((t) => t.stop());
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      this.stream = stream;
      this.video.srcObject = stream;
      await this.video.play().catch(() => {});
      stream.getVideoTracks()[0]?.addEventListener("ended", () => setTimeout(() => this.restart(), 3000));
    } catch {
      setTimeout(() => this.restart(), 10000);
    }
  }

  loop() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), this.intervalMs || 200);
  }

  /** How often to look for faces (ms). Larger = less work for slow screens. */
  setInterval(ms) {
    this.intervalMs = ms;
    if (this.timer) this.loop();
  }

  detectNow() {
    const v = this.video;
    if (!v.videoWidth || v.readyState < 2) return false;
    if (this.mode === "face" && this.detector) {
      const res = this.detector.detectForVideo(v, performance.now());
      const minW = (this.cfg.minFaceWidth ?? 0.1) * v.videoWidth;
      return (res.detections || []).some((d) => d.boundingBox && d.boundingBox.width >= minW);
    }
    // motion fallback
    this.ctx2d.drawImage(v, 0, 0, 64, 48);
    const { data } = this.ctx2d.getImageData(0, 0, 64, 48);
    const gray = new Uint8Array(64 * 48);
    for (let i = 0; i < gray.length; i++) gray[i] = (data[i * 4] * 3 + data[i * 4 + 1] * 6 + data[i * 4 + 2]) / 10;
    let changed = 0;
    if (this.prevFrame) for (let i = 0; i < gray.length; i++) if (Math.abs(gray[i] - this.prevFrame[i]) > 28) changed++;
    this.prevFrame = gray;
    return changed / gray.length > 0.04;
  }

  tick() {
    let seen = false;
    try { seen = this.detectNow(); } catch (e) { /* frame not ready */ }
    const now = performance.now();
    this.emit("seen", seen);
    if (seen) {
      if (!this.firstSeen) this.firstSeen = now;
      this.lastSeen = now;
      if (!this.present && now - this.firstSeen >= (this.cfg.arriveMs ?? 800)) {
        this.present = true;
        this.emit("arrive");
      }
    } else {
      // motion mode: people stand still, so allow longer gaps before "not seen"
      const gap = this.mode === "motion" ? 4000 : 600;
      if (now - this.lastSeen > gap) this.firstSeen = 0;
      if (this.present && now - this.lastSeen >= (this.cfg.leaveMs ?? 20000)) {
        this.present = false;
        this.emit("leave");
      }
    }
  }

  /** Someone has been seen in the last `ms` milliseconds. */
  seenWithin(ms) { return this.lastSeen && performance.now() - this.lastSeen < ms; }
}
