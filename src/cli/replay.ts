/**
 * What-if replay.
 *
 * Re-scores every logged request's recorded Prism triage against a candidate
 * policy — no API calls, no guessing — and prints what would have changed.
 *
 *   node src/cli/replay.ts --policy policies/candidate.yaml
 *   node src/cli/replay.ts --policy policies/routing.yaml --traces data/traces.jsonl
 *
 * Cost deltas are estimates: a new ladder is priced on the recorded token
 * usage, assuming no escalation beyond the first rung (escalation counts are
 * reported separately).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { costOf, formatInr } from "../cost.ts";
import { MOCK_CATALOG, MockSarvam } from "../mock.ts";
import { loadPolicy, planFor } from "../policy.ts";
import { SarvamClient } from "../sarvam.ts";
import type { ModelInfo } from "../types.ts";
import type { Trace } from "../trace.ts";

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1]?.startsWith("--")) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : fallback;
}

function readTraces(path: string): Trace[] {
  const p = statSync(path).isDirectory() ? join(path, "traces.jsonl") : path;
  if (!existsSync(p)) return [];
  const out: Trace[] = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Trace);
    } catch {
      // skip torn lines
    }
  }
  return out;
}

async function main(): Promise<void> {
  const candidatePath = resolve(arg("policy", "policies/routing.yaml") as string);
  const tracesPath = resolve(arg("traces", "data") as string);
  const limit = Number(arg("limit", "0"));
  const asJson = process.argv.includes("--json");

  const candidate = loadPolicy(candidatePath);
  let traces = readTraces(tracesPath).filter((t) => t.triage?.answers);
  if (limit > 0) traces = traces.slice(-limit);

  if (traces.length === 0) {
    console.error(`replay: no traces with triage answers found at ${tracesPath}`);
    process.exit(1);
  }

  let catalog: ModelInfo[] = MOCK_CATALOG;
  if (process.env.SARVAM_API_KEY && process.env.MOCK_UPSTREAM !== "1") {
    try {
      catalog = await new SarvamClient({ apiKey: process.env.SARVAM_API_KEY }).catalog();
    } catch {
      console.warn("replay: catalogue fetch failed, using the bundled price snapshot");
    }
  }

  const shifts: Record<string, number> = {};
  let changed = 0;
  let blockedBefore = 0;
  let blockedAfter = 0;
  let costBefore = 0;
  let costAfter = 0;
  const perTrace: Array<Record<string, unknown>> = [];

  for (const t of traces) {
    const beforeLadder = t.plan?.ladder ?? "?";
    const plan = planFor(candidate, t.triage?.answers ?? {});
    const beforeBlocked = t.status === "blocked" || Boolean(t.plan?.blocked);
    const afterModel = plan.models[0] ?? "—";
    const usage = t.usage ?? { input: 0, output: 0, cachedInput: 0 };
    const oldAttempt = t.attempts?.[0];
    const input = oldAttempt?.inputTokens ?? usage.input;
    const output = oldAttempt?.outputTokens ?? usage.output;

    const before = t.costInr ?? 0;
    let after = before;
    if (plan.blocked) {
      after = t.diarCostInr ?? 0;
    } else if (plan.ladder !== beforeLadder) {
      after = (t.diarCostInr ?? 0) + costOf(catalog, afterModel, { input, output });
    }
    const key = `${beforeBlocked ? "blocked" : beforeLadder} → ${plan.blocked ? "blocked" : plan.ladder}`;
    shifts[key] = (shifts[key] ?? 0) + 1;
    if (key.includes("→") && beforeLadder !== plan.ladder) changed += 1;
    if (beforeBlocked) blockedBefore += 1;
    if (plan.blocked) blockedAfter += 1;
    costBefore += before;
    costAfter += after;
    perTrace.push({ id: t.id, beforeLadder, afterLadder: plan.blocked ? "blocked" : plan.ladder, beforeCost: before, afterCost: after });
  }

  const summary = {
    traces: traces.length,
    candidatePolicy: candidatePath,
    changedRoutes: changed,
    blockedBefore,
    blockedAfter,
    costBeforeInr: costBefore,
    costAfterInr: costAfter,
    costDeltaPct: costBefore > 0 ? ((costAfter - costBefore) / costBefore) * 100 : 0,
    shifts,
  };

  if (asJson) {
    console.log(JSON.stringify({ summary, perTrace }, null, 2));
    return;
  }

  console.log(`\nWhat-if replay · ${traces.length} logged requests · candidate=${candidatePath}\n`);
  console.log(`  routes changed       ${changed} (${((changed / traces.length) * 100).toFixed(1)}%)`);
  console.log(`  blocked before/after ${blockedBefore} / ${blockedAfter}`);
  console.log(`  estimated cost       ${formatInr(costBefore)} → ${formatInr(costAfter)} (${summary.costDeltaPct >= 0 ? "+" : ""}${summary.costDeltaPct.toFixed(1)}%)`);
  console.log("\n  route shifts:");
  for (const [k, v] of Object.entries(shifts).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${String(v).padStart(4)}  ${k}`);
  }
  console.log("\n  Cost estimates assume the first rung of a new ladder and ignore escalation;");
  console.log("  run the eval harness for quality numbers.\n");
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
