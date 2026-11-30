// CaddX local server: serves the kiosk app and the /api/chat endpoint.
// Windows kiosk: run with start-caddx.bat. Open http://localhost:8787
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { chatHandler, MODEL } from "./lib/chat.js";
import { avatarTokenHandler, liveAvatarEnabled } from "./lib/liveavatar.js";
import { voiceConfigHandler, ttsHandler, sttHandler, voiceEnabled } from "./lib/voice.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";

app.disable("x-powered-by");
app.post("/api/stt", express.raw({ type: "*/*", limit: "4mb" }), sttHandler);
app.use(express.json({ limit: "200kb" }));
app.get("/api/voice", voiceConfigHandler);
app.post("/api/tts", ttsHandler);
app.all("/api/chat", chatHandler);
app.post("/api/avatar-token", avatarTokenHandler);
app.get("/api/health", (_req, res) =>
  res.json({ ok: true, model: MODEL, mock: process.env.CADDX_MOCK === "1", keySet: Boolean(process.env.ANTHROPIC_API_KEY), liveAvatar: liveAvatarEnabled(), cloudVoice: voiceEnabled() }),
);
app.use(
  express.static(path.join(root, "public"), {
    setHeaders(res, file) {
      if (file.endsWith(".wasm")) res.setHeader("Content-Type", "application/wasm");
      if (file.endsWith(".html") || file.endsWith("sw.js")) res.setHeader("Cache-Control", "no-cache");
    },
  }),
);

app.listen(PORT, HOST, () => {
  console.log(`\n  CaddX is running:  http://localhost:${PORT}\n  Model: ${MODEL}${process.env.CADDX_MOCK === "1" ? "  (DEMO MODE - no API calls)" : ""}`);
  if (!process.env.ANTHROPIC_API_KEY && process.env.CADDX_MOCK !== "1") {
    console.warn("  WARNING: ANTHROPIC_API_KEY is not set. Put it in the .env file.\n");
  }
});
