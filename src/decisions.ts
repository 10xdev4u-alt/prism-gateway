import { noul, topChoice, topProbability, topScore, type Policy } from "./policy.ts";
import { TRIAGE_QUESTIONS } from "./questions.ts";
import type { Sarvam } from "./sarvam.ts";
import type { ChatMessage, PrismAnswer, TriageSummary } from "./types.ts";

export interface TriageResult {
  answers: Record<string, PrismAnswer>;
  passes: number;
  uncertain: string[];
  inputTokens: number;
}

/** Questions we are willing to pay a second Prism pass for when uncertain. */
const REASK_IDS = new Set(["injection", "task", "long_context", "complexity"]);

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** Renders the conversation as the `state` Prism reasons over. */
export function triageState(messages: ChatMessage[]): string {
  const history = messages
    .filter((m) => m.role !== "tool")
    .slice(-8)
    .map((m) => `${m.role}: ${clip(m.content, 2000)}`)
    .join("\n");
  const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  return `CONVERSATION (most recent last):\n${clip(history, 12_000)}\n\nUSER REQUEST:\n${clip(lastUser, 6000)}`;
}

export function isUncertain(id: string, answer: PrismAnswer | undefined, policy: Policy): boolean {
  if (!answer) return true;
  const band = policy.thresholds.band;
  if (answer.type === "noul") {
    const p = answer.noul ?? 0;
    const threshold = id === "injection" ? policy.thresholds.injection : 0.5;
    return Math.abs(p - threshold) < band;
  }
  return topProbability(answer) < 1 - band;
}

export function mergeAnswers(a: PrismAnswer, b: PrismAnswer): PrismAnswer {
  if (a.type === "noul" || b.type === "noul") {
    const pa = a.noul ?? 0;
    const pb = b.noul ?? 0;
    return { type: "noul", noul: (pa + pb) / 2 };
  }
  const keys = new Set([...Object.keys(a.probabilities ?? {}), ...Object.keys(b.probabilities ?? {})]);
  const probabilities: Record<string, number> = {};
  for (const k of keys) {
    probabilities[k] = ((a.probabilities?.[k] ?? 0) + (b.probabilities?.[k] ?? 0)) / 2;
  }
  const total = Object.values(probabilities).reduce((x, y) => x + y, 0) || 1;
  for (const k of keys) probabilities[k] = (probabilities[k] ?? 0) / total;

  if (a.type === "score") {
    let score = 0;
    let best = -1;
    for (const [k, v] of Object.entries(probabilities)) {
      if (v > best) {
        best = v;
        score = Number(k);
      }
    }
    return { type: "score", score, confidence: best, probabilities };
  }
  let choice = "";
  let best = -1;
  for (const [k, v] of Object.entries(probabilities)) {
    if (v > best) {
      best = v;
      choice = k;
    }
  }
  return { type: "choice", choice, confidence: best, probabilities };
}

/**
 * Stage 1: one Prism request answers all triage questions. If any decision
 * falls inside the confidence band, ask once more with a clarifying note and
 * merge the two probability vectors.
 */
export async function triage(
  client: Sarvam,
  state: string,
  policy: Policy,
  questions = TRIAGE_QUESTIONS,
): Promise<TriageResult> {
  const first = await client.decide(state, questions);
  let answers = { ...first.answers };
  let inputTokens = first.usage?.input_tokens ?? 0;
  let passes = 1;

  const uncertain = Object.keys(questions).filter((id) => isUncertain(id, answers[id], policy));
  const toReask = uncertain.filter((id) => REASK_IDS.has(id));

  if (toReask.length > 0 && policy.defaults.reask > 0) {
    try {
      const followUp = `${state}\n\nNOTE: A first evaluation of ${toReask.join(", ")} was inconclusive. Weigh the criteria carefully before answering.`;
      const second = await client.decide(followUp, questions);
      inputTokens += second.usage?.input_tokens ?? 0;
      passes = 2;
      for (const id of Object.keys(questions)) {
        const a = answers[id];
        const b = second.answers[id];
        if (a && b) answers = { ...answers, [id]: mergeAnswers(a, b) };
      }
    } catch {
      // A failed re-ask must not fail the request; keep the first answers.
    }
  }

  const finalUncertain = Object.keys(questions).filter((id) => isUncertain(id, answers[id], policy));
  return { answers, passes, uncertain: finalUncertain, inputTokens };
}

export function summarizeTriage(answers: Record<string, PrismAnswer>): TriageSummary {
  return {
    injection: noul(answers.injection),
    task: topChoice(answers.task, "other"),
    taskConfidence: topProbability(answers.task),
    indic: topChoice(answers.indic, "english"),
    complexity: topScore(answers.complexity, 0),
    longContext: noul(answers.long_context),
    sensitive: topChoice(answers.sensitive, "none"),
    needsSource: noul(answers.needs_source),
  };
}
