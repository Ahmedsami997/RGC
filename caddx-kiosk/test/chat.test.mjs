import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { validateMessages, chatHandler, buildSystemPrompt, clubTimeNote } from "../lib/chat.js";

test("validateMessages trims, merges and enforces user-last", () => {
  const out = validateMessages([
    { role: "assistant", content: "hi" },
    { role: "user", content: " a " },
    { role: "user", content: "b" },
  ]);
  assert.deepEqual(out, [{ role: "user", content: "a\nb" }]);
  assert.throws(() => validateMessages([]), /non-empty/);
  assert.throws(() => validateMessages([{ role: "system", content: "x" }]), /invalid role/);
  assert.throws(() => validateMessages([{ role: "user", content: "q" }, { role: "assistant", content: "a" }]), /last message/);
});

test("system prompt keeps the rules, excludes staff notes and unfilled facts", () => {
  const p = buildSystemPrompt();
  assert.ok(p.includes("CaddX"));
  assert.ok(p.includes("Colin Montgomerie"));
  // The main grounding rule must reach the model (it was once filtered out by
  // the [FILL IN] filter because the rule itself mentions "[FILL IN]").
  assert.ok(p.includes("Never invent prices, opening hours, phone numbers"));
  assert.ok(p.includes("use ONLY the facts in the CLUB KNOWLEDGE"));
  const club = p.split("CLUB KNOWLEDGE (the only source")[1];
  assert.ok(club && !club.includes("[FILL IN]"));
  assert.ok(!p.includes("HOW TO EDIT"));
});

test("club time note gives Bahrain day and time", () => {
  // 2026-12-02 12:30 UTC = Wednesday 3:30 pm in Bahrain (UTC+3)
  const note = clubTimeNote(new Date(Date.UTC(2026, 11, 2, 12, 30)));
  assert.match(note, /Wednesday/);
  assert.match(note, /2 December 2026/);
  assert.match(note, /3:30\s?pm/i);
});

test("validateMessages caps history and message length", () => {
  const many = [];
  for (let i = 0; i < 60; i++) many.push({ role: i % 2 ? "assistant" : "user", content: "x".repeat(5000) });
  many.push({ role: "user", content: "y".repeat(5000) });
  const out = validateMessages(many);
  assert.ok(out.length <= 16);
  assert.equal(out[out.length - 1].content.length, 600);
  assert.ok(out.filter((m) => m.role === "assistant").every((m) => m.content.length <= 1500));
});

test("chat handler streams SSE in mock mode", async () => {
  process.env.CADDX_MOCK = "1";
  const server = http.createServer(chatHandler).listen(0);
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const body = await res.text();
  assert.match(body, /"type":"text"/);
  assert.match(body, /"type":"done"/);
  const bad = await fetch(`http://127.0.0.1:${port}/api/chat`, { method: "POST", body: "{bad" });
  assert.equal(bad.status, 400);
  const get = await fetch(`http://127.0.0.1:${port}/api/chat`);
  assert.equal(get.status, 204); // warm-up ping
  const put = await fetch(`http://127.0.0.1:${port}/api/chat`, { method: "PUT" });
  assert.equal(put.status, 405);
  server.close();
  delete process.env.CADDX_MOCK;
});

import { buildTokenBody, avatarTokenHandler, SANDBOX_AVATAR_ID } from "../lib/liveavatar.js";

test("LiveAvatar token body: FULL mode, no context, language + voice", () => {
  const env = { LIVEAVATAR_AVATAR_ID: "av-1", LIVEAVATAR_VOICE_ID_EN: "v-en", LIVEAVATAR_VOICE_ID_AR: "v-ar", LIVEAVATAR_MAX_SESSION_SECONDS: "600" };
  const en = buildTokenBody("en", env);
  assert.equal(en.mode, "FULL");
  assert.equal(en.avatar_id, "av-1");
  assert.equal(en.is_sandbox, false);
  assert.deepEqual(en.avatar_persona, { language: "en", voice_id: "v-en" });
  assert.equal(en.avatar_persona.context_id, undefined);
  assert.equal(en.max_session_duration, 600);
  assert.equal(buildTokenBody("ar", env).avatar_persona.voice_id, "v-ar");
  const sb = buildTokenBody("en", { LIVEAVATAR_SANDBOX: "1" });
  assert.equal(sb.avatar_id, SANDBOX_AVATAR_ID);
  assert.equal(sb.is_sandbox, true);
  assert.equal(sb.avatar_persona.voice_id, undefined);
});

test("avatar-token handler: 404 when not configured, proxies token when configured", async () => {
  delete process.env.LIVEAVATAR_API_KEY;
  let server = http.createServer(avatarTokenHandler).listen(0);
  let port = server.address().port;
  let r = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "{}" });
  assert.equal(r.status, 404);
  server.close();

  // A leftover key alone must NOT switch the paid service back on.
  process.env.LIVEAVATAR_API_KEY = "test-key";
  server = http.createServer(avatarTokenHandler).listen(0);
  r = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: "POST", body: "{}" });
  assert.equal(r.status, 404);
  server.close();

  process.env.CADDX_LIVE_AVATAR = "1";
  process.env.LIVEAVATAR_SANDBOX = "1";
  const realFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://api.liveavatar.com")) {
      sent = { url, init };
      return new Response(JSON.stringify({ code: 1000, data: { session_id: "s1", session_token: "tok" }, message: "ok" }), { status: 200 });
    }
    return realFetch(url, init);
  };
  server = http.createServer(avatarTokenHandler).listen(0);
  port = server.address().port;
  r = await realFetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify({ lang: "ar" }) });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { sessionToken: "tok", sessionId: "s1", sandbox: true });
  assert.equal(sent.url, "https://api.liveavatar.com/v1/sessions/token");
  assert.equal(sent.init.headers["X-API-KEY"], "test-key");
  assert.equal(JSON.parse(sent.init.body).avatar_persona.language, "ar");
  server.close();
  globalThis.fetch = realFetch;
  delete process.env.LIVEAVATAR_API_KEY;
  delete process.env.LIVEAVATAR_SANDBOX;
  delete process.env.CADDX_LIVE_AVATAR;
});

import { ttsHandler, sttHandler, voiceConfigHandler } from "../lib/voice.js";

test("ElevenLabs voice: disabled without key, proxies TTS and STT with key", async () => {
  delete process.env.ELEVENLABS_API_KEY;
  let server = http.createServer(voiceConfigHandler).listen(0);
  let r = await fetch(`http://127.0.0.1:${server.address().port}/`);
  assert.deepEqual(await r.json(), { enabled: false });
  server.close();

  // A leftover key alone must NOT switch the paid service back on.
  process.env.ELEVENLABS_API_KEY = "el-key";
  server = http.createServer(voiceConfigHandler).listen(0);
  r = await fetch(`http://127.0.0.1:${server.address().port}/`);
  assert.deepEqual(await r.json(), { enabled: false });
  server.close();
  server = http.createServer(ttsHandler).listen(0);
  r = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi", lang: "en" }) });
  assert.equal(r.status, 404);
  server.close();

  process.env.CADDX_CLOUD_VOICE = "1";
  process.env.ELEVENLABS_VOICE_ID = "voice-1";
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (!u.startsWith("https://api.elevenlabs.io")) return realFetch(url, init);
    calls.push({ u, init });
    if (u.includes("/v1/text-to-speech/")) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/mpeg" } });
    if (u.endsWith("/v1/speech-to-text")) return new Response(JSON.stringify({ text: "مرحبا", language_code: "ara" }), { status: 200 });
    return new Response("{}", { status: 404 });
  };

  server = http.createServer(ttsHandler).listen(0);
  r = await realFetch(`http://127.0.0.1:${server.address().port}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Hello there", lang: "en" }) });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "audio/mpeg");
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [1, 2, 3]);
  const tts = calls.find((c) => c.u.includes("text-to-speech"));
  assert.match(tts.u, /\/v1\/text-to-speech\/voice-1\/stream\?output_format=mp3_44100_64/);
  assert.equal(tts.init.headers["xi-api-key"], "el-key");
  const tb = JSON.parse(tts.init.body);
  assert.equal(tb.model_id, "eleven_flash_v2_5");
  assert.equal(tb.language_code, "en");
  server.close();

  server = http.createServer(sttHandler).listen(0);
  r = await realFetch(`http://127.0.0.1:${server.address().port}/`, { method: "POST", headers: { "content-type": "audio/webm" }, body: new Uint8Array([9, 9, 9]) });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { text: "مرحبا", lang: "ar", langDetected: "ar", langProb: null });
  const st = calls.find((c) => c.u.endsWith("/v1/speech-to-text"));
  assert.equal(st.init.body.get("model_id"), "scribe_v3");
  assert.ok(st.init.body.getAll("keyterms").includes("CaddX"));
  assert.equal(st.init.body.get("file").size, 3);
  server.close();

  globalThis.fetch = realFetch;
  delete process.env.ELEVENLABS_API_KEY;
  delete process.env.ELEVENLABS_VOICE_ID;
  delete process.env.CADDX_CLOUD_VOICE;
});
