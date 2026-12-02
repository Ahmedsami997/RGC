// ElevenLabs cloud voice: speech-to-text (guest -> text) and text-to-speech
// (CaddX's answer -> audio). Used on screens that cannot listen or speak by
// themselves (e.g. Android panels without Google services). The API key stays
// on the server; the kiosk only talks to these endpoints.
//
//   GET  /api/voice            -> { enabled }
//   POST /api/tts  {text,lang} -> audio/mpeg
//   POST /api/stt  <audio>     -> { text, lang }

const API = "https://api.elevenlabs.io";
const TTS_MODEL = () => process.env.ELEVENLABS_TTS_MODEL || "eleven_flash_v2_5"; // fastest, supports Arabic
const STT_MODEL = () => process.env.ELEVENLABS_STT_MODEL || "scribe_v3"; // most accurate; falls back to scribe_v2
// Words the recogniser should expect (improves accuracy for names and golf terms).
const KEYTERMS = ["CaddX", "Royal Golf Club", "Montgomerie", "Wee Monty", "tee time", "Riffa", "Links", "Slice", "Café T", "Repartee", "Hickory's", "padel", "TrackMan", "handicap", "birdie", "كادكس", "نادي الغولف الملكي"];

// Switched off by default: the screens now listen and speak offline (Vosk +
// SherpaTTS). A leftover ELEVENLABS_API_KEY alone must not leave these public
// endpoints open to spending the club's ElevenLabs credit.
export function voiceEnabled() {
  return process.env.CADDX_CLOUD_VOICE === "1" && Boolean(process.env.ELEVENLABS_API_KEY);
}

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

function guard(req, res, limitPerMin) {
  const kioskKey = process.env.CADDX_KIOSK_KEY;
  if (kioskKey && req.headers["x-caddx-key"] !== kioskKey) { json(res, 401, { error: "unauthorized" }); return false; }
  if (!voiceEnabled()) { json(res, 404, { enabled: false }); return false; }
  const ip = (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").toString().split(",")[0].trim();
  const key = limitPerMin + ":" + ip;
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) hits.clear();
  if (arr.length > limitPerMin) { json(res, 429, { error: "rate" }); return false; }
  return true;
}
const hits = new Map();

/** ElevenLabs' own short reason (e.g. "missing_permissions", "quota_exceeded", "detected_unusual_activity"). */
function elevenReason(raw) {
  try {
    const d = typeof raw === "string" ? JSON.parse(raw) : raw;
    const det = d && d.detail;
    if (det && typeof det === "object") return [det.status, det.message].filter(Boolean).join(": ").slice(0, 220);
    if (typeof det === "string") return det.slice(0, 220);
  } catch {}
  return "";
}

async function readRaw(req, max) {
  if (Buffer.isBuffer(req.body)) return req.body; // express.raw
  if (req.readableEnded && req.body && typeof req.body === "object") return Buffer.from(JSON.stringify(req.body));
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// If no voice id is configured, use the first voice on the account (cached).
let defaultVoice = null;
async function pickVoice(lang) {
  const set = lang === "ar" ? process.env.ELEVENLABS_VOICE_ID_AR || process.env.ELEVENLABS_VOICE_ID : process.env.ELEVENLABS_VOICE_ID;
  if (set) return set;
  if (defaultVoice) return defaultVoice;
  const r = await fetch(`${API}/v1/voices`, { headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY } });
  const data = await r.json().catch(() => ({}));
  const voices = Array.isArray(data.voices) ? data.voices : [];
  const male = voices.find((v) => (v.labels?.gender || "").toLowerCase() === "male");
  defaultVoice = (male || voices[0])?.voice_id || null;
  if (!defaultVoice) throw new Error("no ElevenLabs voice found - set ELEVENLABS_VOICE_ID");
  return defaultVoice;
}

/** GET /api/voice */
export function voiceConfigHandler(_req, res) {
  json(res, 200, { enabled: voiceEnabled() });
}

/** POST /api/tts  { text, lang }  ->  audio/mpeg */
export async function ttsHandler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "method" });
  if (!guard(req, res, 120)) return;
  let body;
  try {
    body = req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? req.body : JSON.parse((await readRaw(req, 20_000)).toString("utf8") || "{}");
  } catch { return json(res, 400, { error: "invalid JSON" }); }
  const text = String(body.text || "").trim().slice(0, 1200);
  const lang = body.lang === "ar" ? "ar" : "en";
  if (!text) return json(res, 400, { error: "text required" });
  try {
    const voiceId = await pickVoice(lang);
    const r = await fetch(`${API}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=mp3_44100_64`, {
      method: "POST",
      headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({
        text,
        model_id: TTS_MODEL(),
        language_code: lang,
        apply_text_normalization: "on",
        voice_settings: { stability: 0.5, similarity_boost: 0.75, speed: Number(process.env.ELEVENLABS_SPEED) || 1 },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok || !r.body) {
      const msg = await r.text().catch(() => "");
      console.error("[caddx] ElevenLabs TTS error:", r.status, msg.slice(0, 300));
      return json(res, 502, { error: "tts", status: r.status, reason: elevenReason(msg) });
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "no-store");
    for await (const chunk of r.body) res.write(chunk);
    res.end();
  } catch (err) {
    console.error("[caddx] TTS failed:", err?.message || err);
    if (!res.headersSent) json(res, 502, { error: "tts-unreachable" });
    else res.end();
  }
}

/** POST /api/stt  (raw audio body, e.g. audio/webm)  ->  { text, lang } */
export async function sttHandler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "method" });
  if (!guard(req, res, 60)) return;
  let audio;
  try { audio = await readRaw(req, 4_000_000); } catch (err) { return json(res, err.status || 400, { error: err.message }); }
  if (!audio.length) return json(res, 400, { error: "audio required" });
  const type = (req.headers["content-type"] || "audio/webm").split(";")[0];
  const ext = type.includes("ogg") ? "ogg" : type.includes("mp4") || type.includes("aac") ? "m4a" : type.includes("wav") ? "wav" : "webm";
  const send = async (model, withTerms) => {
    const form = new FormData();
    form.append("model_id", model);
    form.append("file", new Blob([audio], { type }), `speech.${ext}`);
    form.append("tag_audio_events", "false");
    if (withTerms) for (const k of KEYTERMS) form.append("keyterms", k);
    return fetch(`${API}/v1/speech-to-text`, {
      method: "POST",
      headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY },
      body: form,
      signal: AbortSignal.timeout(20_000),
    });
  };
  try {
    // Best first (newest model + key terms); fall back step by step if the API rejects an option.
    const bad = (x) => x.status === 400 || x.status === 422;
    let r = await send(STT_MODEL(), true);
    if (bad(r)) r = await send(STT_MODEL(), false);
    if (bad(r) && STT_MODEL() !== "scribe_v2") r = await send("scribe_v2", false);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error("[caddx] ElevenLabs STT error:", r.status, JSON.stringify(data).slice(0, 300));
      return json(res, 502, { error: "stt", status: r.status, reason: elevenReason(data) });
    }
    const code = String(data.language_code || "").toLowerCase();
    const known = code.startsWith("ar") ? "ar" : code.startsWith("en") ? "en" : "other";
    return json(res, 200, {
      text: String(data.text || "").trim(),
      lang: known === "ar" ? "ar" : "en",
      langDetected: known, // "other" = not English/Arabic (usually noise) - the kiosk ignores it
      langProb: typeof data.language_probability === "number" ? data.language_probability : null,
    });
  } catch (err) {
    console.error("[caddx] STT failed:", err?.message || err);
    return json(res, 502, { error: "stt-unreachable" });
  }
}
