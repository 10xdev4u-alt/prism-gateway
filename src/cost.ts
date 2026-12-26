import type { ModelInfo, ModelPricing } from "./types.ts";

/** Rough token estimate used only when the API does not return usage. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3.5));
}

export function pricingFor(catalog: ModelInfo[], model: string): ModelPricing | undefined {
  return catalog.find((m) => m.id === model)?.pricing;
}

export interface TokenUsage {
  input?: number;
  cachedInput?: number;
  output?: number;
}

/**
 * Cost in INR for one call, from the live catalogue prices
 * (`GET https://api.sarvam.ai/v2/models`, quoted per 1M tokens, excl. GST).
 */
export function costOf(catalog: ModelInfo[], model: string, usage: TokenUsage): number {
  const p = pricingFor(catalog, model);
  if (!p) return 0;
  const input = Math.max(0, usage.input ?? 0);
  const cached = Math.min(input, Math.max(0, usage.cachedInput ?? 0));
  const output = Math.max(0, usage.output ?? 0);
  const inRate = p.input ?? 0;
  const cachedRate = p.cached_input ?? inRate;
  const outRate = p.output ?? inRate;
  return ((input - cached) * inRate + cached * cachedRate + output * outRate) / 1_000_000;
}

/** Indian-format INR amount for reports (e.g. ₹0.0420). */
export function formatInr(amount: number): string {
  if (amount === 0) return "₹0";
  if (amount < 0.01) return `₹${amount.toFixed(5)}`;
  if (amount < 1) return `₹${amount.toFixed(4)}`;
  return `₹${amount.toFixed(2)}`;
}

export function sumUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: (a.input ?? 0) + (b.input ?? 0),
    cachedInput: (a.cachedInput ?? 0) + (b.cachedInput ?? 0),
    output: (a.output ?? 0) + (b.output ?? 0),
  };
}
