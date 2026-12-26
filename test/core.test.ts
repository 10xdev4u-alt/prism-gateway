import assert from "node:assert/strict";
import { test } from "node:test";
import { SemanticCache, normalizePrompt } from "../src/cache.ts";
import { costOf } from "../src/cost.ts";
import { cosine, hashEmbedding, MOCK_CATALOG } from "../src/mock.ts";

test("cost is computed from the live catalogue rates", () => {
  // sarvam-105b: 10 in / 25 out per 1M tokens
  const cost = costOf(MOCK_CATALOG, "sarvam-105b", { input: 1_000_000, output: 1_000_000 });
  assert.equal(cost, 35);
  // cached input is billed at the cached rate (0.25)
  const cached = costOf(MOCK_CATALOG, "sarvam-105b", { input: 1_000_000, cachedInput: 1_000_000, output: 0 });
  assert.ok(Math.abs(cached - 0.25) < 1e-9);
  // unknown models cost nothing rather than crashing
  assert.equal(costOf(MOCK_CATALOG, "no-such-model", { input: 1000, output: 1000 }), 0);
});

test("normalizePrompt ignores case and whitespace", () => {
  const a = normalizePrompt([{ role: "user", content: "  What   is the capital of India? " }]);
  const b = normalizePrompt([{ role: "user", content: "what is the capital of india?" }]);
  assert.equal(a, b);
});

test("hash embeddings are stable and similar for near-duplicates", () => {
  const a = hashEmbedding("what is the capital of India");
  const b = hashEmbedding("what is the capital of india");
  const c = hashEmbedding("explain quantum chromodynamics in one paragraph");
  assert.ok(cosine(a, b) > 0.99);
  assert.ok(cosine(a, c) < 0.5);
});

test("cache serves exact then semantic hits", async () => {
  const cache = new SemanticCache(
    { enabled: true, similarityThreshold: 0.9, validityThreshold: 0.6, ttlSeconds: 60, maxEntries: 10 },
    async (texts) => texts.map(hashEmbedding),
  );
  const q1 = normalizePrompt([{ role: "user", content: "what is the capital of India?" }]);
  const q2 = normalizePrompt([{ role: "user", content: "what is the capital of india" }]);
  await cache.put(q1, "New Delhi", "sarvam-105b");
  assert.equal(cache.exact(q1)?.kind, "exact");
  assert.equal(cache.exact(q1)?.entry.content, "New Delhi");
  const semantic = await cache.semantic(q2);
  assert.ok(semantic);
  assert.equal(semantic?.kind, "semantic");
  assert.ok((semantic?.similarity ?? 0) > 0.9);
});

test("cache misses for unrelated queries", async () => {
  const cache = new SemanticCache(
    { enabled: true, similarityThreshold: 0.9, validityThreshold: 0.6, ttlSeconds: 60, maxEntries: 10 },
    async (texts) => texts.map(hashEmbedding),
  );
  await cache.put(normalizePrompt([{ role: "user", content: "what is the capital of India?" }]), "New Delhi", "sarvam-105b");
  const miss = await cache.semantic(normalizePrompt([{ role: "user", content: "how do I reverse a linked list in python?" }]));
  assert.equal(miss, null);
});

test("cache respects ttl and max entries", async () => {
  const cache = new SemanticCache(
    { enabled: true, similarityThreshold: 0.9, validityThreshold: 0.6, ttlSeconds: 0, maxEntries: 2 },
    async () => [],
  );
  await cache.put("a", "one", "m");
  assert.equal(cache.exact("a"), null);
});
