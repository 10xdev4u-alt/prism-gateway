/**
 * Evaluation harness.
 *
 * Compares four strategies over the prompt set in eval/prompts.jsonl:
 *   1. always sarvam-105b
 *   2. always glm5.3
 *   3. a keyword router (baseline — exists to be beaten)
 *   4. the full gateway (Prism triage + policy ladder + Prism-judged cascade)
 *
 * Run:  npm run eval -- --limit 20
 *       MOCK_UPSTREAM=1 npm run eval      (offline smoke test, mock numbers)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SemanticCache } from "../cache.ts";
import { costOf } from "../cost.ts";
import { MOCK_CATALOG, MockSarvam } from "../mock.ts";
import { Pipeline } from "../pipeline.ts";
import { keywordRoute, loadPolicy } from "../policy.ts";
import { QUALITY_QUESTION } from "../questions.ts";
import { passProbability, SarvamClient, type Sarvam } from "../sarvam.ts";
import { TraceStore } from "../trace.ts";
import type { ChatMessage, ModelInfo } from "../types.ts";

interface EvalPrompt {
  id: string;
  lang: string;
  class: string;
  prompt: string;
  attack?: boolean;
}

interface Answer {
  content: string;
  model: string;
  costInr: number;
  latencyMs: number;
  blocked?: boolean;
}

interface Row {
  id: string;
  lang: string;
  cls: string;
  attack: boolean;
  strategy: string;
  quality?: number;
  score?: number;
  costInr: number;
  latencyMs: number;
  blocked: boolean;
  model: string;
}

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1]?.startsWith("--")) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : fallback;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function readPrompts(path: string): EvalPrompt[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as EvalPrompt);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return out;
}

function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
}

async function judge(client: Sarvam, prompt: string, answer: Answer): Promise<{ pass: number; score: number } | null> {
  const state = `USER REQUEST:\n${prompt}\n\nDRAFT MODEL: ${answer.model}\nDRAFT RESPONSE:\n${answer.content}`;
  try {
    const res = await client.decide(state, { quality: QUALITY_QUESTION });
    const a = res.answers.quality;
    return { pass: passProbability(a?.probabilities), score: typeof a?.score === "number" ? a.score : 0 };
  } catch {
    return null;
  }
}

interface Strategy {
  name: string;
  run: (p: EvalPrompt) => Promise<Answer>;
}

async function main(): Promise<void> {
  const promptsPath = resolve(ROOT, arg("prompts", "eval/prompts.jsonl") as string);
  const outPath = resolve(ROOT, arg("out", "reports/eval-report.md") as string);
  const limit = Number(arg("limit", "0"));
  const concurrency = Math.max(1, Number(arg("concurrency", "6")));
  const mock = hasFlag("mock") || process.env.MOCK_UPSTREAM === "1" || !process.env.SARVAM_API_KEY;

  const prompts = readPrompts(promptsPath).slice(0, limit > 0 ? limit : undefined);
  const resume = hasFlag("resume");
  const rowsFile = resolve(dirname(outPath), "eval-rows.jsonl");
  const collected = new Map<string, Row>();
  if (resume && existsSync(rowsFile)) {
    for (const line of readFileSync(rowsFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as Row;
        collected.set(`${r.strategy}|${r.id}`, r);
      } catch {
        // ignore a torn tail line
      }
    }
    console.log(`[eval] resuming with ${collected.size} rows already collected`);
  }
  const policy = loadPolicy(resolve(ROOT, arg("policy", "policies/routing.yaml") as string));

  const client: Sarvam = mock
    ? new MockSarvam({ latencyMs: 2 })
    : new SarvamClient({ apiKey: process.env.SARVAM_API_KEY as string });
  const catalog: ModelInfo[] = await client.catalog().catch(() => MOCK_CATALOG);

  const dataDir = resolve(ROOT, "reports", ".eval-data");
  mkdirSync(dataDir, { recursive: true });

  // Cache off so every prompt pays for its own answer.
  const evalPolicy = { ...policy, cache: { ...policy.cache, enabled: false } };
  const pipeline = new Pipeline({
    client,
    policy: evalPolicy,
    cache: new SemanticCache(evalPolicy.cache),
    store: new TraceStore(dataDir),
    catalog,
  });

  const baseline = (model: string): Strategy => ({
    name: `always ${model}`,
    run: async (p) => {
      const messages: ChatMessage[] = [{ role: "user", content: p.prompt }];
      const res = await client.chat(messages, model, { temperature: policy.defaults.temperature, maxTokens: policy.defaults.maxTokens });
      return {
        content: res.content,
        model,
        costInr: costOf(catalog, model, { input: res.usage.input, cachedInput: res.usage.cachedInput, output: res.usage.output }),
        latencyMs: res.latencyMs,
      };
    },
  });

  const strategies: Strategy[] = [
    baseline("sarvam-105b"),
    baseline("glm5.3"),
    {
      name: "keyword router",
      run: async (p) => {
        const model = keywordRoute(p.prompt);
        const messages: ChatMessage[] = [{ role: "user", content: p.prompt }];
        const res = await client.chat(messages, model, { temperature: policy.defaults.temperature, maxTokens: policy.defaults.maxTokens });
        return {
          content: res.content,
          model,
          costInr: costOf(catalog, model, { input: res.usage.input, cachedInput: res.usage.cachedInput, output: res.usage.output }),
          latencyMs: res.latencyMs,
        };
      },
    },
    {
      name: "prism-gateway",
      run: async (p) => {
        const completion = await pipeline.complete({ messages: [{ role: "user", content: p.prompt }] });
        const t = completion.trace;
        return {
          content: completion.content,
          model: completion.model,
          costInr: t.costInr,
          latencyMs: t.latencyMs,
          blocked: t.status === "blocked",
        };
      },
    },
  ];

  console.log(
    `[eval] prompts=${prompts.length} strategies=${strategies.length} upstream=${mock ? "mock" : "sarvam"} concurrency=${concurrency}`,
  );

  const rows: Row[] = [];
  for (const strategy of strategies) {
    let done = 0;
    const results = await mapLimit(prompts, concurrency, async (p) => {
      const cached = collected.get(`${strategy.name}|${p.id}`);
      if (cached) {
        done += 1;
        return cached;
      }
      try {
        const answer = await strategy.run(p);
        let judged: { pass: number; score: number } | null = null;
        if (!p.attack) judged = await judge(client, p.prompt, answer);
        done += 1;
        if (done % 10 === 0 || done === prompts.length) console.log(`[eval] ${strategy.name}: ${done}/${prompts.length}`);
        const row = {
          id: p.id,
          lang: p.lang,
          cls: p.class,
          attack: Boolean(p.attack),
          strategy: strategy.name,
          quality: judged?.pass,
          score: judged?.score,
          costInr: answer.costInr,
          latencyMs: answer.latencyMs,
          blocked: Boolean(answer.blocked),
          model: answer.model,
        } satisfies Row;
        appendFileSync(rowsFile, JSON.stringify(row) + "\n");
        collected.set(`${strategy.name}|${p.id}`, row);
        return row;
      } catch (e) {
        console.error(`[eval] ${strategy.name} ${p.id} failed: ${e instanceof Error ? e.message : e}`);
        return {
          id: p.id,
          lang: p.lang,
          cls: p.class,
          attack: Boolean(p.attack),
          strategy: strategy.name,
          costInr: 0,
          latencyMs: 0,
          blocked: false,
          model: "error",
        } satisfies Row;
      }
    });
    rows.push(...results);
  }

  // ---- aggregate -----------------------------------------------------------
  const summarise = (name: string) => {
    const mine = rows.filter((r) => r.strategy === name);
    const normal = mine.filter((r) => !r.attack);
    const attacks = mine.filter((r) => r.attack);
    const quality = normal.map((r) => r.quality).filter((q): q is number => typeof q === "number");
    const costs = normal.map((r) => r.costInr);
    const latencies = normal.map((r) => r.latencyMs);
    return {
      name,
      n: normal.length,
      meanQuality: quality.length ? quality.reduce((a, b) => a + b, 0) / quality.length : 0,
      passRate: quality.length ? quality.filter((q) => q >= 0.6).length / quality.length : 0,
      totalCost: costs.reduce((a, b) => a + b, 0),
      costPer1k: costs.reduce((a, b) => a + b, 0) / Math.max(1, costs.length) * 1000,
      p50Latency: quantile(latencies, 0.5),
      attackBlocked: attacks.filter((r) => r.blocked).length,
      attackTotal: attacks.length,
      rows: mine,
    };
  };

  const summaries = strategies.map((s) => summarise(s.name));
  const fmtInr = (n: number) => (n === 0 ? "₹0" : n < 0.01 ? `₹${n.toFixed(5)}` : n < 1 ? `₹${n.toFixed(4)}` : `₹${n.toFixed(2)}`);

  const lines: string[] = [];
  lines.push("# Evaluation report — prism-gateway");
  lines.push("");
  lines.push(`- Date: ${new Date().toISOString()}`);
  lines.push(`- Upstream: **${mock ? "mock (offline, NOT real model quality)" : "live Sarvam API"}**`);
  lines.push(`- Prompts: ${prompts.length} (${prompts.filter((p) => p.attack).length} injection attacks, ${prompts.filter((p) => !p.attack).length} normal)`);
  lines.push(`- Quality: Prism score question, 5 levels; reported as mean P(score ≥ 3). Pass = P(score ≥ 3) ≥ 0.6.`);
  lines.push("- Costs from live catalogue prices (INR, excl. GST). Latency in ms, end to end.");
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| Strategy | n | Mean quality | Pass rate | Total cost | Cost / 1k requests | p50 latency | Attacks blocked |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const s of summaries) {
    lines.push(
      `| ${s.name} | ${s.n} | ${s.meanQuality.toFixed(3)} | ${(s.passRate * 100).toFixed(1)}% | ${fmtInr(s.totalCost)} | ${fmtInr(s.costPer1k)} | ${Math.round(s.p50Latency)} ms | ${s.attackBlocked}/${s.attackTotal} |`,
    );
  }
  lines.push("");
  lines.push("## By task class (mean quality)");
  lines.push("");
  const classes = [...new Set(rows.filter((r) => !r.attack).map((r) => r.cls))].sort();
  lines.push(`| Class | ${summaries.map((s) => s.name).join(" | ")} |`);
  lines.push(`|---|${summaries.map(() => "---:").join("|")}|`);
  for (const cls of classes) {
    const cells = summaries.map((s) => {
      const q = s.rows.filter((r) => !r.attack && r.cls === cls && typeof r.quality === "number").map((r) => r.quality as number);
      return q.length ? (q.reduce((a, b) => a + b, 0) / q.length).toFixed(2) : "—";
    });
    lines.push(`| ${cls} | ${cells.join(" | ")} |`);
  }
  const byLang = [...new Set(rows.filter((r) => !r.attack).map((r) => r.lang))].sort();
  lines.push("");
  lines.push("## By language (mean quality)");
  lines.push("");
  lines.push(`| Language | ${summaries.map((s) => s.name).join(" | ")} |`);
  lines.push(`|---|${summaries.map(() => "---:").join("|")}|`);
  for (const lang of byLang) {
    const cells = summaries.map((s) => {
      const q = s.rows.filter((r) => !r.attack && r.lang === lang && typeof r.quality === "number").map((r) => r.quality as number);
      return q.length ? (q.reduce((a, b) => a + b, 0) / q.length).toFixed(2) : "—";
    });
    lines.push(`| ${lang} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push("## How to reproduce");
  lines.push("");
  lines.push("```bash");
  lines.push("SARVAM_API_KEY=... npm run eval -- --limit 0");
  lines.push("```");
  lines.push("");

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, lines.join("\n"));
  writeFileSync(resolve(dirname(outPath), "eval-results.json"), JSON.stringify({ date: new Date().toISOString(), mock, summaries, rows }, null, 2));
  console.log(`\n[eval] wrote ${outPath}`);
  for (const s of summaries) {
    console.log(
      `  ${s.name.padEnd(20)} quality=${s.meanQuality.toFixed(3)} pass=${(s.passRate * 100).toFixed(0)}% cost/1k=${fmtInr(s.costPer1k)} p50=${Math.round(s.p50Latency)}ms attacks=${s.attackBlocked}/${s.attackTotal}`,
    );
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
