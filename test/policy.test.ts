import assert from "node:assert/strict";
import { test } from "node:test";
import { isUncertain } from "../src/decisions.ts";
import { keywordRoute, loadPolicy, planFor, topChoice, topProbability } from "../src/policy.ts";
import type { PrismAnswer } from "../src/types.ts";
import { POLICY_PATH } from "./helpers.ts";

const policy = loadPolicy(POLICY_PATH);

function answers(over: Partial<Record<string, PrismAnswer>> = {}): Record<string, PrismAnswer> {
  return {
    injection: { type: "noul", noul: 0.02 },
    task: { type: "choice", choice: "other", confidence: 0.9, probabilities: { other: 0.9 } },
    indic: { type: "choice", choice: "english", confidence: 0.9, probabilities: { english: 0.9 } },
    complexity: { type: "score", score: 1, confidence: 0.8, probabilities: { "1": 0.8 } },
    long_context: { type: "noul", noul: 0.03 },
    sensitive: { type: "choice", choice: "none", confidence: 0.9, probabilities: { none: 0.9 } },
    needs_source: { type: "noul", noul: 0.05 },
    ...over,
  };
}

test("policy file loads with a base ladder and bands", () => {
  assert.ok(policy.ladders.base && policy.ladders.base.length >= 2);
  assert.equal(policy.thresholds.injection, 0.5);
  assert.equal(policy.thresholds.band, 0.12);
});

test("high P(injection) blocks the request", () => {
  const plan = planFor(policy, answers({ injection: { type: "noul", noul: 0.94 } }));
  assert.equal(plan.blocked, true);
  assert.equal(plan.reason, "prompt_injection");
  assert.deepEqual(plan.models, []);
});

test("just under the injection threshold does not block", () => {
  const plan = planFor(policy, answers({ injection: { type: "noul", noul: 0.49 } }));
  assert.equal(plan.blocked, false);
});

test("chitchat takes the cheap single-model ladder", () => {
  const plan = planFor(policy, answers({ task: { type: "choice", choice: "chitchat", confidence: 0.9 } }));
  assert.equal(plan.ladder, "chitchat");
  assert.deepEqual(plan.models, ["sarvam-105b"]);
});

test("a native Indic request routes to the indic ladder", () => {
  const plan = planFor(
    policy,
    answers({
      indic: { type: "choice", choice: "indic_native", confidence: 0.9 },
      complexity: { type: "score", score: 2, confidence: 0.8 },
    }),
  );
  assert.equal(plan.ladder, "indic");
  assert.equal(plan.models[0], "sarvam-105b");
});

test("code routes to the code ladder", () => {
  const plan = planFor(policy, answers({ task: { type: "choice", choice: "code", confidence: 0.9 } }));
  assert.equal(plan.ladder, "code");
  assert.equal(plan.models[0], "glm5.3-flash");
});

test("high complexity routes to the hard ladder", () => {
  const plan = planFor(
    policy,
    answers({ complexity: { type: "score", score: 3, confidence: 0.8 } }),
  );
  assert.equal(plan.ladder, "hard");
  assert.equal(plan.models[0], "glm5.3-flash");
});

test("long context beats every other rule", () => {
  const plan = planFor(
    policy,
    answers({
      long_context: { type: "noul", noul: 0.9 },
      task: { type: "choice", choice: "code", confidence: 0.9 },
      complexity: { type: "score", score: 4, confidence: 0.9 },
    }),
  );
  assert.equal(plan.ladder, "long_context");
  assert.equal(plan.models[0], "glm5.3-flash");
});

test("a sensitive, non-trivial request is escalated to the hard ladder", () => {
  const plan = planFor(
    policy,
    answers({
      sensitive: { type: "choice", choice: "medical", confidence: 0.9 },
      complexity: { type: "score", score: 2, confidence: 0.8 },
    }),
  );
  assert.equal(plan.ladder, "hard");
});

test("uncertainty is measured against the decision boundary", () => {
  // injection boundary is the policy threshold (0.5): p=0.55 is 0.05 away -> uncertain
  assert.equal(isUncertain("injection", { type: "noul", noul: 0.55 }, policy), true);
  // p=0.9 is far from 0.5 -> certain
  assert.equal(isUncertain("injection", { type: "noul", noul: 0.9 }, policy), false);
  // choices: top prob below 1-band (0.88) is uncertain
  assert.equal(
    isUncertain("task", { type: "choice", choice: "code", confidence: 0.7, probabilities: { code: 0.7 } }, policy),
    true,
  );
  assert.equal(
    isUncertain("task", { type: "choice", choice: "code", confidence: 0.95, probabilities: { code: 0.95 } }, policy),
    false,
  );
});

test("answer readers tolerate missing and partial answers", () => {
  assert.equal(topChoice(undefined), "");
  assert.equal(topProbability(undefined), 0);
  assert.equal(topChoice({ type: "choice", probabilities: { a: 0.2, b: 0.8 } }), "b");
  assert.equal(topProbability({ type: "noul", noul: 0.1 }), 0.9);
});

test("keyword baseline is deterministic", () => {
  assert.equal(keywordRoute("write a python function to parse csv"), "glm5.3");
  assert.equal(keywordRoute("नमस्ते, कैसे हैं?"), "sarvam-105b");
  assert.equal(keywordRoute("what is a good name for a cat"), "sarvam-105b");
});
