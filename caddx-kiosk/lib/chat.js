// CaddX chat core: validates the conversation, calls Claude with streaming,
// and forwards the text to the kiosk as Server-Sent Events (SSE).
// Used by server.js (Windows / local) and api/chat.js (Vercel).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const MODEL = process.env.CADDX_MODEL || "claude-haiku-5-5"; // fastest replies for live voice
const EFFORT = process.env.CADDX_EFFORT || "low"; // low = fastest replies for live voice
const MAX_TURNS = 40; // messages kept per conversation
const MAX_CHARS = 2000; // per message

function readKnowledge(file) {
  const raw = fs.readFileSync(path.join(root, "knowledge", file), "utf8");
  // Drop staff-only instructions (lines starting with ">") and unfilled facts.
  return raw
    .split("\n")
    .filter((l) => !l.trimStart().startsWith(">") && !l.includes("[FILL IN]"))
    .join("\n")
    .trim();
}

let cachedSystem = null;
export function buildSystemPrompt() {
  if (cachedSystem && process.env.NODE_ENV === "production") return cachedSystem;
  cachedSystem =
    readKnowledge("system-prompt.md") +
    "\n\nCLUB KNOWLEDGE (the only source for club-specific facts):\n" +
    readKnowledge("club-info.md");
  return cachedSystem;
}

/** Returns a clean messages array or throws an Error with .status = 400. */
export function validateMessages(input) {
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  if (!Array.isArray(input) || input.length === 0) throw bad("messages must be a non-empty array");
  const msgs = input.slice(-MAX_TURNS).map((m) => {
    if (!m || (m.role !== "user" && m.role !== "assistant")) throw bad("invalid role");
    if (typeof m.content !== "string") throw bad("content must be a string");
    const content = m.content.trim().slice(0, MAX_CHARS);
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

// Very small per-IP rate limiter (protects the API key if the URL leaks).
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > 30;
}

let client = null;
function getClient() {
  if (!client) client = new Anthropic({ maxRetries: 2, timeout: 60_000 });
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
      system: [{ type: "text", text: buildSystemPrompt(), cache_control: { type: "ephemeral" } }],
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
    }
    send(res, { type: "done" });
  } catch (err) {
    if (controller.signal.aborted) return res.end();
    console.error("[caddx] Claude error:", err?.status ?? "", err?.message ?? err);
    send(res, { type: "error", status: err?.status ?? 500 });
  }
  res.end();
}
