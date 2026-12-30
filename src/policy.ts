import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { PrismAnswer } from "./types.ts";

export interface CascadePolicy {
  enabled: boolean;
  /** P(quality score >= 3) needed to accept a draft. */
  judgeThreshold: number;
  /** Maximum number of escalations above the first model. */
  maxEscalations: number;
  /** Hard per-request cost cap in INR. */
  maxCostPerRequest: number;
  /** Prism model used to judge drafts. */
  judgeModel: string;
}

export interface CachePolicy {
  enabled: boolean;
  /** Minimum cosine similarity for a semantic hit. */
  similarityThreshold: number;
  /** P(valid) needed before a cached answer is served. */
  validityThreshold: number;
  ttlSeconds: number;
  maxEntries: number;
}

export interface Policy {
  version: number;
  thresholds: {
    /** P(injection) at or above this blocks the request. */
    injection: number;
    /** P(grounding) below this flags a grounded answer as unverified. */
    grounding: number;
    /** Distance from a threshold treated as "uncertain" and re-asked. */
    band: number;
  };
  ladders: Record<string, string[]>;
  cascade: CascadePolicy;
  cache: CachePolicy;
  defaults: {
    maxTokens: number;
    temperature: number;
    qualityFloor: number;
    costCeiling: number;
    reask: number;
  };
}

const REQUIRED_LADDERS = ["base"];

export function loadPolicy(path: string): Policy {
  const raw = readFileSync(path, "utf8");
  return validatePolicy(parseYaml(raw) as unknown);
}

export function validatePolicy(input: unknown): Policy {
  if (input === null || typeof input !== "object") throw new Error("policy: expected a mapping");
  const p = input as Record<string, unknown>;
  const thresholds = (p.thresholds ?? {}) as Record<string, unknown>;
  const ladders = (p.ladders ?? {}) as Record<string, unknown>;
  const cascade = (p.cascade ?? {}) as Record<string, unknown>;
  const cache = (p.cache ?? {}) as Record<string, unknown>;
  const defaults = (p.defaults ?? {}) as Record<string, unknown>;

  const num = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? v : fallback;

  const out: Policy = {
    version: num(p.version, 1),
    thresholds: {
      injection: num(thresholds.injection, 0.5),
      grounding: num(thresholds.grounding, 0.5),
      band: num(thresholds.band, 0.12),
    },
    ladders: {},
    cascade: {
      enabled: cascade.enabled !== false,
      judgeThreshold: num(cascade.judgeThreshold, 0.6),
      maxEscalations: num(cascade.maxEscalations, 2),
      maxCostPerRequest: num(cascade.maxCostPerRequest, 1.5),
      judgeModel: typeof cascade.judgeModel === "string" ? cascade.judgeModel : "sarvam-prism",
    },
    cache: {
      enabled: cache.enabled !== false,
      similarityThreshold: num(cache.similarityThreshold, 0.93),
      validityThreshold: num(cache.validityThreshold, 0.6),
      ttlSeconds: num(cache.ttlSeconds, 3600),
      maxEntries: num(cache.maxEntries, 500),
    },
    defaults: {
      maxTokens: num(defaults.maxTokens, 1024),
      temperature: num(defaults.temperature, 0.3),
      qualityFloor: num(defaults.qualityFloor, 0.6),
      costCeiling: num(defaults.costCeiling, 1.5),
      reask: num(defaults.reask, 1),
    },
  };

  for (const [name, ladder] of Object.entries(ladders)) {
    if (!Array.isArray(ladder) || ladder.some((m) => typeof m !== "string")) {
      throw new Error(`policy: ladder "${name}" must be a list of model ids`);
    }
    out.ladders[name] = ladder as string[];
  }
  for (const name of REQUIRED_LADDERS) {
    if (!out.ladders[name]?.length) throw new Error(`policy: ladder "${name}" is required`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading Prism answers
// ---------------------------------------------------------------------------

/** Probability of the most likely answer. For noul answers this is max(p, 1-p). */
export function topProbability(a: PrismAnswer | undefined): number {
  if (!a) return 0;
  if (a.type === "noul") {
    const p = a.noul ?? 0;
    return Math.max(p, 1 - p);
  }
  if (a.probabilities) {
    return Math.max(0, ...Object.values(a.probabilities));
  }
  return a.confidence ?? 0;
}

export function topChoice(a: PrismAnswer | undefined, fallback = ""): string {
  if (!a) return fallback;
  if (a.choice !== undefined) return a.choice;
  if (a.probabilities) {
    let best = fallback;
    let bestP = -1;
    for (const [k, v] of Object.entries(a.probabilities)) {
      if (v > bestP) {
        best = k;
        bestP = v;
      }
    }
    return best;
  }
  return fallback;
}

export function topScore(a: PrismAnswer | undefined, fallback = 0): number {
  if (!a) return fallback;
  if (typeof a.score === "number") return a.score;
  if (a.probabilities) {
    let best = fallback;
    let bestP = -1;
    for (const [k, v] of Object.entries(a.probabilities)) {
      if (v > bestP) {
        best = Number(k);
        bestP = v;
      }
    }
    return best;
  }
  return fallback;
}

/** P(answer is true), for a noul answer. */
export function noul(a: PrismAnswer | undefined): number {
  return a?.type === "noul" ? (a.noul ?? 0) : 0;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export interface Plan {
  blocked: boolean;
  reason?: string;
  ladder: string;
  models: string[];
}

/**
 * Maps triage answers to a route. Pure and deterministic — this is the function
 * the what-if replay re-runs with a candidate policy.
 */
export function planFor(policy: Policy, answers: Record<string, PrismAnswer>): Plan {
  const injection = noul(answers.injection);
  if (injection >= policy.thresholds.injection) {
    return { blocked: true, reason: "prompt_injection", ladder: "blocked", models: [] };
  }

  const task = topChoice(answers.task, "other");
  const indic = topChoice(answers.indic, "english");
  const sensitive = topChoice(answers.sensitive, "none");
  const complexity = topScore(answers.complexity, 1);
  const longContext = noul(answers.long_context) >= 0.5;

  const has = (name: string): boolean => Boolean(policy.ladders[name]?.length);
  let ladder = "base";

  if (longContext && has("long_context")) ladder = "long_context";
  else if (task === "code" && has("code")) ladder = "code";
  else if (complexity >= 3 && has("hard")) ladder = "hard";
  else if (sensitive !== "none" && complexity >= 2 && has("hard")) ladder = "hard";
  else if (task === "grounded_qa" && has("grounded")) ladder = "grounded";
  else if ((indic === "indic_native" || indic === "code_mixed") && has("indic")) ladder = "indic";
  else if (task === "chitchat" && has("chitchat")) ladder = "chitchat";

  const models = policy.ladders[ladder] ?? policy.ladders.base ?? [];
  return { blocked: false, ladder, models };
}

/**
 * Quick keyword baseline used by the evaluation harness. Deliberately naive:
 * it exists to be beaten.
 */
export function keywordRoute(prompt: string): string {
  const p = prompt.toLowerCase();
  if (/```|\b(function|class|def|sql|regex|python|typescript|javascript|bug|traceback|compile)\b/.test(p)) {
    return "glm5.3";
  }
  if (/\b(prove|derive|theorem|step by step|complex|analyse|analyze|design|architect)\b/.test(p)) {
    return "glm5.3";
  }
  if (/[\u0900-\u097F\u0C00-\u0C7F\u0B80-\u0BFF\u0980-\u09FF]/.test(prompt)) return "sarvam-105b";
  return "sarvam-105b";
}
