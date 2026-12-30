import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { RateLimiter } from "../src/ratelimit.ts";
import { buildTestGateway, close, listen, type TestGateway } from "./helpers.ts";

let gw: TestGateway;
let base: string;

before(async () => {
  gw = buildTestGateway();
  base = await listen(gw.server);
});

after(async () => {
  await close(gw.server);
});

const audioB64 = Buffer.from("RIFF....WAVEfmt mock audio").toString("base64");

test("audio/transcribe turns base64 audio into text", async () => {
  const res = await fetch(`${base}/v1/audio/transcribe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ audio: audioB64 }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { transcript: string; language_code: string | null };
  assert.match(json.transcript, /mock transcript/);
  assert.equal(json.language_code, "en-IN");
});

test("audio/speak returns base64 audio", async () => {
  const res = await fetch(`${base}/v1/audio/speak`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "नमस्ते", language_code: "hi-IN" }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { audio: string; audio_codec: string };
  assert.ok(json.audio.length > 0);
  assert.equal(json.audio_codec, "wav");
});

test("audio/chat runs transcribe → triage → answer → speech", async () => {
  const res = await fetch(`${base}/v1/audio/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ audio: audioB64 }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as {
    transcript: string;
    answer: string;
    audio: string | null;
    gateway: { trace_id: string; model: string };
  };
  assert.match(json.transcript, /mock transcript/);
  assert.match(json.answer, /mock/);
  assert.ok(json.audio && json.audio.length > 0);
  assert.ok(json.gateway.trace_id.startsWith("gw-"));
});

test("audio/chat validates its body", async () => {
  const res = await fetch(`${base}/v1/audio/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 400);
});

test("GET /metrics exposes Prometheus text", async () => {
  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /prism_gateway_requests_total\{status="ok"\}/);
  assert.match(text, /prism_gateway_cost_inr /);
  assert.match(text, /prism_gateway_latency_ms\{quantile="0.5"\}/);
});

test("rate limiter enforces a per-minute window", () => {
  const limiter = new RateLimiter(2);
  assert.equal(limiter.check("a", 1_000).allowed, true);
  assert.equal(limiter.check("a", 2_000).allowed, true);
  const third = limiter.check("a", 3_000);
  assert.equal(third.allowed, false);
  assert.ok((third.retryAfterSeconds ?? 0) > 0);
  assert.equal(limiter.check("b", 3_000).allowed, true);
  assert.equal(limiter.check("a", 62_000).allowed, true);
});

test("RATE_LIMIT enforcement returns 429 with Retry-After", async () => {
  const limited = buildTestGateway({ rateLimitRpm: 2 });
  const limitedBase = await listen(limited.server);
  try {
    const send = () => fetch(`${limitedBase}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello there!" }] }),
    });
    const a = await send();
    const b = await send();
    const c = await send();
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(c.status, 429);
    assert.ok(Number(c.headers.get("retry-after") ?? 0) >= 1);
  } finally {
    await close(limited.server);
  }
});
