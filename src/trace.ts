import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Attempt } from "./cascade.ts";
import type { ChatMessage, PrismAnswer, TriageSummary } from "./types.ts";

export interface Trace {
  id: string;
  createdAt: string;
  status: "ok" | "cached" | "blocked" | "error";
  latencyMs: number;
  model?: string;
  triage?: {
    summary: TriageSummary;
    answers: Record<string, PrismAnswer>;
    passes: number;
    uncertain: string[];
  };
  plan?: { ladder: string; models: string[]; blocked: boolean; reason?: string };
  attempts?: Attempt[];
  escalations?: number;
  cache?: { hit: boolean; kind?: "exact" | "semantic"; similarity?: number; valid?: number };
  quality?: number;
  qualityScore?: number;
  /** P(answer is faithful to the supplied source), when a grounding check ran. */
  grounding?: number;
  /** Target language code when Mayura translated the response. */
  translatedTo?: string;
  usage?: { input: number; output: number; cachedInput: number };
  costInr: number;
  diarCostInr?: number;
  warning?: string;
  /** Last user message and message count, kept for replay and the dashboard. */
  request?: { preview: string; messages: number };
  error?: string;
}

export interface LedgerRow {
  seq: number;
  traceId: string;
  at: string;
  hash: string;
  prev: string;
}

const GENESIS = "0".repeat(64);

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function ledgerHash(prev: string, trace: Trace): string {
  return sha256(prev + "|" + JSON.stringify({ id: trace.id, at: trace.createdAt, cost: trace.costInr, status: trace.status }));
}

export class TraceStore {
  private readonly dir: string;
  private readonly tracesFile: string;
  private readonly ledgerFile: string;
  private traces: Trace[] = [];
  private ledger: LedgerRow[] = [];
  private byId = new Map<string, Trace>();

  constructor(dir: string) {
    this.dir = dir;
    this.tracesFile = join(dir, "traces.jsonl");
    this.ledgerFile = join(dir, "ledger.jsonl");
    mkdirSync(dir, { recursive: true });
    if (existsSync(this.tracesFile)) {
      for (const line of readFileSync(this.tracesFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const t = JSON.parse(line) as Trace;
          this.traces.push(t);
          this.byId.set(t.id, t);
        } catch {
          // ignore a torn tail line
        }
      }
    }
    if (existsSync(this.ledgerFile)) {
      for (const line of readFileSync(this.ledgerFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          this.ledger.push(JSON.parse(line) as LedgerRow);
        } catch {
          // ignore a torn tail line
        }
      }
    }
  }

  get path(): string {
    return this.dir;
  }

  save(trace: Trace): Trace {
    const prev = this.ledger.at(-1)?.hash ?? GENESIS;
    const row: LedgerRow = {
      seq: this.ledger.length,
      traceId: trace.id,
      at: new Date().toISOString(),
      hash: ledgerHash(prev, trace),
      prev,
    };
    this.traces.push(trace);
    this.byId.set(trace.id, trace);
    this.ledger.push(row);
    appendFileSync(this.tracesFile, JSON.stringify(trace) + "\n");
    appendFileSync(this.ledgerFile, JSON.stringify(row) + "\n");
    return trace;
  }

  get(id: string): Trace | undefined {
    return this.byId.get(id);
  }

  recent(limit = 50): Trace[] {
    return this.traces.slice(-limit).reverse();
  }

  all(): Trace[] {
    return this.traces;
  }

  /** Recomputes the whole chain. Reports the first bad row, if any. */
  verifyLedger(): { ok: boolean; rows: number; brokenAt?: number } {
    let prev = GENESIS;
    for (const [i, row] of this.ledger.entries()) {
      const trace = this.byId.get(row.traceId);
      if (row.prev !== prev) return { ok: false, rows: this.ledger.length, brokenAt: i };
      const expected = trace ? ledgerHash(prev, trace) : null;
      if (!expected || expected !== row.hash) return { ok: false, rows: this.ledger.length, brokenAt: i };
      prev = row.hash;
    }
    return { ok: true, rows: this.ledger.length };
  }

  stats(): GatewayStats {
    const traces = this.traces;
    const total = traces.length;
    const ok = traces.filter((t) => t.status === "ok");
    const cached = traces.filter((t) => t.status === "cached");
    const blocked = traces.filter((t) => t.status === "blocked");
    const errors = traces.filter((t) => t.status === "error");
    const costTotal = traces.reduce((s, t) => s + (t.costInr ?? 0), 0);
    const lat = ok.map((t) => t.latencyMs).sort((a, b) => a - b);
    const quantile = (q: number): number => (lat.length ? (lat[Math.min(lat.length - 1, Math.floor(q * lat.length))] ?? 0) : 0);
    const routes: Record<string, number> = {};
    for (const t of traces) {
      if (t.model) routes[t.model] = (routes[t.model] ?? 0) + 1;
    }
    const ladders: Record<string, number> = {};
    for (const t of traces) {
      const l = t.plan?.ladder;
      if (l) ladders[l] = (ladders[l] ?? 0) + 1;
    }
    const attempts = traces.reduce((s, t) => s + (t.attempts?.length ?? 0), 0);
    const withAttempts = traces.filter((t) => (t.attempts?.length ?? 0) > 0).length;
    return {
      total,
      ok: ok.length,
      cached: cached.length,
      blocked: blocked.length,
      errors: errors.length,
      cacheHitRate: total ? cached.length / total : 0,
      blockRate: total ? blocked.length / total : 0,
      costTotalInr: costTotal,
      avgCostInr: total ? costTotal / total : 0,
      avgLatencyMs: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : 0,
      p50LatencyMs: quantile(0.5),
      p95LatencyMs: quantile(0.95),
      escalationRate: withAttempts ? (attempts - withAttempts) / withAttempts : 0,
      routes,
      ladders,
    };
  }
}

export interface GatewayStats {
  total: number;
  ok: number;
  cached: number;
  blocked: number;
  errors: number;
  cacheHitRate: number;
  blockRate: number;
  costTotalInr: number;
  avgCostInr: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  escalationRate: number;
  routes: Record<string, number>;
  ladders: Record<string, number>;
}

/** A small helper for the dashboard: the last 400 chars of the user's ask. */
export function previewOf(messages: ChatMessage[]): string {
  const last = [...messages].reverse().find((m) => m.role === "user");
  return (last?.content ?? "").replace(/\s+/g, " ").slice(-400);
}
