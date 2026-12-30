import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cosine } from "./mock.ts";
import type { CachePolicy } from "./policy.ts";

export interface CacheEntry {
  key: string;
  text: string;
  embedding?: number[];
  content: string;
  model: string;
  createdAt: number;
  hits: number;
}

export interface CacheLookup {
  entry: CacheEntry;
  kind: "exact" | "semantic";
  similarity: number;
}

export type EmbedFn = (texts: string[]) => Promise<number[][]>;

export function normalizePrompt(messages: Array<{ role: string; content: string }>): string {
  return messages
    .map((m) => `${m.role}: ${m.content}`)
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Two-level cache: exact hash first, then cosine similarity over embeddings.
 * Any hit still has to pass a Prism validity check in the pipeline before it is
 * served — the cache stores text, not trust.
 */
export class SemanticCache {
  private entries = new Map<string, CacheEntry>();
  private readonly cfg: CachePolicy;
  private readonly embedFn: EmbedFn | undefined;
  private persistPath: string | undefined;

  constructor(cfg: CachePolicy, embedFn?: EmbedFn) {
    this.cfg = cfg;
    this.embedFn = embedFn;
  }

  /** Persist cache entries to disk after every put and reload them on boot. */
  setPersistPath(path: string): void {
    this.persistPath = path;
    if (existsSync(path)) {
      try {
        const raw = JSON.parse(readFileSync(path, "utf8")) as CacheEntry[];
        for (const e of raw) this.entries.set(e.key, e);
        this.prune(Date.now());
      } catch {
        // a corrupt cache file is just an empty cache
      }
    }
  }

  private persist(): void {
    if (!this.persistPath) return;
    try {
      writeFileSync(this.persistPath, JSON.stringify([...this.entries.values()]));
    } catch {
      // persistence is best-effort
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(now: number): void {
    const ttlMs = this.cfg.ttlSeconds * 1000;
    for (const [k, e] of this.entries) {
      if (ttlMs <= 0 || now - e.createdAt >= ttlMs) this.entries.delete(k);
    }
    while (this.entries.size > this.cfg.maxEntries) {
      const oldest = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) break;
      this.entries.delete(oldest.key);
    }
  }

  /** Exact lookup. Synchronous and free. */
  exact(text: string): CacheLookup | null {
    this.prune(Date.now());
    const key = createHash("sha256").update(text).digest("hex");
    const entry = this.entries.get(key);
    if (!entry) return null;
    entry.hits += 1;
    return { entry, kind: "exact", similarity: 1 };
  }

  /** Semantic lookup over stored embeddings. */
  async semantic(text: string): Promise<CacheLookup | null> {
    if (!this.cfg.enabled || !this.embedFn) return null;
    this.prune(Date.now());
    let vec: number[] | undefined;
    try {
      vec = (await this.embedFn([text]))[0];
    } catch {
      return null;
    }
    if (!vec) return null;
    let best: CacheEntry | undefined;
    let bestSim = 0;
    for (const e of this.entries.values()) {
      if (!e.embedding) continue;
      const sim = cosine(vec, e.embedding);
      if (sim > bestSim) {
        bestSim = sim;
        best = e;
      }
    }
    if (best && bestSim >= this.cfg.similarityThreshold) {
      best.hits += 1;
      return { entry: best, kind: "semantic", similarity: bestSim };
    }
    return null;
  }

  async put(text: string, content: string, model: string): Promise<void> {
    if (!this.cfg.enabled) return;
    const key = createHash("sha256").update(text).digest("hex");
    let embedding: number[] | undefined;
    if (this.embedFn) {
      try {
        embedding = (await this.embedFn([text]))[0];
      } catch {
        embedding = undefined;
      }
    }
    this.entries.set(key, { key, text, embedding, content, model, createdAt: Date.now(), hits: 0 });
    this.prune(Date.now());
    this.persist();
  }
}
