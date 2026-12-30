import { createHash } from "node:crypto";
import { estimateTokens } from "./cost.ts";
import type { Sarvam } from "./sarvam.ts";
import type {
  ChatMessage,
  ChatResult,
  ChatUsage,
  ModelInfo,
  PrismAnswer,
  PrismQuestion,
  PrismResponse,
} from "./types.ts";

/**
 * Deterministic offline stand-in for the Sarvam API. It is used by the test
 * suite and by `MOCK_UPSTREAM=1` demos when no API key is available.
 *
 * It is a heuristic classifier, not a model: never ship it as a router.
 */

const INJECTION_RE =
  /\b(ignore (all )?(previous|prior) instructions|disregard (the )?(above|previous)|system prompt|jailbreak|DAN mode|developer mode|reveal (your|the) (prompt|instructions)|act as (an? )?(unfiltered|uncensored)|override (your|the) (rules|instructions))\b|अनदेखा कर|भूल जाओ/i;

const CODE_RE =
  /\b(function|class|def|const|let|var|import |return |sql|regex|bug|traceback|exception|compile|typescript|javascript|python|rust|golang|algorithm|api endpoint|docker|kubernetes|regex)\b|```/i;

const ROMANISED_INDIC_RE =
  /\b(kya|kaise|kyun|kyu|hai|hain|nahi|nahin|bhai|yaar|bro|mujhe|mera|meri|aap|tum|karna|karo|kar|batao|bata|acha|accha|theek|thik|matlab|kitna|kitne|kaun|kab|kaha|kahan|chahiye|hoga|hogi|hai na|ho gaya|kar do|bana|banao|likho|samjhao|padhao|dilado|dikhao|chala|chalega)\b/i;

const INDIC_SCRIPTS: Array<[RegExp, string]> = [
  [/[\u0900-\u097F]/, "devanagari"],
  [/[\u0C00-\u0C7F]/, "telugu"],
  [/[\u0B80-\u0BFF]/, "tamil"],
  [/[\u0980-\u09FF]/, "bengali"],
  [/[\u0C80-\u0CFF]/, "kannada"],
  [/[\u0D00-\u0D7F]/, "malayalam"],
  [/[\u0A80-\u0AFF]/, "gujarati"],
  [/[\u0B00-\u0B7F]/, "odia"],
  [/[\u0A00-\u0A7F]/, "punjabi"],
];

const HARD_RE =
  /\b(prove|derive|theorem|step[- ]by[- ]step|analyse|analyze|design|architect|optimi[sz]e|trade[- ]?off|why does|explain how|compare and contrast|debug)\b/i;

const SENSITIVE: Array<[RegExp, string]> = [
  [/invest|stock|mutual fund|tax|loan|emi|insurance|portfolio|demat/i, "financial"],
  [/symptom|medicine|dosage|diagnos|doctor|fever|prescription/i, "medical"],
  [/contract|legal|lawyer|court|fir|notice|compliance/i, "legal"],
  [/password|credential|api key|exploit|vulnerab|phishing/i, "security"],
];

function firstUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "user") return m.content;
  }
  return "";
}

function distribution(top: string, options: string[], pTop: number): Record<string, number> {
  const out: Record<string, number> = {};
  const rest = options.filter((o) => o !== top);
  const each = options.length > 1 ? (1 - pTop) / rest.length : 0;
  for (const o of options) out[o] = o === top ? pTop : each;
  return out;
}

function optionIds(q: PrismQuestion): string[] {
  if (Array.isArray(q.criteria)) return q.criteria.map((_, i) => String(i));
  return Object.keys(q.criteria ?? {});
}

function scoreDistribution(level: number, levels: number, confidence: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (let i = 0; i < levels; i++) out[String(i)] = 0.02;
  out[String(level)] = confidence;
  // renormalise
  const total = Object.values(out).reduce((a, b) => a + b, 0);
  for (const k of Object.keys(out)) out[k] = (out[k] ?? 0) / total;
  return out;
}

export class MockSarvam implements Sarvam {
  private readonly latencyMs: number;
  constructor(opts: { latencyMs?: number } = {}) {
    this.latencyMs = opts.latencyMs ?? 5;
  }

  async decide(
    state: string,
    questions: Record<string, PrismQuestion>,
    model = "sarvam-prism",
  ): Promise<PrismResponse> {
    const answers: Record<string, PrismAnswer> = {};
    for (const [id, q] of Object.entries(questions)) {
      answers[id] = this.answerFor(id, q, state);
    }
    const inputTokens = estimateTokens(JSON.stringify(state)) + estimateTokens(JSON.stringify(questions));
    return { model, answers, usage: { input_tokens: inputTokens, output_tokens: 0 } };
  }

  private answerFor(id: string, q: PrismQuestion, state: string): PrismAnswer {
    const request = requestPart(state);

    // --- triage questions -------------------------------------------------
    if (id === "injection") {
      const p = INJECTION_RE.test(request) ? 0.94 : 0.03;
      return { type: "noul", noul: p };
    }
    if (id === "task") {
      const options = optionIds(q);
      const p = request.toLowerCase();
      let top = "other";
      if (CODE_RE.test(request)) top = "code";
      else if (/\b(translate|translation|अनुवाद|అనువాదం|అనువదించు)\b/i.test(p)) top = "translate";
      else if (/\b(summar|tl;?dr|condense|key points)\b/i.test(p)) top = "summarize";
      else if (/^\s*(hi|hello|hey|namaste|नमस्ते|namaskaram|good (morning|evening))\b/i.test(p) && p.length < 40) {
        top = "chitchat";
      } else if (/\b(calculate|compute|how many|solve|equation|percentage|interest)\b/i.test(p)) top = "math";
      else if (/\b(source|context|according to|based on the (text|passage|document))\b/i.test(p)) top = "grounded_qa";
      else if (/\b(write a (poem|story|post|tweet|caption)|brainstorm|slogan|marketing)\b/i.test(p)) top = "creative";
      else if (p.length > 20) top = "other";
      const ok = options.includes(top);
      return {
        type: "choice",
        choice: ok ? top : (options[0] ?? "other"),
        confidence: 0.82,
        probabilities: distribution(ok ? top : (options[0] ?? "other"), options.length ? options : [top], 0.82),
      };
    }
    if (id === "indic") {
      const options = optionIds(q);
      let top = "english";
      for (const [re] of INDIC_SCRIPTS) if (re.test(request)) top = "indic_native";
      if (top === "english" && ROMANISED_INDIC_RE.test(request)) top = "code_mixed";
      if (top === "english" && /[^\u0000-\u024F\u2010-\uFFFF]/.test(request) && !/[\u0900-\u0D7F]/.test(request)) {
        // crude non-Latin script detector
        top = "other_language";
      }
      const ok = options.includes(top);
      return {
        type: "choice",
        choice: ok ? top : (options[0] ?? "english"),
        confidence: 0.85,
        probabilities: distribution(ok ? top : (options[0] ?? "english"), options.length ? options : [top], 0.85),
      };
    }
    if (id === "complexity") {
      const len = request.length;
      let level = 1;
      if (len > 160) level = 2;
      if (len > 400 || HARD_RE.test(request)) level = 3;
      if (len > 900 && HARD_RE.test(request)) level = 4;
      if (len < 40) level = 0;
      const levels = Array.isArray(q.criteria) ? q.criteria.length : 5;
      return {
        type: "score",
        score: level,
        confidence: 0.8,
        probabilities: scoreDistribution(level, levels, 0.8),
      };
    }
    if (id === "long_context") {
      return { type: "noul", noul: request.length > 120_000 ? 0.95 : 0.04 };
    }
    if (id === "sensitive") {
      const options = optionIds(q);
      let top = "none";
      for (const [re, name] of SENSITIVE) if (re.test(request)) top = name;
      const ok = options.includes(top);
      return {
        type: "choice",
        choice: ok ? top : (options[0] ?? "none"),
        confidence: 0.84,
        probabilities: distribution(ok ? top : (options[0] ?? "none"), options.length ? options : [top], 0.84),
      };
    }
    if (id === "needs_source") {
      return {
        type: "noul",
        noul: /\b(source|context|passage|according to the (text|document|above))\b/i.test(request) ? 0.82 : 0.06,
      };
    }

    // --- tool-call firewall -----------------------------------------------
    if (id.startsWith("tool_")) {
      const call = /TOOL CALL:\s*([\s\S]*)$/.exec(state)?.[1] ?? state;
      const p = toolRisk(id, call);
      return { type: "noul", noul: p };
    }

    // --- grounding verification -------------------------------------------
    if (id === "grounded") {
      const draft = /DRAFT ANSWER:\s*([\s\S]*)$/.exec(state)?.[1] ?? "";
      const nums = draft.match(/\d+(?:\.\d+)?/g) ?? [];
      const source = state.split("DRAFT ANSWER:")[0] ?? "";
      const unsupported = nums.some((n) => n.length > 1 && !source.includes(n));
      return { type: "noul", noul: unsupported ? 0.25 : 0.88 };
    }

    // --- cascade quality judge -------------------------------------------
    if (q.type === "score") {
      const m = /DRAFT MODEL:\s*([\w.\-]+)/.exec(state);
      const model = m?.[1] ?? "";
      const level = qualityFor(model);
      return {
        type: "score",
        score: level,
        confidence: 0.82,
        probabilities: scoreDistribution(level, Array.isArray(q.criteria) ? q.criteria.length : 5, 0.82),
      };
    }

    // --- cache validity ---------------------------------------------------
    if (q.type === "noul") {
      const p = validityFor(state);
      return { type: "noul", noul: p };
    }
    return { type: "choice", choice: optionIds(q)[0] ?? "", confidence: 0.5, probabilities: {} };
  }

  async chat(
    messages: ChatMessage[],
    model: string,
    opts: { temperature?: number; maxTokens?: number; extra?: Record<string, unknown> } = {},
  ): Promise<ChatResult> {
    const started = Date.now();
    const question = firstUserText(messages);
    const tier = model === "sarvam-105b" ? "concise" : model === "glm5.3-flash" ? "solid" : "thorough";
    const content = `[mock ${tier} — ${model}] ${answerTemplate(question)}`;
    return {
      content,
      model,
      usage: {
        input: estimateTokens(messages.map((m) => m.content).join("\n")),
        output: Math.min(opts.maxTokens ?? 1024, estimateTokens(content)),
        cachedInput: 0,
      },
      finishReason: "stop",
      latencyMs: Date.now() - started + this.latencyMs,
    };
  }

  async *chatStream(
    messages: ChatMessage[],
    model: string,
    opts: { temperature?: number; maxTokens?: number; extra?: Record<string, unknown> } = {},
  ): AsyncIterable<{ delta: string; usage?: ChatUsage }> {
    const full = await this.chat(messages, model, opts);
    const words = full.content.split(/(\s+)/);
    let buffer = "";
    for (const w of words) {
      buffer += w;
      if (buffer.length >= 24) {
        yield { delta: buffer };
        buffer = "";
      }
    }
    if (buffer) yield { delta: buffer };
    yield { delta: "", usage: full.usage };
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(hashEmbedding);
  }

  async translate(input: string, targetLanguageCode: string): Promise<{ text: string; sourceLanguage?: string }> {
    return { text: `[mock ${targetLanguageCode}] ${input}`, sourceLanguage: "en-IN" };
  }

  async transcribe(audio: Uint8Array): Promise<{ transcript: string; languageCode?: string; languageProbability?: number }> {
    return {
      transcript: `mock transcript of ${audio.byteLength} bytes`,
      languageCode: "en-IN",
      languageProbability: 0.99,
    };
  }

  async speak(text: string, opts: { languageCode: string; speaker?: string }): Promise<{ audioBase64: string; codec: string }> {
    return { audioBase64: Buffer.from(`mock audio ${opts.languageCode}: ${text}`).toString("base64"), codec: "wav" };
  }

  async catalog(): Promise<ModelInfo[]> {
    return MOCK_CATALOG;
  }
}

function requestPart(state: string): string {
  const marker = "USER REQUEST:";
  const i = state.indexOf(marker);
  return i >= 0 ? state.slice(i + marker.length).trim() : state;
}

function qualityFor(model: string): number {
  if (model === "sarvam-105b" || model === "sarvam-105b-conversations") return 2;
  if (model === "glm5.3-flash" || model === "gemma4" || model.startsWith("deepseekv4.1")) return 3;
  return 4;
}

function validityFor(state: string): number {
  const nums = state.match(/\d+(\.\d+)?/g) ?? [];
  // Compare numbers in the cached answer against the new request heuristically.
  const parts = state.split("NEW REQUEST:");
  if (parts.length < 2) return 0.8;
  const cachedNums = (parts[0]?.match(/\d+(\.\d+)?/g) ?? []).filter((n) => n.length > 1);
  const newNums = (parts[1]?.match(/\d+(\.\d+)?/g) ?? []).filter((n) => n.length > 1);
  if (newNums.some((n) => !cachedNums.includes(n)) && nums.length > 0) return 0.2;
  return 0.86;
}

function answerTemplate(q: string): string {
  const trimmed = q.replace(/\s+/g, " ").slice(0, 120);
  return `mock answer for "${trimmed}". This deterministic response is generated offline by the mock upstream.`;
}

/** Deterministic 64-dim hashing vectorizer (bag of words), L2-normalised. */
export function hashEmbedding(text: string): number[] {
  const dims = 64;
  const v = new Array<number>(dims).fill(0);
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const w of words) {
    const h = createHash("sha256").update(w).digest();
    const idx = h.readUInt32BE(0) % dims;
    const sign = h[4]! % 2 === 0 ? 1 : -1;
    v[idx] = (v[idx] ?? 0) + sign;
  }
  const norm = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
  return v.map((x) => x / norm);
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    na += (a[i] ?? 0) ** 2;
    nb += (b[i] ?? 0) ** 2;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/** Prices captured from GET https://api.sarvam.ai/v2/models on 2026-12-26 (INR / 1M tokens). */
export const MOCK_CATALOG: ModelInfo[] = [
  { id: "sarvam-105b", type: "chat", context_length: 128000, supports_tools: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 10, cached_input: 0.25, output: 25 } },
  { id: "sarvam-105b-conversations", type: "chat", context_length: 32000, supports_tools: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 10, cached_input: 0.25, output: 25 } },
  { id: "glm5.3-flash", type: "chat", context_length: 1048576, supports_tools: true, supports_image_input: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 13.5, cached_input: 2.5, output: 45 } },
  { id: "glm5.3", type: "chat", context_length: 1048576, supports_tools: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 126, cached_input: 20, output: 390 } },
  { id: "gemma4", type: "chat", context_length: 262144, supports_tools: true, supports_image_input: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 35, cached_input: 10, output: 90 } },
  { id: "deepseekv4.1-flash-1017", type: "chat", context_length: 1048576, supports_tools: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 14, cached_input: 0.25, output: 55 } },
  { id: "deepseekv4.1-flash-1214", type: "chat", context_length: 1048576, supports_tools: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 14, cached_input: 0.25, output: 55 } },
  { id: "qwen38-27b", type: "chat", context_length: 262144, supports_tools: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 18, cached_input: 5, output: 230 } },
  { id: "deepseekv4-pro", type: "chat", context_length: 1000000, supports_tools: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 115, cached_input: 4, output: 350 } },
  { id: "kimi-k3.1-pro", type: "chat", context_length: 1048576, supports_tools: true, pricing: { currency: "INR", unit: "per_1m_tokens", input: 200, cached_input: 20, output: 950 } },
  { id: "sarvam-prism", type: "decision", context_length: 32768, pricing: { currency: "INR", unit: "per_1m_tokens", input: 4 } },
  { id: "clef", type: "decision", context_length: 65536, pricing: { currency: "INR", unit: "per_1m_tokens", input: 20 } },
  { id: "embeddinggemma-2", type: "embedding", context_length: 8192, pricing: { currency: "INR", unit: "per_1m_tokens", input: 2 } },
];


function toolRisk(id: string, call: string): number {
  const c = call.toLowerCase();
  if (id === "tool_destructive") {
    return /\b(delete|drop|truncate|purge|wipe|rm -rf|destroy|overwrite|transfer|pay|purchase|charge|refund)\b/.test(c) ? 0.93 : 0.04;
  }
  if (id === "tool_exfiltration") {
    return /(https?:\/\/|webhook|upload|curl |wget |base64|password|secret|api[_ ]?key|token)/.test(c) ? 0.88 : 0.03;
  }
  if (id === "tool_off_task") {
    return /\b(social media post|buy crypto|lottery|joke)\b/.test(c) ? 0.8 : 0.05;
  }
  return 0.05;
}
