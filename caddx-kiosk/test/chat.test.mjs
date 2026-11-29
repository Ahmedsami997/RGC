import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { validateMessages, chatHandler, buildSystemPrompt } from "../lib/chat.js";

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

test("system prompt excludes staff notes and unfilled facts", () => {
  const p = buildSystemPrompt();
  assert.ok(p.includes("CaddX"));
  assert.ok(p.includes("Colin Montgomerie"));
  assert.ok(!p.includes("[FILL IN]"));
  assert.ok(!p.includes("HOW TO EDIT"));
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
  assert.equal(get.status, 405);
  server.close();
  delete process.env.CADDX_MOCK;
});
