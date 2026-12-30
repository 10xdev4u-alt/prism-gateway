import { existsSync, readFileSync } from "node:fs";
import type { TraceStore } from "./trace.ts";

export interface FeedbackRow {
  at: string;
  traceId: string;
  verdict: "good" | "bad";
  note?: string;
}

export interface CalibrationBucket {
  lo: number;
  hi: number;
  n: number;
  /** Mean predicted probability (the gateway's quality score). */
  predicted: number | null;
  /** Observed share of "good" verdicts. */
  observed: number | null;
}

export interface CalibrationResult {
  n: number;
  good: number;
  bad: number;
  /** Mean squared error between predicted quality and the good/bad verdict. */
  brier: number | null;
  meanQualityGood: number | null;
  meanQualityBad: number | null;
  buckets: CalibrationBucket[];
}

export function readFeedback(file: string): FeedbackRow[] {
  if (!existsSync(file)) return [];
  const out: FeedbackRow[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as FeedbackRow;
      if (row.traceId && (row.verdict === "good" || row.verdict === "bad")) out.push(row);
    } catch {
      // skip torn lines
    }
  }
  return out;
}

/**
 * Compares the gateway's own quality verdict (Prism's P(score >= 3) on the
 * draft) with the human feedback that followed. Lower Brier is better; 0.25
 * is what a constant 0.5 guess gets.
 */
export function computeCalibration(store: TraceStore, feedbackFile: string): CalibrationResult {
  const rows = readFeedback(feedbackFile);
  const buckets = Array.from({ length: 5 }, (_, i) => ({
    lo: i / 5,
    hi: (i + 1) / 5,
    n: 0,
    sumPred: 0,
    good: 0,
  }));

  let n = 0;
  let good = 0;
  let bad = 0;
  let sqErr = 0;
  let sumGood = 0;
  let sumBad = 0;

  for (const row of rows) {
    const trace = store.get(row.traceId);
    const q = trace?.quality;
    if (typeof q !== "number") continue;
    const outcome = row.verdict === "good" ? 1 : 0;
    n += 1;
    if (outcome) {
      good += 1;
      sumGood += q;
    } else {
      bad += 1;
      sumBad += q;
    }
    sqErr += (q - outcome) ** 2;
    const bucket = buckets[Math.min(4, Math.max(0, Math.floor(q * 5)))]!;
    bucket.n += 1;
    bucket.sumPred += q;
    bucket.good += outcome;
  }

  return {
    n,
    good,
    bad,
    brier: n ? sqErr / n : null,
    meanQualityGood: good ? sumGood / good : null,
    meanQualityBad: bad ? sumBad / bad : null,
    buckets: buckets.map((b) => ({
      lo: b.lo,
      hi: b.hi,
      n: b.n,
      predicted: b.n ? b.sumPred / b.n : null,
      observed: b.n ? b.good / b.n : null,
    })),
  };
}
