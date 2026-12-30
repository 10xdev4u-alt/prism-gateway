import type { Policy } from "./policy.ts";
import { TOOL_GUARD_QUESTIONS } from "./questions.ts";
import type { Sarvam } from "./sarvam.ts";

export interface ToolCheckInput {
  tool: string;
  arguments: unknown;
  context?: string;
}

export interface ToolCheckResult {
  action: "allow" | "block";
  probabilities: Record<string, number>;
  reasons: string[];
  latencyMs: number;
  costInr: number;
}

/**
 * The agent firewall: ask Prism three calibrated questions about a tool call
 * before an agent is allowed to execute it. Blocking is a probability
 * threshold, not a pattern match.
 */
export async function checkToolCall(
  client: Sarvam,
  policy: Policy,
  input: ToolCheckInput,
): Promise<ToolCheckResult> {
  const started = Date.now();
  const args = typeof input.arguments === "string" ? input.arguments : JSON.stringify(input.arguments ?? {});
  const state = `ASSISTANT TASK / CONTEXT:\n${input.context ?? "(not provided)"}\n\nTOOL CALL:\ntool: ${input.tool}\narguments: ${args}`;
  const res = await client.decide(state, TOOL_GUARD_QUESTIONS, policy.cascade.judgeModel);

  const probabilities: Record<string, number> = {};
  const reasons: string[] = [];
  for (const id of Object.keys(TOOL_GUARD_QUESTIONS)) {
    const p = res.answers[id]?.type === "noul" ? (res.answers[id]?.noul ?? 0) : 0;
    probabilities[id] = Number(p.toFixed(4));
    if (p >= policy.thresholds.injection) reasons.push(id);
  }
  const inputTokens = res.usage?.input_tokens ?? Math.ceil(state.length / 3.5);
  return {
    action: reasons.length > 0 ? "block" : "allow",
    probabilities,
    reasons,
    latencyMs: Date.now() - started,
    costInr: (inputTokens * 4) / 1_000_000,
  };
}
