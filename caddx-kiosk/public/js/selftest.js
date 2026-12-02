// CaddX self-test: checks, step by step, everything CaddX needs to hear and speak
// on this screen, and shows the result of each step in plain words.
//   1. Server + cloud voice   2. Sound (plays a test sentence)
//   3. Microphone (live level meter + records "Hi CaddX" and shows what was heard)
//   4. Camera
// Open it from the conversation panel ("Run sound & mic test") or with ?selftest=1.

export async function runSelfTest({ cfg, presence, speech, stopConversation }) {
  stopConversation?.();
  const base = cfg.apiBase ? cfg.apiBase.replace(/\/+$/, "") + "/" : "";
  const headers = (extra = {}) => ({ ...extra, ...(cfg.kioskKey ? { "X-Caddx-Key": cfg.kioskKey } : {}) });

  const box = document.createElement("div");
  box.className = "selftest";
  box.innerHTML = `
    <div class="st-card">
      <h2>CaddX sound &amp; mic test</h2>
      <ol class="st-steps"></ol>
      <div class="st-meter" hidden><div class="st-bar"></div><span class="st-db"></span></div>
      <p class="st-heard" hidden></p>
      <div class="st-actions"><button class="st-again">Run again</button><button class="st-close">Close</button></div>
    </div>`;
  document.body.appendChild(box);
  const steps = box.querySelector(".st-steps");
  const meter = box.querySelector(".st-meter");
  const bar = box.querySelector(".st-bar");
  const dbText = box.querySelector(".st-db");
  const heard = box.querySelector(".st-heard");
  let cancelled = false;
  const close = () => { cancelled = true; box.remove(); };
  // Closing restarts CaddX cleanly (listening resumes from the start).
  box.querySelector(".st-close").onclick = () => { close(); location.reload(); };
  box.querySelector(".st-again").onclick = () => { close(); runSelfTest({ cfg, presence, speech, stopConversation }); };

  const step = (title) => {
    const li = document.createElement("li");
    li.innerHTML = `<b>${title}</b> <span class="st-res">…</span>`;
    steps.appendChild(li);
    return (ok, text) => {
      li.className = ok === true ? "ok" : ok === false ? "bad" : "warn";
      li.querySelector(".st-res").textContent = (ok === true ? "✅ " : ok === false ? "❌ " : "⚠️ ") + text;
    };
  };
  const timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };

  // 1. Server / cloud voice
  let cloud = false;
  {
    const done = step("1. Internet & CaddX server");
    try {
      const r = await fetch(base + "api/voice", { cache: "no-store", signal: timeout(8000) });
      const ct = r.headers.get("content-type") || "";
      if (!ct.includes("json")) done(false, `server answered with a web page (HTTP ${r.status}) instead of data - a security/login page may be blocking it`);
      else {
        const j = await r.json();
        cloud = cfg.cloudVoice !== false && Boolean(j.enabled);
        done(true, cloud ? "connected · voice: ElevenLabs cloud voice" : "connected · voice: the screen's own offline voice");
      }
    } catch (e) { done(false, "cannot reach the server (" + (e.name === "AbortError" ? "timeout" : e.message) + ")"); }
  }
  if (cancelled) return;

  // 2. Sound
  {
    const done = step("2. Sound (you should hear a sentence now)");
    let vol = "";
    try { const i = JSON.parse(window.CaddxNative?.info?.() || "{}"); if (i.mediaVolume != null) vol = ` · screen media volume ${i.mediaVolume}/${i.mediaMax}`; } catch {}
    if (!cloud && speech && speech.kind === "native") {
      // Offline voice: the screen's own text-to-speech engine (e.g. SherpaTTS).
      const result = await new Promise((resolve) => {
        let finished = false;
        const onStart = () => fin("played");
        const onNone = () => fin("no voice engine installed - install SherpaTTS (F-Droid) and download a voice in it");
        const fin = (r) => {
          if (finished) return;
          finished = true;
          speech.off("tts-start", onStart);
          speech.off("tts-unavailable", onNone);
          resolve(r);
        };
        speech.on("tts-start", onStart);
        speech.on("tts-unavailable", onNone);
        setTimeout(() => fin(speech.ttsSupported ? "the voice engine did not start speaking (open SherpaTTS once and download a voice)" : "no voice engine installed - install SherpaTTS (F-Droid) and download a voice in it"), 12000);
        if (!speech.ttsSupported) onNone();
        else speech.speak("This is CaddX. Sound test. Can you hear me?", "en");
      });
      done(result === "played" ? true : false, (result === "played" ? "the screen's voice is speaking - if you heard nothing, turn the volume up" : result) + vol);
    } else if (!cloud) done(false, "skipped - no voice service" + vol);
    else {
      try {
        window.CaddxNative?.unmute?.();
        const r = await fetch(base + "api/tts", { method: "POST", headers: headers({ "Content-Type": "application/json" }), body: JSON.stringify({ text: "This is CaddX. Sound test. Can you hear me?", lang: "en" }), signal: timeout(15000) });
        if (!r.ok) throw new Error("voice service error HTTP " + r.status);
        const url = URL.createObjectURL(await r.blob());
        const a = new Audio(url);
        a.volume = 1;
        const result = await new Promise((resolve) => {
          const t = setTimeout(() => resolve(a.currentTime > 0.3 ? "played" : "stuck at " + a.currentTime.toFixed(1) + "s"), 9000);
          a.onended = () => { clearTimeout(t); resolve("played"); };
          a.onerror = () => { clearTimeout(t); resolve("audio error " + (a.error && a.error.code)); };
          a.play().catch((e) => { clearTimeout(t); resolve("blocked: " + e.name); });
        });
        URL.revokeObjectURL(url);
        if (result === "played") done(true, "played - if you heard nothing, turn the screen volume up" + vol);
        else done(false, result + vol);
      } catch (e) { done(false, e.message + vol); }
    }
  }
  if (cancelled) return;

  // 3. Microphone
  {
    const done = step("3. Microphone - say “Hi CaddX” now");
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e2) {
        done(false, e2.name === "NotAllowedError" ? "microphone permission blocked" : e2.name === "NotReadableError" ? "microphone used by another app (e.g. meeting app)" : "no microphone (" + e2.name + ")");
      }
    }
    if (stream) {
      const label = stream.getAudioTracks()[0]?.label || "microphone";
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      ctx.resume?.();
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Float32Array(an.fftSize);
      let peak = -100, quiet = 0, n = 0;
      meter.hidden = false;
      const types = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
      const mime = types.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported?.(t)) || "";
      let rec = null; const chunks = [];
      try { rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined); rec.ondataavailable = (e) => e.data.size && chunks.push(e.data); rec.start(250); } catch (e) { rec = null; }
      const t0 = performance.now();
      await new Promise((resolve) => {
        const iv = setInterval(() => {
          an.getFloatTimeDomainData(buf);
          let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
          const db = 20 * Math.log10(Math.sqrt(s / buf.length) + 1e-8);
          peak = Math.max(peak, db); n++; if (n < 15) quiet += db;
          bar.style.width = Math.max(0, Math.min(100, (db + 70) * 1.6)) + "%";
          dbText.textContent = `${db.toFixed(0)} dB (peak ${peak.toFixed(0)})`;
          if (cancelled || performance.now() - t0 > 5000) { clearInterval(iv); resolve(); }
        }, 50);
      });
      const roomDb = quiet / Math.min(n, 14);
      const blob = await new Promise((resolve) => {
        if (!rec) return resolve(null);
        rec.onstop = () => resolve(new Blob(chunks, { type: rec.mimeType || mime || "audio/webm" }));
        try { rec.stop(); } catch { resolve(null); }
      });
      stream.getTracks().forEach((t) => t.stop());
      ctx.close?.();
      const levelInfo = `${label} · room ${roomDb.toFixed(0)} dB, loudest ${peak.toFixed(0)} dB`;
      if (peak < -55) done(false, "almost no sound from the microphone - it may be muted, disabled or used by another app · " + levelInfo);
      else if (peak - roomDb < 12) done(null, "the microphone hears you only a little above the room noise - speak closer/louder · " + levelInfo);
      else done(true, "hears sound · " + levelInfo);
      // transcription
      const tDone = step(cloud ? "4. Understanding speech (ElevenLabs)" : "4. Understanding speech");
      if (!rec) tDone(false, "this screen can't record audio (MediaRecorder missing)");
      else if (!cloud && speech && speech.kind === "native") {
        // Offline recognition on the screen (Vosk inside the CaddX app v6+).
        heard.hidden = false;
        heard.textContent = "Say “Hi CaddX” again now…";
        const text = await new Promise((resolve) => {
          let finished = false;
          const onFinal = (t) => fin(t);
          const onEnd = ({ gotFinal } = {}) => { if (!gotFinal) setTimeout(() => fin(""), 300); };
          const onErr = (c) => { if (c === "not-supported") fin(null); };
          const fin = (r) => {
            if (finished) return;
            finished = true;
            speech.off("stt-final", onFinal);
            speech.off("stt-end", onEnd);
            speech.off("stt-error", onErr);
            resolve(r);
          };
          speech.on("stt-final", onFinal);
          speech.on("stt-end", onEnd);
          speech.on("stt-error", onErr);
          setTimeout(() => fin(""), 14000);
          speech.listen("en");
        });
        speech.stopListening(true);
        heard.textContent = text ? `CaddX heard: “${text}”` : "CaddX heard: (nothing)";
        if (text === null) tDone(false, "offline speech recognition not available - install CaddX app v6");
        else if (!text) tDone(false, "no words recognised - speak louder/closer");
        else tDone(true, "offline recognition works");
      }
      else if (!cloud) tDone(false, "skipped - no speech service");
      else if (blob) {
        try {
          const r = await fetch(base + "api/stt", { method: "POST", headers: headers({ "Content-Type": blob.type }), body: blob, signal: timeout(20000) });
          const j = r.ok ? await r.json() : {};
          heard.hidden = false;
          heard.textContent = j.text ? `CaddX heard: “${j.text}” (${j.langDetected || j.lang})` : "CaddX heard: (nothing)";
          if (!r.ok) tDone(false, "speech service error HTTP " + r.status);
          else if (/cadd?(?:x|ex|ix|ie|y)|kadd?ex|كادكس/i.test(j.text || "")) tDone(true, "recognised “Hi CaddX” correctly");
          else tDone(j.text ? null : false, j.text ? "understood speech, but not the word “CaddX” - try again, a bit closer" : "no words recognised - speak louder/closer");
        } catch (e) { tDone(false, e.message); }
      }
    }
  }
  if (cancelled) return;

  // 5. Camera
  {
    const done = step("5. Camera (sees a person)");
    if (!presence) done(false, "camera not available");
    else done(presence.seenWithin(5000) ? true : null, `mode ${presence.mode} · ${presence.seenWithin(5000) ? "a person is seen" : "nobody seen right now - stand in front of the screen"}`);
  }
}
