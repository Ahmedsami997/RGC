// HeyGen LiveAvatar: creates a short-lived session token on the server, so the
// LiveAvatar API key never reaches the kiosk browser.
//
// The session is created in FULL mode WITHOUT a context, which the LiveAvatar
// docs call "restricted mode": LiveAvatar's own AI does not answer the guest.
// It still listens and sends us the guest's words (user.transcription), and
// the avatar speaks the exact text Claude writes (repeat), lip-synced.

const API = process.env.LIVEAVATAR_API_URL || "https://api.liveavatar.com";
// The only avatar available in sandbox mode (free, ~1 minute sessions, for testing).
export const SANDBOX_AVATAR_ID = "dd73ea75-1218-4ef3-92ce-606d5f7fbc0a";

// Switched off by default (the presenter videos are used instead). A leftover
// LIVEAVATAR_API_KEY alone must not let anyone open paid avatar sessions.
export function liveAvatarEnabled() {
  return process.env.CADDX_LIVE_AVATAR === "1" && Boolean(process.env.LIVEAVATAR_API_KEY);
}

/** Builds the token request body for the given language ("en" | "ar"). */
export function buildTokenBody(lang, env = process.env) {
  const sandbox = env.LIVEAVATAR_SANDBOX === "1";
  const language = lang === "ar" ? "ar" : "en";
  const voiceId = language === "ar" ? env.LIVEAVATAR_VOICE_ID_AR || env.LIVEAVATAR_VOICE_ID_EN : env.LIVEAVATAR_VOICE_ID_EN;
  const persona = { language };
  if (voiceId) persona.voice_id = voiceId;
  const body = {
    mode: "FULL",
    avatar_id: sandbox ? env.LIVEAVATAR_AVATAR_ID || SANDBOX_AVATAR_ID : env.LIVEAVATAR_AVATAR_ID,
    is_sandbox: sandbox,
    interactivity_type: "CONVERSATIONAL",
    avatar_persona: persona, // no context_id on purpose: Claude is the brain
    video_settings: { quality: env.LIVEAVATAR_QUALITY || "high", encoding: "H264" },
  };
  const max = Number(env.LIVEAVATAR_MAX_SESSION_SECONDS);
  if (Number.isFinite(max) && max > 0) body.max_session_duration = Math.floor(max);
  return body;
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) break;
  }
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > 10; // a kiosk needs about one per guest
}

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

/** POST /api/avatar-token  { lang: "en" | "ar" }  ->  { sessionToken, sessionId } */
export async function avatarTokenHandler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "method" });
  const kioskKey = process.env.CADDX_KIOSK_KEY;
  if (kioskKey && req.headers["x-caddx-key"] !== kioskKey) return json(res, 401, { error: "unauthorized" });
  if (!liveAvatarEnabled()) return json(res, 404, { enabled: false });
  const body = buildTokenBody((await readBody(req)).lang);
  if (!body.avatar_id) return json(res, 500, { error: "LIVEAVATAR_AVATAR_ID is not set" });
  const ip = (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").toString().split(",")[0].trim();
  if (rateLimited(ip)) return json(res, 429, { error: "rate" });

  try {
    const r = await fetch(`${API}/v1/sessions/token`, {
      method: "POST",
      headers: { "X-API-KEY": process.env.LIVEAVATAR_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await r.json().catch(() => ({}));
    const token = data?.data?.session_token;
    if (!r.ok || !token) {
      console.error("[caddx] LiveAvatar token error:", r.status, data?.message || "");
      return json(res, 502, { error: "liveavatar", status: r.status, message: data?.message || "" });
    }
    return json(res, 200, { sessionToken: token, sessionId: data.data.session_id, sandbox: body.is_sandbox });
  } catch (err) {
    console.error("[caddx] LiveAvatar token request failed:", err?.message || err);
    return json(res, 502, { error: "liveavatar-unreachable" });
  }
}
