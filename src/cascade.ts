import { costOf } from "./cost.ts";
import type { Policy } from "./policy.ts";
import { QUALITY_QUESTION } from "./questions.ts";
import { passProbability, type Sarvam } from "./sarvam.ts";
import type { ChatMessage, ModelInfo } from "./types.ts";

export interface Attempt {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costInr: number;
  latencyMs: number;
  /** P(quality score >= 3) from the Prism judge. */
  quality?: number;
  /** Expected quality level 0..4. */
  qualityScore?: number;
  accepted: boolean;
  /** Set when the model call itself failed (e.g. model not enabled for the org). */
  error?: string;
}

export interface CascadeResult {
  content: string;
  model: string;
  attempts: Attempt[];
  costInr: number;
  judgeCostInr: number;
  quality?: number;
  qualityScore?: number;
  escalations: number;
  warning?: string;
}

export interface CascadeInput {
  client: Sarvam;
  messages: ChatMessage[];
  models: string[];
  policy: Policy;
  catalog: ModelInfo[];
  /** P(score >= 3) the first accepted draft must clear. */
  qualityFloor: number;
  /** Hard limit on model + judge spend for this request, in INR. */
  costCeiling: number;
  maxTokens?: number;
  temperature?: number;
  requestText: string;
  /** Forwarded to the model call (tools, response_format, ...). */
  extra?: Record<string, unknown>;
}

export interface JudgeResult {
  pass: number;
  score: number;
  costInr: number;
}

/** Ask Prism how good a draft is. State = request + model + draft. */
export async function judgeAnswer(
  client: Sarvam,
  requestText: string,
  draft: string,
  draftModel: string,
  policy: Policy,
): Promise<JudgeResult> {
  const state = `USER REQUEST:\n${requestText}\n\nDRAFT MODEL: ${draftModel}\nDRAFT RESPONSE:\n${draft}`;
  const res = await client.decide(state, { quality: QUALITY_QUESTION }, policy.cascade.judgeModel);
  const a = res.answers.quality;
  const tokens = res.usage?.input_tokens ?? Math.ceil(state.length / 3.5);
  const pricePerM = policy.cascade.judgeModel === "clef" ? 20 : 4;
  return {
    pass: passProbability(a?.probabilities),
    score: typeof a?.score === "number" ? a.score : 0,
    costInr: (tokens * pricePerM) / 1_000_000,
  };
}

/**
 * Cascading generation: start on the cheapest rung of the ladder, judge the
 * draft with Prism, escalate one rung while the quality floor is not met and
 * the cost ceiling allows it.
 */
export async function runCascade(input: CascadeInput): Promise<CascadeResult> {
  const { client, messages, models, policy, catalog } = input;
  const attempts: Attempt[] = [];
  let spent = 0;
  let judgeCostInr = 0;
  let content = "";
  let model = models[0] ?? "";
  let quality: number | undefined;
  let qualityScore: number | undefined;
  let warning: string | undefined;

  if (models.length === 0) throw new Error("cascade: empty model ladder");

  const maxAttempts = Math.max(1, Math.min(models.length, 1 + Math.max(0, policy.cascade.maxEscalations)));

  for (let i = 0; i < maxAttempts; i++) {
    model = models[i] as string;
    let res;
    try {
      res = await client.chat(messages, model, {
        temperature: input.temperature,
        maxTokens: input.maxTokens,
        ...(input.extra && Object.keys(input.extra).length > 0 ? { extra: input.extra } : {}),
      });
    } catch (e) {
      attempts.push({
        model,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costInr: 0,
        latencyMs: 0,
        accepted: false,
        error: e instanceof Error ? e.message : String(e),
      });
      if (i === maxAttempts - 1) throw e;
      continue;
    }
    const modelCost = costOf(catalog, model, {
      input: res.usage.input,
      cachedInput: res.usage.cachedInput,
      output: res.usage.output,
    });
    spent += modelCost;
    const attempt: Attempt = {
      model,
      inputTokens: res.usage.input,
      outputTokens: res.usage.output,
      cachedInputTokens: res.usage.cachedInput,
      costInr: modelCost,
      latencyMs: res.latencyMs,
      accepted: false,
    };
    attempts.push(attempt);
    content = res.content;

    let pass = 1;
    if (policy.cascade.enabled) {
      try {
        const judge = await judgeAnswer(client, input.requestText, res.content, model, policy);
        judgeCostInr += judge.costInr;
        spent += judge.costInr;
        attempt.quality = judge.pass;
        attempt.qualityScore = judge.score;
        pass = judge.pass;
        quality = judge.pass;
        qualityScore = judge.score;
      } catch {
        // An unavailable judge must not fail the request; accept the draft.
        pass = 1;
      }
    }

    if (pass >= input.qualityFloor) {
      attempt.accepted = true;
      break;
    }
    if (i === maxAttempts - 1) {
      attempt.accepted = true;
      break;
    }
    if (spent >= input.costCeiling) {
      attempt.accepted = true;
      warning = "cost_ceiling_reached";
      break;
    }
  }

  return {
    content,
    model,
    attempts,
    costInr: attempts.reduce((sum, a) => sum + a.costInr, 0) + judgeCostInr,
    judgeCostInr,
    quality,
    qualityScore,
    escalations: Math.max(0, attempts.length - 1),
    warning,
  };
}
