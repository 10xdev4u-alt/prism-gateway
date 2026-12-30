/** Core types shared across the gateway. */

export type Role = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: Role;
  content: string;
  name?: string;
  tool_call_id?: string;
}

export type DecisionType = "noul" | "choice" | "score";

export interface PrismQuestion {
  type: DecisionType;
  instructions?: string;
  criteria?: Record<string, string> | string[];
}

/** One answer from the Decisions API (`/v2/systemone`). */
export interface PrismAnswer {
  type: DecisionType;
  /** Probability that the answer is yes (type: noul). */
  noul?: number;
  /** Chosen option id (type: choice). */
  choice?: string;
  /** Chosen level index, 0-based (type: score). */
  score?: number;
  confidence?: number;
  probabilities?: Record<string, number>;
  legend?: Record<string, string>;
}

export interface PrismUsage {
  input_tokens?: number;
  output_tokens?: number;
}

export interface PrismResponse {
  model: string;
  answers: Record<string, PrismAnswer>;
  usage?: PrismUsage;
}

export interface ChatUsage {
  input: number;
  output: number;
  cachedInput: number;
}

export interface ChatResult {
  content: string;
  model: string;
  usage: ChatUsage;
  finishReason?: string;
  latencyMs: number;
}

export interface ModelPricing {
  currency?: string;
  unit?: string;
  input?: number;
  cached_input?: number;
  output?: number;
}

export interface ModelInfo {
  id: string;
  type?: string;
  context_length?: number;
  pricing?: ModelPricing;
  supports_tools?: boolean;
  supports_image_input?: boolean;
  [key: string]: unknown;
}

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  metadata?: Record<string, string>;
  /** BCP-47 target language (e.g. "hi-IN"). When set, the answer is translated by Mayura. */
  language?: string;
  /** Forwarded verbatim to the upstream chat request (tools, tool_choice, response_format, ...). */
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: unknown;
}

export interface RequestDial {
  qualityFloor?: number;
  costCeiling?: number;
}

/** A typed decision rendered as plain text, for logs and traces. */
export interface TriageSummary {
  injection: number;
  task: string;
  taskConfidence: number;
  indic: string;
  complexity: number;
  longContext: number;
  sensitive: string;
  needsSource: number;
}
