// CaddX chat core: validates the conversation, calls Claude with streaming,
// and forwards the text to the kiosk as Server-Sent Events (SSE).
// Used by server.js (Windows / local) and api/chat.js (Vercel).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const MODEL = process.env.CADDX_MODEL || "claude-haiku-5-5"; // fastest replies for live voice
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const EFFORT = EFFORTS.includes(process.env.CADDX_EFFORT) ? process.env.CADDX_EFFORT : "low"; // low = fastest replies for live voice
if (process.env.CADDX_EFFORT && EFFORT !== process.env.CADDX_EFFORT) {
  console.warn(`[caddx] CADDX_EFFORT="${process.env.CADDX_EFFORT}" is not valid (use ${EFFORTS.join("/")}); using "low".`);
}
// A spoken kiosk conversation is short. These limits keep each request small and
// stop the public endpoint being used as a free general-purpose chatbot.
const MAX_TURNS = 16; // messages kept per conversation
const MAX_USER_CHARS = 600; // a spoken question
const MAX_ASSISTANT_CHARS = 1500; // one of CaddX's short spoken answers

/**
 * Reads a knowledge file. Lines starting with ">" are staff-only notes and are
 * always dropped. For the club facts (dropUnfilled), lines that still contain
 * the "[FILL IN]" placeholder are dropped too, so CaddX never reads them out.
 * The placeholder filter must NOT run on system-prompt.md: its main rule
 * ("never invent facts... if a detail is marked [FILL IN]...") mentions it.
 */
function readKnowledge(file, { dropUnfilled = false } = {}) {
  const raw = fs.readFileSync(path.join(root, "knowledge", file), "utf8");
  return raw
    .split("\n")
    .filter((l) => !l.trimStart().startsWith(">") && !(dropUnfilled && l.includes("[FILL IN]")))
    .join("\n")
    .trim();
}

let cachedSystem = null;
export function buildSystemPrompt() {
  if (cachedSystem && process.env.NODE_ENV === "production") return cachedSystem;
  cachedSystem =
    readKnowledge("system-prompt.md") +
    "\n\nCLUB KNOWLEDGE (the only source for club-specific facts):\n" +
    readKnowledge("club-info.md", { dropUnfilled: true });
  return cachedSystem;
}

/** Today's date and time at the club, so CaddX can answer "is it open now?". */
export function clubTimeNote(now = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Bahrain",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  return `Right now at the club in Bahrain it is ${fmt.format(now)}.`;
}

/** Returns a clean messages array or throws an Error with .status = 400. */
export function validateMessages(input) {
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  if (!Array.isArray(input) || input.length === 0) throw bad("messages must be a non-empty array");
  const msgs = input.slice(-MAX_TURNS).map((m) => {
    if (!m || (m.role !== "user" && m.role !== "assistant")) throw bad("invalid role");
    if (typeof m.content !== "string") throw bad("content must be a string");
    const content = m.content.trim().slice(0, m.role === "user" ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS);
    return { role: m.role, content };
  });
  // The API requires the first message to be from the user and roles to alternate.
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  const merged = [];
  for (const m of msgs) {
    if (!m.content) continue;
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content += "\n" + m.content;
    else merged.push({ ...m });
  }
  if (!merged.length || merged[merged.length - 1].role !== "user") throw bad("last message must be from the user");
  return merged;
}

// Small per-IP rate limiter (protects the API key if the URL is misused).
// It is per server instance, so it is a speed bump, not a wall: the real lock
// is CADDX_KIOSK_KEY (see README "Lock the AI to the club's screens").
const PER_MINUTE = 20;
const PER_DAY = 1500; // several screens can share the club's one internet address
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const rec = hits.get(ip) || { minute: [], dayStart: now, day: 0 };
  rec.minute = rec.minute.filter((t) => now - t < 60_000);
  if (now - rec.dayStart > 86_400_000) Object.assign(rec, { dayStart: now, day: 0 });
  rec.minute.push(now);
  rec.day++;
  hits.set(ip, rec);
  if (hits.size > 5000) hits.clear();
  return rec.minute.length > PER_MINUTE || rec.day > PER_DAY;
}

let client = null;
function getClient() {
  // Must finish well inside Vercel's 60 s function limit (vercel.json), so a
  // slow request ends with a clean error event instead of being cut off.
  if (!client) client = new Anthropic({ maxRetries: 1, timeout: 25_000 });
  return client;
}

function send(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 200_000) throw Object.assign(new Error("body too large"), { status: 413 });
  }
  try {
    return JSON.parse(raw || "{}");
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400 });
  }
}

/** Node-style handler: (req, res). Works with Express and Vercel functions. */
export async function chatHandler(req, res) {
  if (req.method === "GET" || req.method === "HEAD") {
    // Warm-up ping from the kiosk when a guest walks up (avoids a cold start delay).
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST");
    return res.end("Method Not Allowed");
  }
  const kioskKey = process.env.CADDX_KIOSK_KEY;
  if (kioskKey && req.headers["x-caddx-key"] !== kioskKey) {
    res.statusCode = 401;
    return res.end("Unauthorized");
  }
  const ip = (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").toString().split(",")[0].trim();
  if (rateLimited(ip)) {
    res.statusCode = 429;
    return res.end("Too many requests");
  }

  let messages;
  try {
    const body = await readJsonBody(req);
    messages = validateMessages(body.messages);
  } catch (err) {
    res.statusCode = err.status || 400;
    return res.end(err.message);
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  if (process.env.CADDX_MOCK === "1") {
    // Offline demo / testing mode: no API call.
    const last = messages[messages.length - 1].content;
    const arabic = /[؀-ۿ]/.test(last);
    const reply = arabic
      ? "أهلاً بك في نادي الغولف الملكي. هذا وضع التجربة، وسأجيبك بشكل كامل عند تفعيل مفتاح الخدمة."
      : `You said: ${last}. This is demo mode. Add your Anthropic API key to get real answers.`;
    for (const word of reply.split(/(?<= )/)) {
      send(res, { type: "text", text: word });
      await new Promise((r) => setTimeout(r, 40));
    }
    send(res, { type: "done" });
    return res.end();
  }

  const controller = new AbortController();
  // Abort the Claude request if the kiosk disconnects (e.g. guest interrupted).
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const params = {
      model: MODEL,
      max_tokens: 2048,
      output_config: { effort: EFFORT },
      system: [
        { type: "text", text: buildSystemPrompt(), cache_control: { type: "ephemeral" } },
        // After the cached block, so the changing time doesn't break the cache.
        { type: "text", text: clubTimeNote() },
      ],
      messages,
    };
    // Server-side refusal fallback exists for the Opus / Fable / Sonnet 5.5 models (not Haiku).
    const useFallback = /^claude-(opus-5|fable-5|sonnet-5-5)/.test(MODEL);
    const stream = useFallback
      ? getClient().beta.messages.stream(
          { ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" },
          { signal: controller.signal },
        )
      : getClient().messages.stream(params, { signal: controller.signal });
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        send(res, { type: "text", text: event.delta.text });
      }
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") {
      send(res, { type: "refusal" });
    } else if (final.stop_reason === "max_tokens") {
      console.warn("[caddx] answer was cut off at max_tokens");
      send(res, { type: "cut" });
    }
    send(res, { type: "done" });
  } catch (err) {
    if (controller.signal.aborted) return res.end();
    console.error("[caddx] Claude error:", err?.status ?? "", err?.message ?? err);
    send(res, { type: "error", status: err?.status ?? 500 });
  }
  res.end();
}
