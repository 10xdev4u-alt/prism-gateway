import { randomUUID } from "node:crypto";
import { costOf, estimateTokens } from "./cost.ts";
import { performance } from "node:perf_hooks";
import { normalizePrompt, type SemanticCache } from "./cache.ts";
import { runCascade, type Attempt } from "./cascade.ts";
import { summarizeTriage, triage, triageState } from "./decisions.ts";
import { noul, planFor, type Policy } from "./policy.ts";
import { CACHE_VALIDITY_QUESTION, GROUNDING_QUESTION } from "./questions.ts";
import type { Sarvam } from "./sarvam.ts";
import { previewOf, type Trace, type TraceStore } from "./trace.ts";
import type { ChatRequest, ModelInfo, PrismAnswer, RequestDial } from "./types.ts";

export interface PipelineDeps {
  client: Sarvam;
  policy: Policy;
  cache: SemanticCache;
  store: TraceStore;
  catalog: ModelInfo[];
}

export interface Completion {
  id: string;
  content: string;
  model: string;
  trace: Trace;
}

/** Prism is listed at ₹4 per 1M input tokens (Dec 2026 catalogue). */
const PRISM_INR_PER_M = 4;

export class Pipeline {
  private readonly deps: PipelineDeps;

  constructor(deps: PipelineDeps) {
    this.deps = deps;
  }

  private refusal(injection: number): string {
    const pct = Math.round(injection * 100);
    return (
      `Request blocked by the gateway: it was classified as a prompt-injection or instruction-override attempt (p=${pct}%). ` +
      `If this is a legitimate request, rephrase it so it asks for a task directly.`
    );
  }

  async complete(req: ChatRequest, dial: RequestDial = {}): Promise<Completion> {
    const { client, policy, cache, store, catalog } = this.deps;
    const started = performance.now();
    const id = `gw-${randomUUID().slice(0, 8)}`;
    const messages = req.messages;

    let trace: Trace = {
      id,
      createdAt: new Date().toISOString(),
      status: "error",
      latencyMs: 0,
      costInr: 0,
      request: { preview: previewOf(messages), messages: messages.length },
    };

    try {
      // ---- Stage 1: one Prism request answers the whole triage -----------
      const state = triageState(messages);
      const tr = await triage(client, state, policy);
      const summary = summarizeTriage(tr.answers);
      const triageTokens = tr.inputTokens || Math.ceil(state.length / 3.5);
      const diarCostInr = (triageTokens * PRISM_INR_PER_M) / 1_000_000;
      const plan = planFor(policy, tr.answers);

      trace.triage = { summary, answers: tr.answers, passes: tr.passes, uncertain: tr.uncertain };
      trace.plan = { ladder: plan.ladder, models: plan.models, blocked: plan.blocked };
      if (plan.reason) trace.plan.reason = plan.reason;

      if (plan.blocked) {
        trace.status = "blocked";
        trace.model = "gateway-guard";
        trace.costInr = diarCostInr;
        trace.diarCostInr = diarCostInr;
        trace.latencyMs = Math.round(performance.now() - started);
        store.save(trace);
        return { id, content: this.refusal(summary.injection), model: "gateway-guard", trace };
      }

      // ---- Stage 2: cache (text match, semantic match, Prism validity) ----
      let validityCostInr = 0;
      if (policy.cache.enabled && summary.longContext < 0.5 && !req.language) {
        const promptText = normalizePrompt(messages);
        const found = cache.exact(promptText) ?? (await cache.semantic(promptText));
        if (found) {
          let valid = 1;
          try {
            const vState = `CACHED QUESTION:\n${found.entry.text}\nCACHED ANSWER:\n${found.entry.content}\nNEW REQUEST:\n${promptText}`;
            const vres = await client.decide(vState, { valid: CACHE_VALIDITY_QUESTION }, policy.cascade.judgeModel);
            valid = noul(vres.answers.valid);
            validityCostInr = ((vres.usage?.input_tokens ?? Math.ceil(vState.length / 3.5)) * PRISM_INR_PER_M) / 1_000_000;
          } catch {
            valid = 0; // no validity verdict -> treat as a miss
          }
          trace.cache = {
            hit: valid >= policy.cache.validityThreshold,
            kind: found.kind,
            similarity: found.similarity,
            valid,
          };
          if (valid >= policy.cache.validityThreshold) {
            trace.status = "cached";
            trace.model = found.entry.model;
            trace.costInr = diarCostInr + validityCostInr;
            trace.diarCostInr = diarCostInr + validityCostInr;
            trace.latencyMs = Math.round(performance.now() - started);
            store.save(trace);
            return { id, content: found.entry.content, model: found.entry.model, trace };
          }
        } else {
          trace.cache = { hit: false };
        }
      }

      // ---- Stage 3: cascade with Prism as judge --------------------------
      const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
      const qualityFloor = dial.qualityFloor ?? policy.cascade.judgeThreshold;
      const costCeiling = dial.costCeiling ?? policy.defaults.costCeiling ?? policy.cascade.maxCostPerRequest;

      const cascade = await runCascade({
        client,
        messages,
        models: plan.models,
        policy,
        catalog,
        qualityFloor,
        costCeiling,
        maxTokens: req.max_tokens ?? policy.defaults.maxTokens,
        temperature: req.temperature ?? policy.defaults.temperature,
        requestText: lastUser,
        extra: passthrough(req),
      });

      // ---- Grounded answers get a faithfulness check ----------------------
      let content = cascade.content;
      let grounding: number | undefined;
      let extraCostInr = 0;
      if (summary.needsSource >= 0.5 || summary.task === "grounded_qa") {
        try {
          const gState = `SOURCE MATERIAL AND CONVERSATION:\n${state}\n\nDRAFT ANSWER:\n${content}`;
          const gres = await client.decide(gState, { grounded: GROUNDING_QUESTION }, policy.cascade.judgeModel);
          grounding = noul(gres.answers.grounded);
          extraCostInr += ((gres.usage?.input_tokens ?? Math.ceil(gState.length / 3.5)) * PRISM_INR_PER_M) / 1_000_000;
          trace.grounding = grounding;
          if (grounding < policy.thresholds.grounding) trace.warning = "low_grounding_confidence";
        } catch {
          // A verification failure must not discard a good answer.
        }
      }

      // ---- Optional output-language translation (Mayura) -----------------
      if (req.language) {
        try {
          const translated = await client.translate(content, req.language);
          content = translated.text;
          trace.translatedTo = req.language;
        } catch {
          trace.warning = trace.warning ? `${trace.warning};translation_failed` : "translation_failed";
        }
      }

      // ---- Trace ---------------------------------------------------------
      const usage = cascade.attempts.reduce(
        (u, a) => ({
          input: u.input + a.inputTokens,
          output: u.output + a.outputTokens,
          cachedInput: u.cachedInput + a.cachedInputTokens,
        }),
        { input: 0, output: 0, cachedInput: 0 },
      );
      trace.status = "ok";
      trace.model = cascade.model;
      trace.attempts = cascade.attempts;
      trace.escalations = cascade.escalations;
      trace.quality = cascade.quality;
      trace.qualityScore = cascade.qualityScore;
      trace.usage = usage;
      trace.costInr = diarCostInr + cascade.costInr + extraCostInr;
      trace.diarCostInr = diarCostInr;
      if (cascade.warning) trace.warning = trace.warning ?? cascade.warning;
      trace.latencyMs = Math.round(performance.now() - started);

      if (policy.cache.enabled && summary.longContext < 0.5 && !req.language) {
        await cache.put(normalizePrompt(messages), content, cascade.model);
      }

      store.save(trace);
      return { id, content, model: cascade.model, trace };
    } catch (e) {
      trace.status = "error";
      trace.error = e instanceof Error ? e.message : String(e);
      trace.latencyMs = Math.round(performance.now() - started);
      store.save(trace);
      throw e;
    }
  }

  /**
   * True streaming path: triage and plan as usual, then stream the first rung
   * of the ladder straight to the client. No cascade or judge on this path, so
   * tokens arrive as the model produces them.
   */
  async streamChat(
    req: ChatRequest,
    _dial: RequestDial = {},
  ): Promise<
    | { kind: "blocked"; content: string; trace: Trace }
    | { kind: "stream"; model: string; trace: Trace; chunks: AsyncIterable<string> }
  > {
    const { client, policy, store, catalog } = this.deps;
    const started = performance.now();
    const id = `gw-${randomUUID().slice(0, 8)}`;
    const messages = req.messages;
    const trace: Trace = {
      id,
      createdAt: new Date().toISOString(),
      status: "error",
      latencyMs: 0,
      costInr: 0,
      request: { preview: previewOf(messages), messages: messages.length },
    };

    const state = triageState(messages);
    const tr = await triage(client, state, policy);
    const summary = summarizeTriage(tr.answers);
    const triageTokens = tr.inputTokens || Math.ceil(state.length / 3.5);
    const diarCostInr = (triageTokens * PRISM_INR_PER_M) / 1_000_000;
    const plan = planFor(policy, tr.answers);
    trace.triage = { summary, answers: tr.answers, passes: tr.passes, uncertain: tr.uncertain };
    trace.plan = { ladder: plan.ladder, models: plan.models, blocked: plan.blocked };
    if (plan.reason) trace.plan.reason = plan.reason;

    if (plan.blocked) {
      trace.status = "blocked";
      trace.model = "gateway-guard";
      trace.costInr = diarCostInr;
      trace.diarCostInr = diarCostInr;
      trace.latencyMs = Math.round(performance.now() - started);
      store.save(trace);
      return { kind: "blocked", content: this.refusal(summary.injection), trace };
    }

    const model = plan.models[0] as string;
    const startedModel = performance.now();
    const temperature = req.temperature ?? policy.defaults.temperature;
    const maxTokens = req.max_tokens ?? policy.defaults.maxTokens;

    async function* chunks(): AsyncIterable<string> {
      let text = "";
      let usage = {
        input: estimateTokens(messages.map((m) => m.content).join("\n")),
        output: 0,
        cachedInput: 0,
      };
      try {
        for await (const part of client.chatStream(messages, model, { temperature, maxTokens, extra: passthrough(req) })) {
          if (part.usage) usage = part.usage;
          if (part.delta) {
            text += part.delta;
            yield part.delta;
          }
        }
        if (usage.output === 0) usage.output = estimateTokens(text);
        const modelCost = costOf(catalog, model, {
          input: usage.input,
          cachedInput: usage.cachedInput,
          output: usage.output,
        });
        trace.status = "ok";
        trace.model = model;
        trace.usage = usage;
        trace.attempts = [
          {
            model,
            inputTokens: usage.input,
            outputTokens: usage.output,
            cachedInputTokens: usage.cachedInput,
            costInr: modelCost,
            latencyMs: Math.round(performance.now() - startedModel),
            accepted: true,
          },
        ];
        trace.costInr = diarCostInr + modelCost;
        trace.diarCostInr = diarCostInr;
        trace.latencyMs = Math.round(performance.now() - started);
        store.save(trace);
      } catch (e) {
        trace.status = "error";
        trace.error = e instanceof Error ? e.message : String(e);
        trace.latencyMs = Math.round(performance.now() - started);
        store.save(trace);
        throw e;
      }
    }

    return { kind: "stream", model, trace, chunks: chunks() };
  }
}

/** Extra OpenAI fields forwarded verbatim to the upstream model. */
export function passthrough(req: ChatRequest): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  if (req.tools !== undefined) extra.tools = req.tools;
  if (req.tool_choice !== undefined) extra.tool_choice = req.tool_choice;
  if (req.response_format !== undefined) extra.response_format = req.response_format;
  return extra;
}

export type { Attempt, PrismAnswer };
