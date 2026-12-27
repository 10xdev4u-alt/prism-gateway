import assert from "node:assert/strict";
import { test } from "node:test";
import { runCascade } from "../src/cascade.ts";
import { MOCK_CATALOG, MockSarvam } from "../src/mock.ts";
import { loadPolicy } from "../src/policy.ts";
import { POLICY_PATH } from "./helpers.ts";

test("cascade skips a model whose call fails and continues down the ladder", async () => {
  const policy = loadPolicy(POLICY_PATH);
  const mock = new MockSarvam({ latencyMs: 0 });
  const original = mock.chat.bind(mock);
  mock.chat = async (messages, model, opts) => {
    if (model === "glm5.3-flash") throw new Error("model not enabled for this organisation");
    return original(messages, model, opts);
  };

  const res = await runCascade({
    client: mock,
    messages: [{ role: "user", content: "Explain the water cycle." }],
    models: ["glm5.3-flash", "deepseekv4.1-flash-1214"],
    policy,
    catalog: MOCK_CATALOG,
    qualityFloor: 0.6,
    costCeiling: 1,
    requestText: "Explain the water cycle.",
  });

  assert.equal(res.attempts.length, 2);
  assert.match(res.attempts[0]?.error ?? "", /not enabled/);
  assert.equal(res.attempts[0]?.accepted, false);
  assert.equal(res.model, "deepseekv4.1-flash-1214");
  assert.equal(res.attempts[1]?.accepted, true);
});

test("cascade rethrows when every rung fails", async () => {
  const policy = loadPolicy(POLICY_PATH);
  const mock = new MockSarvam({ latencyMs: 0 });
  mock.chat = async () => {
    throw new Error("provider down");
  };
  await assert.rejects(
    () =>
      runCascade({
        client: mock,
        messages: [{ role: "user", content: "hi" }],
        models: ["glm5.3-flash", "deepseekv4.1-flash-1214"],
        policy,
        catalog: MOCK_CATALOG,
        qualityFloor: 0.6,
        costCeiling: 1,
        requestText: "hi",
      }),
    /provider down/,
  );
});
