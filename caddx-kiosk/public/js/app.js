// CaddX kiosk controller: the live-call conversation loop.
//
//   attract ──(face seen / tap)──► greeting ──► listening ──(guest speaks)──► thinking ──► speaking ──┐
//      ▲                                          ▲   ▲                                              │
//      └──────(guest walks away / End)────────────┘   └───────(reply finished / guest interrupts)────┘

import { createSpeech, isArabic, SpeechRouter, VoiceWake } from "./speech.js";
import { LiveAvatarEngine } from "./liveavatar.js";
import { CloudSpeech } from "./cloudvoice.js";
import { runSelfTest } from "./selftest.js";
import { Presence } from "./presence.js";
import { Avatar } from "./avatar.js";

const cfg = window.CADDX_CONFIG || {};
const $ = (id) => document.getElementById(id);
const isAndroid = /Android/i.test(navigator.userAgent);

const TEXT = {
  en: {
    connecting: "Connecting…", liveFail: "Live avatar could not connect, using the photo", live: "Live", listening: "Listening…", thinking: "Thinking…", speaking: "Speaking", ready: "Tap to talk",
    welcome: "Hi there", standby: "Tap the mic to talk", conversation: "Conversation", empty: "Your conversation will appear here.",
    typeHere: "Type your question…",
    netError: "Sorry, I'm having trouble connecting right now. Please try again in a moment, or ask our reception team.",
    refusal: "Sorry, I can't help with that one. Is there anything about golf or the club I can help you with?",
    micBlocked: "Microphone access is blocked. Please allow the microphone for this app.",
    noMic: "No microphone found. Please check the microphone connection — you can still tap a question or type.",
    micBusy: "The microphone is being used by another app on this screen. Close it (e.g. the meeting app) — retrying…",
    noStt: "This screen can't recognise speech by itself. Add ELEVENLABS_API_KEY in Vercel (Settings → Environment Variables) and redeploy — meanwhile, tap the keyboard to type.",
    sttNetwork: "Voice recognition needs an internet connection. Retrying…",
    goodbye: "You're welcome! Enjoy your day at Royal Golf Club.",
    noTts: "This screen has no voice installed. Install the free “SherpaTTS” app (F-Droid), download a voice in it, and restart CaddX.",
    camBlocked: "Camera unavailable — tap the mic to start talking.",
  },
  ar: {
    connecting: "جارٍ الاتصال…", liveFail: "تعذر اتصال المقدم المباشر، سيتم استخدام الصورة", live: "مباشر", listening: "أستمع إليك…", thinking: "أفكر…", speaking: "أتحدث", ready: "اضغط للتحدث",
    welcome: "مرحباً", standby: "اضغط على الميكروفون للتحدث", conversation: "المحادثة", empty: "ستظهر محادثتك هنا.",
    typeHere: "اكتب سؤالك…",
    netError: "عذراً، أواجه مشكلة في الاتصال حالياً. يرجى المحاولة بعد قليل، أو التوجه إلى فريق الاستقبال.",
    refusal: "عذراً، لا أستطيع المساعدة في هذا. هل هناك شيء عن الغولف أو النادي أقدر أساعدك فيه؟",
    micBlocked: "الوصول إلى الميكروفون محظور. يرجى السماح باستخدام الميكروفون.",
    noMic: "لم يتم العثور على ميكروفون. يرجى التحقق من التوصيل — يمكنك الضغط على سؤال أو الكتابة.",
    micBusy: "الميكروفون مستخدم من تطبيق آخر على الشاشة. أغلق ذلك التطبيق — جارٍ إعادة المحاولة…",
    noStt: "هذه الشاشة لا تتعرف على الكلام بنفسها. أضف ELEVENLABS_API_KEY في Vercel ثم أعد النشر — وحتى ذلك الحين اضغط على لوحة المفاتيح للكتابة.",
    sttNetwork: "التعرف على الصوت يحتاج اتصالاً بالإنترنت. جارٍ إعادة المحاولة…",
    goodbye: "العفو! أتمنى لك يوماً ممتعاً في نادي الغولف الملكي.",
    noTts: "لا يوجد صوت مثبت في هذه الشاشة. ثبّت تطبيق «SherpaTTS» المجاني (F-Droid) وحمّل صوتاً فيه، ثم أعد تشغيل كادكس.",
    camBlocked: "الكاميرا غير متاحة — اضغط على الميكروفون لبدء التحدث.",
  },
};

/* ------------------------------------------------------------------ */
/* State                                                              */
/* ------------------------------------------------------------------ */
let baseSpeech = createSpeech(cfg);
const speech = new SpeechRouter(baseSpeech);
const avatar = new Avatar(cfg);
// HeyGen LiveAvatar (real lip-synced presenter). Falls back to the photo avatar
// + browser/Android voice whenever it is not configured or not reachable.
const live = cfg.liveAvatar?.enabled === false ? null : new LiveAvatarEngine(cfg, $("avatarLive"));
let liveDisabled = !live; // becomes true if the server has no LiveAvatar key
let liveConnecting = null;
let presence = null;

let lang = cfg.defaultLang === "ar" ? "ar" : "en";
let state = "boot";
let active = false; // a conversation (session) is running
let muted = false;
let history = []; // [{role, content}]
let turn = 0; // increments on every new turn; stale async work checks it
let abortCtrl = null;
let reply = null; // { turn, text, buffer, streamDone, spokenAny }
let emptyListens = 0;
let lastActivity = performance.now();
let bootTime = Date.now();
const maxEmptyListens = isAndroid && !window.CaddxNative ? 3 : 15;

const t = (k) => TEXT[lang][k];

// Light graphics on Android kiosk screens (big 4K panels have slow GPUs):
// removes blur / masks / blend effects that cause lag with live video.
const perfParam = new URLSearchParams(location.search).get("perf");
const lite = perfParam ? perfParam === "lite" : cfg.performance === "lite" || (cfg.performance !== "full" && isAndroid);
document.documentElement.classList.toggle("lite", lite);

/* ---------- wake word: "Hi CaddX" ---------- */
const WAKE_NAME = /(?:\b(?:cadd?(?:x|ex|ix|ax|ies|ie|y|ic|eks|ecks|dy)|kadd?(?:x|ex|ix|ax|ie|y|eks)|cad ?x|cat ?x|katx|catics?|katie|kady|cadie|cat checks|cad ex|card ex)\b|كاد ?كس|كادكس|كاديكس|كادي)/i;
const WAKE_HELLO = /^(?:hi|hey|hello|hallo|hiya|ok|okay|marhaba|مرحبا|مرحبًا|هلا|هاي|السلام عليكم|سلام)(?=$|[\s,.!?؟،])/i;
/** Returns null, or { rest } = the words said after the wake word ("hi caddx what time do you open" -> "what time do you open"). */
function matchWake(text) {
  const clean = (text || "").trim();
  const m = clean.match(WAKE_NAME);
  if (m) {
    const rest = clean.slice(m.index + m[0].length).replace(/^[\s,.!?؟،-]+/, "").trim();
    return { rest: rest.split(/\s+/).length >= 3 ? rest : "" };
  }
  // "Hello" alone also works when someone is standing in front of the camera.
  if (cfg.wake?.helloWhenSeen !== false && presence && presence.seenWithin(4000) && WAKE_HELLO.test(clean)) return { rest: "" };
  return null;
}
const touch = () => { lastActivity = performance.now(); };

/* ------------------------------------------------------------------ */
/* UI helpers                                                         */
/* ------------------------------------------------------------------ */
function setState(s) {
  state = s;
  if (s === "attract" || s === "standby") setTimeout(wakeListen, 400);
  else { wakeOn = false; voiceWake.stop(); }
  document.body.dataset.state = s;
  const icon = $("statusIcon");
  const label = { listening: t("listening"), thinking: t("thinking"), speaking: t("speaking"), standby: t("standby"), attract: t("welcome"), boot: "…" }[s] || "";
  $("statusText").textContent = label;
  icon.innerHTML =
    s === "speaking" ? '<span class="bars"><i></i><i></i><i></i><i></i></span>'
    : s === "thinking" ? '<span class="dots"><i></i><i></i><i></i></span>'
    : s === "listening" ? '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>'
    : '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.5"/></svg>';
  avatar.setTalking(s === "speaking");
}

function setCaption(text, kind = "") {
  const c = $("caption");
  c.dir = isArabic(text) ? "rtl" : "ltr";
  c.innerHTML = "";
  if (!text) return;
  const span = document.createElement("span");
  if (kind) span.className = kind;
  // show the end of long replies
  span.textContent = text.length > 220 ? "…" + text.slice(-220) : text;
  c.appendChild(span);
}

let bannerTimer;
function banner(msg, ms = 6000) {
  const b = $("banner");
  b.textContent = msg;
  b.hidden = false;
  clearTimeout(bannerTimer);
  if (ms) bannerTimer = setTimeout(() => (b.hidden = true), ms);
}

function renderChips() {
  const box = $("chips");
  box.innerHTML = "";
  box.dir = lang === "ar" ? "rtl" : "ltr";
  for (const q of (cfg.suggestions && cfg.suggestions[lang]) || []) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = q;
    b.addEventListener("click", () => { touch(); ask(q); });
    box.appendChild(b);
  }
}

function setLang(l, { restartListening = true } = {}) {
  if (l !== "en" && l !== "ar") return;
  const changed = l !== lang;
  lang = l;
  document.querySelectorAll(".lang").forEach((b) => b.classList.toggle("active", b.dataset.lang === l));
  $("liveLabel").textContent = t("live");
  $("typeInput").placeholder = t("typeHere");
  $("typeInput").dir = l === "ar" ? "rtl" : "ltr";
  $("drawerTitle").textContent = t("conversation");
  renderChips();
  setState(state);
  if (state === "attract") setCaption(cfg.attractText?.[lang] || "", "hint");
  if (changed && restartListening && active && live && speech.active === live) {
    // The avatar's ears are set per language: reconnect in the new language.
    useBase();
    live.stop().then(() => connectLive()).then((ok) => {
      if (!ok) return;
      if (!active) { live.stop(); return; }
      if (state === "listening" || state === "standby") { activateLive(); if (state === "listening") listen(); }
    });
  }
  if (changed && restartListening && state === "listening") listen();
}

let lastIssue = "";
let cloudVoiceStatus = "not checked";
function diagnostics() {
  let nat = {};
  try { nat = JSON.parse(window.CaddxNative?.info?.() || "{}"); } catch {}
  const parts = [
    "engine: " + speech.kind,
    "cloud voice: " + cloudVoiceStatus,
    "live: " + (live ? (live.ready ? "connected" : liveDisabled ? "off" : "idle") : "off"),
    "listen: " + (baseSpeech.sttSupported ? "yes" : "no"),
    "voice: " + (baseSpeech.ttsSupported ? "yes" : "no"),
    "camera: " + (presence ? presence.mode : "off"),
    "presenter: " + avatar.videoStatus(),
    "mode: " + (lite ? "lite" : "full"),
  ];
  if (nat.mediaVolume != null) parts.push(`volume: ${nat.mediaVolume}/${nat.mediaMax}`);
  if (muted) parts.push("CaddX muted");
  if (baseSpeech.kind === "cloud") parts.push("mic level: " + (baseSpeech.lastDb != null ? baseSpeech.lastDb.toFixed(0) + " dB" : "-") + (baseSpeech.micFlat ? " (flat - timed listening)" : ""));
  if (baseSpeech.lastHeard) parts.push("last heard: “" + baseSpeech.lastHeard.slice(0, 40) + "”");
  if (lastIssue) parts.push("last issue: " + lastIssue);
  return parts.join(" · ");
}

function renderTranscript() {
  const box = $("transcript");
  box.innerHTML = "";
  const diag = document.createElement("p");
  diag.className = "diag";
  diag.textContent = diagnostics();
  box.appendChild(diag);
  if (!history.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = t("empty");
    box.appendChild(p);
    return;
  }
  for (const m of history) {
    const d = document.createElement("div");
    d.className = "msg " + m.role;
    d.dir = isArabic(m.content) ? "rtl" : "ltr";
    d.textContent = m.content;
    box.appendChild(d);
  }
  box.scrollTop = box.scrollHeight;
}

/* ------------------------------------------------------------------ */
/* Conversation flow                                                  */
/* ------------------------------------------------------------------ */
/* ---------- "thank you" / "bye": end the conversation ---------- */
const CLOSING = /^(?:(?:ok(?:ay)?|great|perfect|cool|alright|no)[\s,.!]+)?(?:thank(?:s| you)(?: (?:so|very) much)?(?: for (?:your|the) help)?|that'?s all|that is all|(?:good)?\s?bye(?: bye)?|see you(?: later)?|no thanks?|nothing else|i'?m (?:good|done)|stop|شكرا|شكراً|شكرًا|مشكور|يعطيك العافية|الله يعطيك العافية|مع السلامة|خلاص|بس كذا|تمام شكرا|توقف)(?:[\s,.!؟]+(?:caddx|caddie|caddy|كادكس|very much|a lot|جزيلا|جزيلاً))*[\s,.!؟]*$/i;
function isClosing(text) {
  const t = (text || "").trim();
  return t.split(/\s+/).length <= 7 && CLOSING.test(t);
}
let endAfterSpeaking = false;
let wakeCooldownUntil = 0;
function sayGoodbye(text) {
  if (isArabic(text) && lang !== "ar") setLang("ar", { restartListening: false });
  history.push({ role: "user", content: text });
  renderTranscript();
  endAfterSpeaking = true;
  speakLocal(t("goodbye"));
}

/* ---------- warm-up: wake the server before the first question ---------- */
let lastWarm = 0;
function warmUp() {
  if (Date.now() - lastWarm < 4 * 60 * 1000) return;
  lastWarm = Date.now();
  const apiUrl = cfg.apiBase ? cfg.apiBase.replace(/\/+$/, "") + "/api/chat" : "api/chat";
  fetch(apiUrl, { method: "GET", cache: "no-store" }).catch(() => {});
}

/* ---------- wake-word listening (while nobody is talking to CaddX) ---------- */
let wakeOn = false;
let wakeBlocked = false; // mic denied / missing: stop trying
const voiceWake = new VoiceWake(cfg);
function wakeListen() {
  if (!cfg.wake || cfg.wake.enabled === false || wakeBlocked) return;
  if (!(state === "attract" || state === "standby")) return;
  if (speech.active !== baseSpeech || !started) return;
  // Listen for the actual words ("Hi CaddX") - with the cloud voice too, so the wake word
  // works even when the camera doesn't see the guest.
  if (baseSpeech.sttSupported) {
    wakeOn = true;
    speech.listen(cfg.wake.lang || "en", { wake: true });
    return;
  }
  // No speech recognition on this screen (e.g. Android panels without Google voice):
  // wake up when someone in front of the camera starts talking.
  voiceWake.start(() => {
    if (!(state === "attract" || state === "standby")) return;
    const someoneThere = !presence || presence.seenWithin(5000);
    if (someoneThere && performance.now() > wakeCooldownUntil) onWake("");
  }).then((ok) => {
    // Microphone not available right now (missing / used by another app): try again later.
    if (!ok) setTimeout(() => { if (state === "attract" || state === "standby") wakeListen(); }, 15000);
  });
}
function onWake(rest) {
  wakeOn = false;
  voiceWake.stop();
  speech.stopListening(true);
  touch();
  if (!active) startSession({ greet: !rest, first: rest });
  else if (rest) ask(rest);
  else listen();
}

/* ---------- live avatar helpers ---------- */
function useBase() {
  speech.use(baseSpeech);
  avatar.showLive(false);
}

function activateLive() {
  if (!live?.ready || !active) return false;
  speech.use(live);
  avatar.showLive(true);
  try { window.CaddxNative?.unmute?.(); } catch {}
  return true;
}

/** Connects the HeyGen avatar (once). Resolves true when the video is live. */
function connectLive() {
  if (!live || liveDisabled) return Promise.resolve(false);
  if (live.ready) return Promise.resolve(true);
  if (liveConnecting) return liveConnecting;
  const ms = cfg.liveAvatar?.connectTimeoutMs ?? 15000;
  liveConnecting = Promise.race([
    live.start(lang),
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ])
    .then(() => true)
    .catch((err) => {
      if (/HTTP 404/.test(err.message)) liveDisabled = true; // not configured on the server
      console.warn("[caddx] live avatar unavailable, using photo avatar:", err.message);
      // Show the reason on screen so staff can see why the live presenter is missing.
      if (err.message !== "superseded") { lastIssue = "live: " + err.message; banner(t("liveFail") + " — " + err.message, 10000); }
      live.stop();
      return false;
    })
    .finally(() => { liveConnecting = null; });
  return liveConnecting;
}

async function startSession({ greet = true, first = "" } = {}) {
  touch();
  warmUp();
  wakeOn = false;
  if (active) { if (state === "standby" || state === "attract") listen(); return; }
  active = true;
  history = [];
  emptyListens = 0;
  avatar.materialize();
  if (live && !liveDisabled) {
    setState("thinking");
    $("statusText").textContent = t("connecting");
    const ok = await connectLive();
    if (!active) { if (ok) live.stop(); return; } // guest left while connecting
    if (ok) activateLive();
  }
  if (first) ask(first);
  else if (greet && cfg.greeting?.[lang]) speakLocal(cfg.greeting[lang]);
  else listen();
}

function endSession() {
  turn++;
  endAfterSpeaking = false;
  active = false;
  if (live) { useBase(); live.stop(); } // stop the paid avatar session right away
  abortCtrl?.abort();
  abortCtrl = null;
  reply = null;
  speech.stopBargeIn();
  speech.stopSpeaking();
  speech.stopListening(true);
  history = [];
  renderTranscript();
  $("typeBar").hidden = true;
  $("btnKeyboard").classList.remove("on");
  setLang(cfg.defaultLang === "ar" ? "ar" : "en", { restartListening: false });
  setState("attract");
  setCaption(cfg.attractText?.[lang] || "", "hint");
}

/** Stop whatever CaddX is doing (speaking / thinking). Keeps what was said in history. */
function interrupt() {
  turn++;
  abortCtrl?.abort();
  abortCtrl = null;
  speech.stopBargeIn();
  speech.stopSpeaking();
  if (reply && !reply.local && !reply.streamDone && reply.text.trim()) {
    history.push({ role: "assistant", content: reply.text.trim() + " …" });
    renderTranscript();
  }
  reply = null;
}

function listen() {
  if (!active) { startSession(); return; }
  if (!speech.sttSupported) {
    // This screen can't recognise speech itself; the live avatar (HeyGen) can.
    if (live && !liveDisabled && !live.ready) {
      setState("thinking");
      $("statusText").textContent = t("connecting");
      connectLive().then((ok) => {
        if (!active) { if (ok) live.stop(); return; }
        if (ok && activateLive()) listen();
        else { setState("standby"); banner(t("noStt"), 0); }
      });
      return;
    }
    setState("standby");
    banner(t("noStt"), 0);
    return;
  }
  speech.stopBargeIn();
  setState("listening");
  speech.listen(lang); // last reply stays visible until the guest starts talking
}

function standby() {
  speech.stopListening(true);
  setState("standby");
}

/** Speak a fixed line (greeting / error), then go back to listening. */
function speakLocal(text) {
  const my = ++turn;
  reply = { turn: my, text, buffer: "", streamDone: true, local: true };
  setCaption(text);
  if (muted || !speech.ttsSupported) { setTimeout(() => my === turn && afterReply(), 600); return; }
  setState("speaking");
  for (const s of splitSentences(text, true).sentences) speech.speak(s, isArabic(s) ? "ar" : "en");
}

async function ask(text) {
  text = (text || "").trim();
  if (!text) return;
  touch();
  if (!active) {
    active = true;
    history = [];
    avatar.materialize();
    connectLive().then((ok) => { if (ok && !active) live.stop(); }); // switches over after this reply
  }
  interrupt();
  speech.stopListening(true);
  // "Thank you" / "bye" (spoken or typed) ends the conversation politely.
  if (isClosing(text)) { sayGoodbye(text); return; }
  if (isArabic(text) && lang !== "ar") setLang("ar", { restartListening: false });
  else if (!isArabic(text) && lang === "ar" && /[a-z]{3,}/i.test(text)) setLang("en", { restartListening: false });

  history.push({ role: "user", content: text });
  renderTranscript();
  const my = ++turn;
  reply = { turn: my, text: "", buffer: "", streamDone: false };
  setState("thinking");
  setCaption(text, "user");

  abortCtrl = new AbortController();
  let gotText = false;
  try {
    const apiUrl = cfg.apiBase ? cfg.apiBase.replace(/\/+$/, "") + "/api/chat" : "api/chat";
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cfg.kioskKey ? { "X-Caddx-Key": cfg.kioskKey } : {}) },
      body: JSON.stringify({ messages: history }),
      signal: abortCtrl.signal,
    });
    if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let failed = false;
    let refused = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (my !== turn) { reader.cancel().catch(() => {}); return; }
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data:")) continue;
          let ev;
          try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
          if (ev.type === "text") { gotText = true; onReplyText(my, ev.text); }
          else if (ev.type === "error") failed = true;
          else if (ev.type === "refusal") refused = true;
        }
      }
    }
    if (my !== turn) return;
    if (!gotText) {
      // nothing usable came back
      history.pop();
      renderTranscript();
      speakLocal(refused ? t("refusal") : t("netError"));
      if (failed) console.warn("[caddx] server reported an error");
      return;
    }
    onReplyDone(my);
  } catch (err) {
    if (my !== turn) return; // interrupted on purpose
    console.warn("[caddx] chat failed:", err);
    if (/HTTP 403/.test(err.message)) reportVoiceProblem("answering", "blocked by the Vercel Security Checkpoint (turn off Attack Challenge Mode / Bot Protection in Vercel → Firewall)");
    if (gotText) { onReplyDone(my); return; }
    history.pop();
    renderTranscript();
    speakLocal(t("netError"));
  } finally {
    if (my === turn) abortCtrl = null;
  }
}

function cleanForSpeech(s) {
  return s
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_#`~>|\[\]{}]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Split streamed text into speakable sentences. Returns {sentences, rest}. */
function splitSentences(text, flushAll = false) {
  const out = [];
  const re = /[^.!?؟…\n]*[.!?؟…]+["'”’)]*(\s+|$)|[^\n]*\n+/g;
  let last = 0;
  let m;
  let pending = "";
  while ((m = re.exec(text)) && m[0].length) {
    if (!flushAll && m.index + m[0].length === text.length && !/\s$/.test(m[0])) break; // may be mid-sentence ("3.5")
    pending += m[0];
    last = m.index + m[0].length;
    if (pending.trim().length >= 18) { out.push(pending.trim()); pending = ""; }
  }
  let rest = pending + text.slice(last);
  if (flushAll && rest.trim()) { out.push(rest.trim()); rest = ""; }
  return { sentences: out.map(cleanForSpeech).filter(Boolean), rest };
}

function onReplyText(my, delta) {
  if (!reply || reply.turn !== my) return;
  reply.text += delta;
  reply.buffer += delta;
  setCaption(reply.text);
  if (muted || !speech.ttsSupported) return;
  const { sentences, rest } = splitSentences(reply.buffer);
  reply.buffer = rest;
  for (const s of sentences) {
    if (state !== "speaking") setState("speaking");
    speech.speak(s, isArabic(s) ? "ar" : "en");
  }
}

function onReplyDone(my) {
  if (!reply || reply.turn !== my) return;
  reply.streamDone = true;
  history.push({ role: "assistant", content: reply.text.trim() });
  renderTranscript();
  if (muted || !speech.ttsSupported) { afterReply(); return; }
  const { sentences } = splitSentences(reply.buffer, true);
  reply.buffer = "";
  for (const s of sentences) {
    if (state !== "speaking") setState("speaking");
    speech.speak(s, isArabic(s) ? "ar" : "en");
  }
  if (!speech.isSpeaking) afterReply();
}

function afterReply() {
  speech.stopBargeIn();
  if (endAfterSpeaking) {
    endAfterSpeaking = false;
    wakeCooldownUntil = performance.now() + (cfg.wake?.cooldownMs ?? 15000); // don't wake up again straight away
    reply = null;
    endSession();
    return;
  }
  reply = null;
  touch();
  if (!active) return;
  if (live?.ready && speech.active !== live) activateLive();
  emptyListens = 0;
  listen();
}

/* ------------------------------------------------------------------ */
/* Speech events                                                      */
/* ------------------------------------------------------------------ */
if (live) {
  let reconnects = 0;
  live.on("disconnected", () => {
    if (speech.active !== live) return;
    console.warn("[caddx] live avatar disconnected");
    lastIssue = "live avatar disconnected";
    useBase();
    if (active && state === "speaking" && reply?.streamDone) afterReply();
    // Reconnect while the guest is still here (test-mode sessions end after about a minute).
    if (active && reconnects < 3) {
      reconnects++;
      connectLive().then((ok) => {
        if (!ok || !active) { if (ok && !active) live.stop(); return; }
        if (state === "listening" || state === "standby") { activateLive(); listen(); }
      });
    } else if (active && state === "listening") listen();
  });
  live.on("tts-start", () => { reconnects = 0; });
  live.on("speak-failed", (text) => {
    console.warn("[caddx] live avatar did not speak, using backup voice");
    banner(t("liveFail") + " — the avatar did not start speaking", 10000);
    useBase();
    live.stop();
    if (!active || muted) { if (reply?.streamDone) afterReply(); return; }
    for (const s of splitSentences(text, true).sentences) speech.speak(s, isArabic(s) ? "ar" : "en");
    if (!speech.isSpeaking && reply?.streamDone) afterReply();
  });
}

let noTtsShown = false;
speech.on("tts-unavailable", () => {
  lastIssue = "screen has no text-to-speech";
  if (!noTtsShown) { noTtsShown = true; banner(t("noTts"), 20000); }
  if (active && live && !liveDisabled && speech.active !== live) {
    connectLive().then((ok) => { if (ok && active) { activateLive(); if (state === "listening") listen(); } });
  }
});

speech.on("tts-start", () => {
  if (state !== "speaking" && reply) setState("speaking");
  // Allow the guest to interrupt by talking (like a phone call).
  // Interrupting by voice is off by default: CaddX always finishes his answer
  // (tap the mic to stop him). Turn on with voice.bargeIn: true in config.js.
  if (active && cfg.voice?.bargeIn === true) speech.startBargeIn();
});
speech.on("tts-word", () => avatar.pulse());
speech.on("tts-idle", () => {
  if (reply && reply.streamDone) afterReply();
});
speech.on("tts-blocked", () => {
  // Browser blocked audio until someone touches the screen.
  $("startOverlay").hidden = false;
});
speech.on("barge-in", () => {
  if (state !== "speaking" || cfg.voice?.bargeIn !== true) return;
  touch();
  interrupt();
  listen();
});

speech.on("stt-speech", touch);
speech.on("stt-partial", (text) => {
  if (state === "attract" || state === "standby") {
    // Wait for the full sentence ("Hi CaddX, what time do you open?") - handled in stt-final.
    return;
  }
  touch();
  if (state === "listening") setCaption(text, "user");
});
speech.on("stt-final", (text) => {
  if (state === "attract" || state === "standby") {
    if (performance.now() < wakeCooldownUntil) return; // just said goodbye
    const w = matchWake(text);
    if (w) onWake(w.rest);
    return;
  }
  if (state !== "listening") return;
  const relisten = () => setTimeout(() => { if (state === "listening") speech.listen(lang); }, 200);
  if (text.replace(/[^\p{L}\p{N}]/gu, "").length < 2) { relisten(); return; } // noise
  // Only accept speech while someone is actually in front of the screen (camera sees a face).
  const tappedRecently = performance.now() - lastTapAt < 20000; // someone touched the screen = someone is there
  if (cfg.voice?.requireFace !== false && presence && presence.mode === "face" && !presence.seenWithin(6000) && !tappedRecently) {
    console.info("[caddx] ignored speech with nobody in front of the screen:", text);
    lastIssue = "ignored speech (no one in front)";
    relisten();
    return;
  }
  touch();
  emptyListens = 0;
  ask(text);
});
speech.on("stt-end", ({ gotFinal }) => {
  if ((state === "attract" || state === "standby") && wakeOn) {
    setTimeout(() => { if (wakeOn) wakeListen(); }, gotFinal ? 150 : 300);
    return;
  }
  if (state !== "listening" || gotFinal) return;
  emptyListens++;
  const someoneThere = presence && presence.seenWithin(3000);
  if (emptyListens >= maxEmptyListens && !someoneThere) { standby(); return; }
  if (emptyListens >= maxEmptyListens * 4) { standby(); return; } // avoid endless beeping
  setTimeout(() => { if (state === "listening") speech.listen(lang); }, 250);
});
let netRetry = 0;
let micRetry = null;
speech.on("stt-error", (code) => {
  if (code === "no-speech" || code === "aborted") return; // stt-end handles retries
  if (String(code).startsWith("service-")) { reportVoiceProblem("listening", code.slice(8)); return; } // stt-end restarts
  if (wakeOn && code === "network") { wakeOn = false; setTimeout(() => { wakeOn = true; wakeListen(); }, 5000); return; }
  if (code === "not-supported" || code === "language-not-supported") {
    // No speech recognition service on this screen: switch to voice-activity wake-up
    // and let the live avatar do the listening during conversations.
    baseSpeech.sttSupported = false;
    const wasWake = wakeOn;
    wakeOn = false;
    if (wasWake) { wakeListen(); return; }
    listen();
    return;
  }
  if (wakeOn && code === "mic-busy") { wakeOn = false; setTimeout(() => { if (!active) wakeListen(); }, 10000); return; }
  const fatal = code === "not-allowed" || code === "service-not-allowed" || code === "audio-capture";
  if (wakeOn && !fatal) return;
  if (wakeOn && fatal) {
    wakeBlocked = true;
    // try again later (the microphone may come back, e.g. after another app releases it)
    setTimeout(() => { wakeBlocked = false; if (state === "attract" || state === "standby") wakeListen(); }, 20000);
  }
  wakeOn = false;
  if (code === "not-allowed" || code === "service-not-allowed") { banner(t("micBlocked"), 0); standby(); return; }
  if (code === "audio-capture" || code === "mic-busy") {
    lastIssue = code === "mic-busy" ? "microphone busy (another app)" : "no microphone";
    banner(t(code === "mic-busy" ? "micBusy" : "noMic"), 10000);
    standby();
    // Try the microphone again in a few seconds instead of waiting for a tap.
    clearTimeout(micRetry);
    micRetry = setTimeout(() => { if (active && state === "standby") listen(); }, 8000);
    return;
  }
  if (code === "not-supported") { banner(t("noStt"), 0); standby(); return; }
  if (code === "network") {
    banner(t("sttNetwork"), 4000);
    netRetry++;
    if (netRetry > 5) { netRetry = 0; standby(); }
    return;
  }
  console.warn("[caddx] speech recognition error:", code);
});

/* ------------------------------------------------------------------ */
/* Buttons                                                            */
/* ------------------------------------------------------------------ */
$("btnMic").addEventListener("click", () => {
  touch();
  $("banner").hidden = true;
  if (state === "attract" || !active) return startSession();
  if (state === "listening") return standby();
  if (state === "speaking" || state === "thinking") { interrupt(); return listen(); }
  listen();
});
$("btnCall").addEventListener("click", () => (active ? endSession() : startSession()));
$("btnBack").addEventListener("click", () => endSession());
$("btnMute").addEventListener("click", () => {
  muted = !muted;
  $("btnMute").classList.toggle("muted", muted);
  if (muted && speech.isSpeaking) {
    speech.stopSpeaking();
    speech.stopBargeIn();
    if (reply && reply.streamDone) afterReply();
  }
});
$("btnKeyboard").addEventListener("click", () => {
  touch();
  const bar = $("typeBar");
  bar.hidden = !bar.hidden;
  $("btnKeyboard").classList.toggle("on", !bar.hidden);
  if (!bar.hidden) {
    if (state === "listening") standby();
    $("typeInput").focus();
  }
});
$("typeBar").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("typeInput").value;
  $("typeInput").value = "";
  $("typeInput").blur();
  ask(v);
});
$("btnChat").addEventListener("click", () => { renderTranscript(); $("drawer").hidden = false; });
$("btnCloseDrawer").addEventListener("click", () => ($("drawer").hidden = true));
$("btnSelfTest").addEventListener("click", () => {
  $("drawer").hidden = true;
  runSelfTest({ cfg, presence, speech, stopConversation: () => { if (active) endSession(); speech.stopListening(true); wakeOn = false; } });
});
document.querySelectorAll(".lang").forEach((b) => b.addEventListener("click", () => { touch(); setLang(b.dataset.lang); }));

// Kiosk hardening: no context menu, no pinch zoom, no accidental selection.
document.addEventListener("contextmenu", (e) => e.preventDefault());
document.addEventListener("gesturestart", (e) => e.preventDefault());
let lastTapAt = 0;
document.addEventListener("pointerdown", () => { touch(); lastTapAt = performance.now(); }, { passive: true });

/* ------------------------------------------------------------------ */
/* Boot                                                               */
/* ------------------------------------------------------------------ */
async function keepAwake() {
  try { if ("wakeLock" in navigator) await navigator.wakeLock.request("screen"); } catch {}
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") keepAwake(); });

async function startCamera() {
  if (!cfg.camera?.enabled) return;
  presence = new Presence({ ...cfg.camera, lite }, $("camVideo"));
  try {
    const mode = await presence.start();
    console.info("[caddx] presence detection:", mode);
    if (cfg.camera.showPreview) $("camWrap").hidden = false;
    presence.on("seen", (seen) => $("camWrap").classList.toggle("seen", seen));
    if (lite) presence.setInterval(500);
    presence.on("arrive", () => {
      warmUp();
      if (!cfg.camera.autoGreet) return;
      if (!active) startSession();
      else if (state === "standby") listen();
    });
    presence.on("leave", () => {
      // Guest walked away: reset so the next person gets a fresh conversation.
      if (active && performance.now() - lastActivity > 8000) endSession();
    });
  } catch (err) {
    console.warn("[caddx] camera unavailable:", err);
    presence = null;
    banner(t("camBlocked"), 8000);
  }
}

async function warmUpMic() {
  // Ask for microphone permission once at start so it never interrupts a conversation.
  if (speech.kind !== "web" || !navigator.mediaDevices?.getUserMedia) return;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((tr) => tr.stop());
  } catch (err) {
    if (err && err.name === "NotAllowedError") banner(t("micBlocked"), 0);
    else if (err && err.name === "NotFoundError") banner(t("noMic"), 0);
  }
}

let started = false;
async function begin() {
  if (started) return;
  started = true;
  $("startOverlay").hidden = true;
  speech.unlock();
  await warmUpMic();
  await startCamera();
  setState("attract");
  setCaption(cfg.attractText?.[lang] || "", "hint");
  avatar.materialize();
  warmUp();
  if (new URLSearchParams(location.search).get("selftest") === "1") {
    setTimeout(() => runSelfTest({ cfg, presence, speech, stopConversation: () => { speech.stopListening(true); wakeOn = false; } }), 1500);
  }
}

// While nobody is talking to CaddX, now and then he does a short silent "talking" moment
// with an inviting line on screen, so he always looks alive.
let attractTick = 0;
setInterval(() => {
  const a = cfg.attract || {};
  if (a.enabled === false || active || state !== "attract") return;
  const lines = (a.lines && a.lines[lang]) || [];
  if (!lines.length) return;
  const line = lines[attractTick++ % lines.length];
  setCaption(line, "hint");
  avatar.setTalking(true);
  setTimeout(() => { if (!active && state === "attract") avatar.setTalking(false); }, a.talkMs ?? 5000);
  setTimeout(() => { if (!active && state === "attract") setCaption(cfg.attractText?.[lang] || "", "hint"); }, (a.talkMs ?? 5000) + 4000);
}, (cfg.attract && cfg.attract.everyMs) || 30000);

// Live microphone meter: the ring around the mic button grows with what the mic hears.
setInterval(() => {
  const db = baseSpeech.kind === "cloud" && (baseSpeech.listening || wakeOn) ? baseSpeech.lastDb : null;
  const lvl = db == null || !isFinite(db) ? 0 : Math.max(0, Math.min(1, (db + 65) / 45));
  $("btnMic").style.setProperty("--mic-level", lvl.toFixed(2));
}, 100);

// Every few seconds: end abandoned conversations, nightly refresh.
setInterval(() => {
  const idle = performance.now() - lastActivity;
  if (active && (state === "standby" || state === "listening")) {
    const someoneThere = presence && presence.seenWithin(5000);
    if (!someoneThere && idle > 60000) endSession();
    if (someoneThere && state === "standby" && idle > 180000) endSession();
  }
  // Live avatar minutes cost credits: end a silent conversation sooner.
  if (active && speech.active === live && (state === "listening" || state === "standby") && idle > (cfg.liveAvatar?.idleEndMs ?? 120000)) endSession();
  const h = cfg.nightlyReloadHour;
  if (h != null && !active && new Date().getHours() === h && Date.now() - bootTime > 2 * 3600 * 1000) location.reload();
}, 5000);

/** Switch to the ElevenLabs cloud voice when the server has it; retry until reachable. */
let cloudTimer = null;
async function checkCloudVoice() {
  try {
    const base = cfg.apiBase ? cfg.apiBase.replace(/\/+$/, "") + "/" : "";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const r = await fetch(base + "api/voice", { cache: "no-store", signal: ctrl.signal });
    clearTimeout(timer);
    const blocked = (r.headers.get("content-type") || "").includes("text/html");
    const info = r.ok && !blocked ? await r.json() : {};
    cloudVoiceStatus = info.enabled ? "on" : blocked ? "BLOCKED by Vercel Security Checkpoint" : r.ok ? "off (no ELEVENLABS_API_KEY on server)" : "error " + r.status;
    if (blocked) reportVoiceProblem("connecting", "blocked by the Vercel Security Checkpoint (turn off Attack Challenge Mode / Bot Protection in Vercel → Firewall)");
    if (info.enabled) {
      if (baseSpeech.kind !== "cloud") {
        const cloud = new CloudSpeech(cfg);
        cloud.on("tts-error", (code) => reportVoiceProblem("speaking", code));
        const wasListening = wakeOn;
        speech.stopListening(true);
        baseSpeech = cloud;
        speech.base = cloud;
        speech.use(cloud);
        console.info("[caddx] using ElevenLabs cloud voice");
        if (wasListening || state === "attract" || state === "standby") { wakeOn = false; wakeBlocked = false; setTimeout(wakeListen, 300); }
      }
      return true;
    }
    if (r.ok) return false; // server reachable but no key: nothing to retry
  } catch (err) {
    cloudVoiceStatus = "unreachable (retrying)";
  }
  clearTimeout(cloudTimer);
  cloudTimer = setTimeout(checkCloudVoice, 10000); // network not ready yet / cold start: try again
  return false;
}

/** Voice service problems (credits, key, server) are shown once in a while, never silently. */
let lastProblemShown = -Infinity;
function reportVoiceProblem(what, code) {
  lastIssue = `voice service ${what} failed: ${code}`;
  console.warn("[caddx]", lastIssue);
  if (performance.now() - lastProblemShown > 120000) {
    lastProblemShown = performance.now();
    const hint = /Vercel Security Checkpoint/.test(code) ? "" : " Check the ElevenLabs account/credits and ELEVENLABS_API_KEY in Vercel.";
    banner(`CaddX can't ${what === "speaking" ? "speak" : what === "listening" ? "listen" : "connect"}: ${code}.${hint}`, 15000);
  }
}

(async function boot() {
  setLang(lang, { restartListening: false });
  setState("boot");
  keepAwake();
  avatar.init().catch(() => {});
  avatar.materialize();
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});

  // ElevenLabs cloud voice (set up on the server): CaddX hears and speaks through it,
  // so it works on screens with no built-in speech recognition or voice.
  if (cfg.cloudVoice !== false) await checkCloudVoice();

  const params = new URLSearchParams(location.search);
  // Inside the CaddX Android app (or with ?kiosk=1) start immediately - no "touch to start".
  const kioskLaunch = params.get("kiosk") === "1" || Boolean(window.CaddxNative);
  // Browsers only allow sound after a touch. The Windows launcher and the Android
  // app remove that limit, so they start immediately; otherwise ask for one tap.
  const overlay = $("startOverlay");
  overlay.addEventListener("click", () => { overlay.hidden = true; if (!started) begin(); else speech.unlock(); });
  if (kioskLaunch) begin();
  else overlay.hidden = false;
})();
